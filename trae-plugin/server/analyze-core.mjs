// 由 trae-plugin/build.mjs 生成，请勿直接编辑
/**
 * 通用分析服务核心：音频解码 + 音乐分析 + 结果精简。
 *
 * 支持：
 *   - WAV（PCM 8/16/24/32bit、float32，多声道自动混合），无需 ffmpeg
 *   - SILK（QQ/微信语音），内置 silk-wasm 解码，无需 ffmpeg
 *   - 其它格式（mp3/ogg/flac/m4a/amr...）通过 ffmpeg 解码
 *   - 视频容器（mp4/mov/mkv/webm/avi...）同样交给 ffmpeg 自动抽取音轨
 *
 * 所有 bot 适配器都只依赖 HTTP 服务，因此不同语言/框架共用同一套分析逻辑。
 */
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import silkWasm from './vendor/silk-wasm/lib/index.cjs';
import {
  analyzeChannelData,
  parseLRC,
  alignLyrics,
  estimateKey,
  rebuildEmotion,
  NOTE_NAMES,
} from './music-analyzer.js';
import { VOICE_PROFILE, VOICE_PROFILE_VER } from './vocal-construct.mjs';
import { correctClassicalLines } from './classical-correct.mjs';

const { decode: decodeSilk, isSilk } = silkWasm;

const execFileAsync = promisify(execFile);

const DEFAULT_FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const DEFAULT_ASR_URL = process.env.ASR_URL || 'http://127.0.0.1:8790/transcribe';
const INSTRUMENTS_ENABLED = (process.env.INSTRUMENTS ?? '1') !== '0';
const INSTRUMENTS_URL = process.env.INSTRUMENTS_URL || 'http://127.0.0.1:8790/instruments';
const INSTRUMENTS_TIMEOUT_MS = Number(process.env.INSTRUMENTS_TIMEOUT_MS) || 300000;
const VOCAL_URL = process.env.VOCAL_URL || 'http://127.0.0.1:8790/vocal';
const VOCAL_TIMEOUT_MS = Number(process.env.VOCAL_TIMEOUT_MS) || 300000;
const VOCAL_WINDOW_SEC = Math.min(30, Math.max(5, Number(process.env.VOCAL_WINDOW_SEC) || 10));
/** 乐器推测置信度低于此值只标低置信，不把分类结果改写成确定结论 */
const INSTRUMENT_LOW_CONFIDENCE = 0.5;
const LOW_CONFIDENCE_THRESHOLD = (() => {
  const value = Number(process.env.ASR_LOW_CONFIDENCE);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : 0.85;
})();
const LYRICS_LOOKUP_ENABLED = (process.env.LYRICS_LOOKUP ?? '1') !== '0';
const LYRICS_LOOKUP_URL = process.env.LYRICS_LOOKUP_URL || 'https://lrclib.net/api/search';
const LYRICS_LOOKUP_GET_URL = process.env.LYRICS_LOOKUP_GET_URL || 'https://lrclib.net/api/get';
const LYRICS_LOOKUP_TIMEOUT_MS = Number(process.env.LYRICS_LOOKUP_TIMEOUT_MS) || 6000;
const LYRICS_LOOKUP_SEARCH_TIMEOUT_MS =
  Number(process.env.LYRICS_LOOKUP_SEARCH_TIMEOUT_MS) || 4000;
const LYRICS_LOOKUP_USER_AGENT =
  process.env.LYRICS_LOOKUP_USER_AGENT ||
  'ai-hear/0.12.0 (+https://github.com/asIrPt/ai-hear)';
/**
 * 歌词源顺序。每个源都可以单独关掉——这类接口随时会加登录或改签名，
 * 坏一个不该拖垮整条取词链。默认 LRCLIB（无鉴权、结构稳定）+ 网易云 + QQ 音乐（中文覆盖好）。
 */
const LYRICS_PROVIDERS = String(process.env.LYRICS_PROVIDERS || 'lrclib,netease,qq')
  .toLowerCase()
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
const NETEASE_ENABLED = LYRICS_PROVIDERS.includes('netease');
const QQ_ENABLED = LYRICS_PROVIDERS.includes('qq');
/** 可以指向自建反代，绕开地区/频率限制 */
const NETEASE_HOST = process.env.NETEASE_HOST || 'https://music.163.com';
const NETEASE_TIMEOUT_MS = Number(process.env.NETEASE_TIMEOUT_MS) || 5000;
/** QQ 音乐公开网页接口（搜索 + 歌词），一般无需登录；风控时返回空，由调用方跳过 */
const QQ_MUSIC_HOST = process.env.QQ_MUSIC_HOST || 'https://c.y.qq.com';
const QQ_MUSIC_TIMEOUT_MS = Number(process.env.QQ_MUSIC_TIMEOUT_MS) || 5000;
/**
 * 平台版本常有前奏裁切/尾部淡出，同一首歌在不同平台能差几秒；
 * 超过 5 秒多半是同名不同版本，宁可不用。
 */
const LYRICS_DURATION_TOLERANCE_SEC = 5;
const COMPACT_WINDOW_SEC = Math.min(
  60,
  Math.max(2, Number(process.env.COMPACT_WINDOW_SEC) || 10),
);
/**
 * 极短素材的提示阈值：4 小节 4/4 拍 @ 120 BPM ≈ 8 秒，也就是一个乐句的最小长度。
 * 调性、速度、情绪都要靠一个乐句以上的统计，短于此只标注、不屏蔽。
 */
const SHORT_CLIP_SEC = 8;

/** 检查 ffmpeg 是否可用 */
export async function hasFfmpeg(ffmpegPath = DEFAULT_FFMPEG) {
  try {
    await execFileAsync(ffmpegPath, ['-version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 解码 WAV（PCM/float）。不依赖 ffmpeg，方便本地和容器快速启动。
 * @param {Buffer} buffer
 * @returns {{pcm: Float32Array, sampleRate: number}}
 */
export function decodeWav(buffer) {
  if (!buffer || buffer.length < 44) throw new Error('WAV 文件过短');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是有效的 WAV 文件');
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let offset = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }

  if (!fmt || dataOffset < 0) throw new Error('WAV 缺少 fmt/data 块');
  const { format, channels, sampleRate, bitsPerSample } = fmt;
  if (!(channels > 0) || !(sampleRate > 0)) throw new Error('WAV 声道或采样率无效');
  if (format !== 1 && format !== 3 && format !== 0xfffe) throw new Error('不支持的 WAV 编码格式');

  const bytesPerSample = bitsPerSample >> 3;
  if (!bytesPerSample) throw new Error('不支持的 WAV 位深');
  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  const pcm = new Float32Array(frames);

  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const p = dataOffset + i * frameSize + ch * bytesPerSample;
      let value = 0;
      if (format === 3 && bitsPerSample === 32) {
        value = view.getFloat32(p, true);
      } else if (bitsPerSample === 16) {
        value = view.getInt16(p, true) / 32768;
      } else if (bitsPerSample === 24) {
        let x = view.getUint8(p) | (view.getUint8(p + 1) << 8) | (view.getUint8(p + 2) << 16);
        if (x & 0x800000) x |= 0xff000000;
        value = x / 8388608;
      } else if (bitsPerSample === 32) {
        value = view.getInt32(p, true) / 2147483648;
      } else if (bitsPerSample === 8) {
        value = (view.getUint8(p) - 128) / 128;
      } else {
        throw new Error(`不支持的 WAV 位深：${bitsPerSample}`);
      }
      sum += value;
    }
    pcm[i] = sum / channels;
  }

  return { pcm, sampleRate };
}

function pcm16ToFloat32(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = Math.floor(bytes.byteLength / 2);
  const pcm = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    pcm[i] = view.getInt16(i * 2, true) / 32768;
  }
  return pcm;
}

/**
 * 解码 QQ / 微信 SILK 语音。
 * SILK 头里不保存采样率，QQ 语音通常为 24000Hz，可用 SILK_SAMPLE_RATE 覆盖。
 */
async function decodeSilkAudio(buffer) {
  const sampleRate = Number(process.env.SILK_SAMPLE_RATE || 24000);
  try {
    const { data } = await decodeSilk(buffer, sampleRate);
    return { pcm: pcm16ToFloat32(data), sampleRate };
  } catch (err) {
    throw new Error(`SILK 解码失败：${err && err.message ? err.message : err}`);
  }
}

/**
 * 把 Float32 PCM 编码成 16bit 单声道 WAV，供不支持 SILK 的 ASR 服务使用。
 */
function encodeWav16(pcm, sampleRate) {
  const dataSize = pcm.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < pcm.length; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]));
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buffer;
}

async function decodeWithFfmpeg(inputPath, ffmpegPath = DEFAULT_FFMPEG) {
  const outPath = path.join(os.tmpdir(), `ma-out-${randomUUID()}.f32`);
  try {
    await execFileAsync(
      ffmpegPath,
      ['-v', 'error', '-y', '-i', inputPath, '-ac', '1', '-ar', '44100', '-f', 'f32le', outPath],
      { timeout: 180000, maxBuffer: 8 * 1024 * 1024 },
    );
    const raw = await readFile(outPath);
    const length = raw.length - (raw.length % 4);
    const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + length);
    return { pcm: new Float32Array(copy), sampleRate: 44100 };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('当前音频格式需要 ffmpeg 解码，请安装 ffmpeg 或先转换为 WAV');
    }
    throw err;
  } finally {
    await unlink(outPath).catch(() => {});
  }
}

async function transcribeAudio(buffer, filename, asrUrl = DEFAULT_ASR_URL, language = '', speech = false) {
  const controller = new AbortController();
  const timeoutMs = Number(process.env.ASR_TIMEOUT_MS) || 900000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = {
      audioBase64: buffer.toString('base64'),
      filename,
    };
    // 语音输入本身就是人声：跳过 Demucs 分轨与 VAD，避免短录音被分轨/VAD 削弱后误识别
    if (speech) body.speech = true;
    const lang = String(language || '').trim().toLowerCase();
    if (lang && lang !== 'auto' && lang !== 'detect' && lang !== 'none') body.language = lang;
    const response = await fetch(asrUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || 'ASR 服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`ASR 超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function classifyInstruments(buffer, filename, url = INSTRUMENTS_URL) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INSTRUMENTS_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename,
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '乐器服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`乐器识别超时（${Math.round(INSTRUMENTS_TIMEOUT_MS / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function extractVocals(buffer, filename, url = VOCAL_URL) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOCAL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename,
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '人声分离返回异常');
    if (!data.audioBase64) throw new Error('人声分离未返回音频');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`人声分离超时（${Math.round(VOCAL_TIMEOUT_MS / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function noteFromMidi(midi) {
  const index = ((Math.round(midi) % 12) + 12) % 12;
  const octave = Math.floor(Math.round(midi) / 12) - 1;
  return `${NOTE_NAMES[index]}${octave}`;
}

function estimateVibrato(timeline) {
  const runs = [];
  let current = [];
  let lastTime = null;
  for (const point of timeline) {
    if (point.voiced && point.frequency > 0) {
      if (lastTime != null && point.time - lastTime > 0.08) {
        if (current.length) runs.push(current);
        current = [];
      }
      current.push(point);
      lastTime = point.time;
    } else {
      lastTime = null;
    }
  }
  if (current.length) runs.push(current);

  let totalDuration = 0;
  let weightedRate = 0;
  let weightedDepth = 0;
  for (const run of runs) {
    const duration = run[run.length - 1].time - run[0].time;
    if (duration < 0.5 || run.length < 8) continue;
    const interval = duration / (run.length - 1);
    if (!(interval > 0)) continue;
    // 用频率还原小数 MIDI，才能看到 100 音分以内的颤音
    const cents = run.map((point) => {
      const midi = 69 + 12 * Math.log2(point.frequency / 440);
      return midi * 100;
    });
    const center = cents.slice().sort((a, b) => a - b)[Math.floor(cents.length / 2)];
    const centered = cents.map((value) => value - center);
    // 滑动平均去趋势，去掉换音和缓慢跑调，只留下 4–7Hz 的周期起伏
    const half = Math.max(2, Math.round(0.15 / interval));
    const residual = centered.map((value, index) => {
      const from = Math.max(0, index - half);
      const to = Math.min(centered.length - 1, index + half);
      let sum = 0;
      for (let i = from; i <= to; i++) sum += centered[i];
      return value - sum / (to - from + 1);
    });
    const sortedResidual = residual.slice().sort((a, b) => a - b);
    const low = sortedResidual[Math.floor(sortedResidual.length * 0.1)];
    const high = sortedResidual[Math.floor(sortedResidual.length * 0.9)];
    const depth = (high - low) / 2;
    if (depth < 5 || depth > 120) continue;
    let crossings = 0;
    for (let i = 1; i < residual.length; i++) {
      if ((residual[i - 1] <= 0 && residual[i] > 0) || (residual[i - 1] >= 0 && residual[i] < 0)) crossings++;
    }
    const rate = crossings / 2 / duration;
    if (rate < 2.5 || rate > 10) continue;
    totalDuration += duration;
    weightedRate += rate * duration;
    weightedDepth += depth * duration;
  }
  if (!totalDuration) return null;
  const rateHz = weightedRate / totalDuration;
  const depthCents = weightedDepth / totalDuration;
  const label = depthCents >= 30 ? '明显' : depthCents >= 12 ? '轻微' : '很弱';
  return { rateHz: round(rateHz, 1), depthCents: Math.round(depthCents), label };
}

/**
 * 按音高清晰度挑选可靠帧：优先 0.85，样本太少就逐级放宽，避免音域被噪声帧撑大。
 */
function selectVoicedByClarity(voiced) {
  for (const threshold of [0.85, 0.8, 0.7, 0.6]) {
    const filtered = voiced.filter((point) => (point.clarity ?? 1) >= threshold);
    if (filtered.length >= Math.max(30, voiced.length * 0.1)) return filtered;
  }
  return voiced;
}

/**
 * 按时间窗给“音区”，不给性别。
 * 性别是整条轨的属性（见 buildVocalProfile），逐窗判性别必然把跨八度的旋律切成两个人。
 * 边界与判定参数全部来自 vocal-construct.mjs 的构念表。
 */
function buildVocalTimeline(timeline, duration) {
  if (!Array.isArray(timeline) || !timeline.length || !(duration > 0)) return null;

  const buckets = new Map();
  for (const point of timeline) {
    const index = Math.floor(point.time / VOCAL_WINDOW_SEC);
    const bucket = buckets.get(index) || { total: 0, midis: [] };
    bucket.total += 1;
    if (point.voiced && point.frequency > 0) {
      bucket.midis.push(69 + 12 * Math.log2(point.frequency / 440));
    }
    buckets.set(index, bucket);
  }

  // 先收集每个窗口的音高统计，再决定“男/女”是绝对判断还是相对聚类
  const stats = [];
  for (let index = 0; index * VOCAL_WINDOW_SEC < duration; index += 1) {
    const start = index * VOCAL_WINDOW_SEC;
    const end = Math.min(duration, start + VOCAL_WINDOW_SEC);
    const bucket = buckets.get(index);
    if (!bucket || !bucket.midis.length) {
      stats.push({ start, end, type: '无人声', confidence: 0 });
      continue;
    }
    const voicedRatio = bucket.midis.length / Math.max(1, bucket.total);
    if (voicedRatio < VOICE_PROFILE.minVoicedRatio) {
      stats.push({ start, end, type: '无人声', confidence: round(voicedRatio, 2) });
      continue;
    }

    const sorted = bucket.midis.slice().sort((a, b) => a - b);
    const medianMidi = sorted[Math.floor(sorted.length / 2)];
    const medianHz = 440 * 2 ** ((medianMidi - 69) / 12);

    const histogram = new Map();
    for (const midi of bucket.midis) {
      const key = Math.round(midi);
      histogram.set(key, (histogram.get(key) || 0) + 1);
    }
    const peaks = [...histogram.entries()].sort((a, b) => b[1] - a[1]);
    const top = peaks[0];
    const second = peaks.find(([key]) => {
      const gap = Math.abs(key - top[0]);
      // 八度附近（11–13 半音）是同一个人的谐波加倍，不是第二个音区
      const octaveLike =
        gap >= VOICE_PROFILE.octaveLikeMinSemitones && gap <= VOICE_PROFILE.octaveLikeMaxSemitones;
      return (
        gap >= VOICE_PROFILE.dualRegisterMinGapSemitones &&
        gap <= VOICE_PROFILE.dualRegisterMaxGapSemitones &&
        !octaveLike
      );
    });
    const topShare = top[1] / bucket.midis.length;
    const secondShare = second ? second[1] / bucket.midis.length : 0;
    // 两个高度要“来回跳”才算双音区交替：旋律在 10 秒内换两句高音也是两个音高簇，
    // 但轨会在各自段落里连续停留。要求足够多次交替，才能把旋律移动排除掉。
    let alternations = 0;
    if (second) {
      let previous = null;
      for (const midi of bucket.midis) {
        const label = Math.abs(midi - top[0]) <= Math.abs(midi - second[0]) ? 0 : 1;
        if (previous !== null && label !== previous) alternations += 1;
        previous = label;
      }
    }
    const highShare =
      bucket.midis.filter((midi) => 440 * 2 ** ((midi - 69) / 12) >= 220).length / bucket.midis.length;
    const lowShare =
      bucket.midis.filter((midi) => 440 * 2 ** ((midi - 69) / 12) <= 165).length / bucket.midis.length;

    stats.push({
      start,
      end,
      voicedRatio,
      medianHz,
      topShare,
      secondShare,
      alternations,
      highShare,
      lowShare,
    });
  }

  // 逐窗只报“音区”，不报性别：性别是整条轨的属性，逐窗判必然把跨八度的旋律切成两个人。
  // 边界用音名锚点（见 vocal-construct.mjs），不随曲目移动。
  const windows = stats.map((item) => {
    if (item.type === '无人声') return item;
    if (
      item.secondShare >= VOICE_PROFILE.dualRegisterMinShare &&
      item.topShare >= VOICE_PROFILE.dualRegisterMinShare &&
      item.alternations >= VOICE_PROFILE.dualRegisterMinAlternations
    ) {
      return {
        start: item.start,
        end: item.end,
        type: '双音区交替',
        confidence: round(Math.min(0.9, (item.topShare + item.secondShare) / 2 + 0.2), 2),
        medianHz: round(item.medianHz, 1),
      };
    }
    const type =
      item.medianHz < VOICE_PROFILE.registerLowMaxHz
        ? '低音区'
        : item.medianHz < VOICE_PROFILE.registerHighMinHz
          ? '中音区'
          : '高音区';
    return {
      start: item.start,
      end: item.end,
      type,
      confidence: round(Math.min(1, item.voicedRatio), 2),
      medianHz: round(item.medianHz, 1),
    };
  });

  const merged = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && last.type === window.type) {
      last.end = window.end;
      last.confidence = round((last.confidence + window.confidence) / 2, 2);
      delete last.medianHz;
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

/**
 * 音高稳定段占比：在 ±50 音分（四分之一音，音乐上“同一个音”的容差）内连续保持
 * ≥sustainMinSec 的有声时长，占全部有声时长的比例。
 * 演唱的乐句会把一个音撑住若干拍，说唱的每个音节只有一两帧、音高一直在动。
 * 注意不能用“有声/无声”来分句：帧长 128 ms 里本来就装着音节，轨迹几乎不会掉下去。
 */
function measureStableShare(timeline) {
  const points = Array.isArray(timeline) ? timeline : [];
  if (points.length < 2) return { voicedSec: 0, stableShare: 0, frameSec: 0 };
  const frameSec = (points[points.length - 1].time - points[0].time) / (points.length - 1);
  if (!(frameSec > 0)) return { voicedSec: 0, stableShare: 0, frameSec: 0 };
  const TOLERANCE_SEMITONES = VOICE_PROFILE.stableToleranceSemitones;
  let voicedSec = 0;
  let stableSec = 0;
  let runStart = -1;
  let sum = 0;
  let count = 0;
  const closeRun = (endIndex) => {
    if (runStart < 0) return;
    const seconds = (endIndex - runStart + 1) * frameSec;
    if (seconds >= VOICE_PROFILE.sustainMinSec) stableSec += seconds;
    runStart = -1;
    sum = 0;
    count = 0;
  };
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    if (!point.voiced || !(point.frequency > 0)) {
      closeRun(i - 1);
      continue;
    }
    voicedSec += frameSec;
    const midi = 69 + 12 * Math.log2(point.frequency / 440);
    if (runStart < 0) {
      runStart = i;
      sum = midi;
      count = 1;
      continue;
    }
    const reference = sum / count;
    if (Math.abs(midi - reference) <= TOLERANCE_SEMITONES) {
      sum += midi;
      count += 1;
    } else {
      closeRun(i - 1);
      runStart = i;
      sum = midi;
      count = 1;
    }
  }
  closeRun(points.length - 1);
  return { voicedSec, stableShare: voicedSec > 0 ? stableSec / voicedSec : 0, frameSec };
}

/**
 * 人声轨本身若被 AST 判成乐器，就不能再把音高读成“女声”。
 * 独奏弦乐/管乐/合成器持续音会被 Demucs 收进 vocals，500 Hz 的独奏小提琴
 * 在音高维度上和女声无法区分，只能靠“这条轨像不像乐器”来反证。
 */
const VOCAL_STEM_LABELS = new Set([
  'Singing',
  'Male singing',
  'Female singing',
  'Child singing',
  'Choir',
  'Vocal music',
  'Voice',
  'Humming',
  'Rapping',
  'Yodeling',
]);
const MELODIC_INSTRUMENT_GROUPS = new Set(['弦乐', '管乐', '笛子/长笛', '钢琴', '弹拨乐', '合成器']);

function stemInstrumentVerdict(stemInstruments) {
  if (!stemInstruments || !stemInstruments.primary || stemInstruments.primary === '不确定') return null;
  const labels = Array.isArray(stemInstruments.labels) ? stemInstruments.labels : [];
  // 只要模型在轨里闻到歌声类标签，就保留人声结论，不拿乐器证据去覆盖
  const hasVocalLabel = labels.some((label) => VOCAL_STEM_LABELS.has(label.name) && Number(label.score) >= 0.05);
  if (hasVocalLabel) return null;
  if (!MELODIC_INSTRUMENT_GROUPS.has(stemInstruments.primary)) return null;
  // 主类要占到至少一半窗口才作为反证：纯器乐/电子合成器被 Demucs 塞进 vocals 时，
  // 人声轨 AST 常只有一半窗口识出管乐/合成器（confidence=0.5）且没有任何歌声标签
  if (!(Number(stemInstruments.confidence) >= 0.5)) return null;
  return { name: stemInstruments.primary, confidence: round(stemInstruments.confidence, 3) };
}

/** 低置信判定：置信度缺失、主类为不确定或低于阈值时只标低置信，不改写分类器结论。 */
export function isLowConfidenceInstrument(primary, confidence) {
  const value = Number(confidence);
  return primary === '不确定' || !Number.isFinite(value) || value < INSTRUMENT_LOW_CONFIDENCE;
}

const AST_SINGING_GENDER_LABELS = Object.freeze({
  male: 'Male singing',
  female: 'Female singing',
});

/**
 * 从 /vocal 返回的 stemInstruments.labels 里取 AST 的歌声性别标签得分。
 * classify_vocal_stem 只返回最高分的前 6 个标签，所以“没出现”不是 0 分，
 * 只代表它没进前几名；这里保留 null 区分“未出现”和“出现但低分”。
 */
export function readAstSingingEvidence(stemInstruments) {
  const labels = Array.isArray(stemInstruments && stemInstruments.labels) ? stemInstruments.labels : [];
  let male = null;
  let female = null;
  for (const item of labels) {
    const name = item && item.name;
    const score = Number(item && item.score);
    if (!Number.isFinite(score)) continue;
    if (name === AST_SINGING_GENDER_LABELS.male) male = male === null ? score : Math.max(male, score);
    if (name === AST_SINGING_GENDER_LABELS.female) female = female === null ? score : Math.max(female, score);
  }
  return { male, female };
}

/**
 * 声部判定的全部规则都在这里，方便单测：
 *  - 音高 5% 分位 floorHz 给出“听起来偏男声 / 偏女声 / 中性/未定”；
 *  - 置信度是音高证据强弱的启发式映射（边界 0.5，离边界一个八度 1.0），不是校准概率；
 *  - AST 的 Male/Female singing 标签只做反证：与音高结论相反时降级为未定，不反向改判，
 *    因为 AST 在唱歌/耳语/孩子/伪音/烟嗓/多人叠唱时同样可能翻车。
 */
export function classifyVocalGender({
  floorHz,
  spoken = false,
  dualRegisterShare = 0,
  stemInstruments = null,
} = {}) {
  const ast = readAstSingingEvidence(stemInstruments);
  let side = null;
  if (!spoken && Number.isFinite(floorHz)) {
    if (floorHz < VOICE_PROFILE.maleFloorMaxHz) side = 'male';
    else if (floorHz > VOICE_PROFILE.femaleFloorMinHz) side = 'female';
  }
  const pitchVerdict = side === 'male' ? '听起来偏男声' : side === 'female' ? '听起来偏女声' : '中性/未定';
  let marginSemitones = null;
  let pitchConfidence = null;
  if (side) {
    marginSemitones =
      side === 'male'
        ? 12 * Math.log2(VOICE_PROFILE.maleFloorMaxHz / floorHz)
        : 12 * Math.log2(floorHz / VOICE_PROFILE.femaleFloorMinHz);
    marginSemitones = Math.max(0, marginSemitones);
    const span = VOICE_PROFILE.genderConfidenceSpanSemitones;
    const base = VOICE_PROFILE.genderConfidenceMin;
    pitchConfidence = round(
      base + (1 - base) * Math.min(1, marginSemitones / span),
      2,
    );
  }
  // 对侧标签出现且比同侧得分高才算反证；同侧标签缺失按 0 参与比较
  let astRelation = 'not-applicable';
  if (side) {
    const oppositeHigher =
      side === 'male'
        ? ast.female !== null && ast.female > (ast.male ?? 0)
        : ast.male !== null && ast.male > (ast.female ?? 0);
    if (oppositeHigher) astRelation = 'conflicts';
    else if ((side === 'male' && ast.male !== null) || (side === 'female' && ast.female !== null)) {
      astRelation = 'agrees';
    } else if (ast.male !== null || ast.female !== null) {
      astRelation = 'unlabeled';
    }
  }
  const dualDowngrade = !spoken && dualRegisterShare >= VOICE_PROFILE.dualRegisterUndecidedShare;
  const astConflict = astRelation === 'conflicts';
  const undecided = !side || dualDowngrade || astConflict;
  return {
    gender: undecided ? '中性/未定' : pitchVerdict,
    genderConfidence: undecided ? null : pitchConfidence,
    pitchVerdict,
    pitchConfidence,
    marginSemitones: marginSemitones === null ? null : round(marginSemitones, 2),
    ast,
    astRelation,
    astConflict,
    dualDowngrade,
  };
}

/**
 * 从人声轨的通用分析结果里提取演唱指标。
 */
function buildVocalProfile(analysis, stemInstruments = null) {
  const pitch = analysis.pitch || {};
  const points = pitch.timeline || [];
  const voiced = points.filter((point) => point.voiced && point.frequency > 0);
  const voicedRatio = pitch.voicedRatio || 0;
  /**
   * 分母只数发声帧：analyzeFrame 对静音帧根本不跑音高，静音帧不会进 timeline。
   * 用全曲帧数当分母等于用「素材里有多少停顿」来否证人声——
   * 3 秒语音、前奏很长的歌都会被算成「没有人声」。
   */
  const voicedShare = points.length ? voiced.length / points.length : 0;
  const medianHz = pitch.medianFrequency || 0;

  // 纯音乐的人声轨里往往是乐器串音：持续发声比例低，或音高超出人声常见范围
  if (!voiced.length || voicedShare < VOICE_PROFILE.minTrackVoicedShare || medianHz < 80 || medianHz > 600) {
    return {
      available: false,
      reason: '未检测到明显人声',
      voicedShare: round(voicedShare, 3),
      voicedRatio: round(voicedRatio, 3),
      medianHz: round(medianHz, 1),
    };
  }

  const instrumental = stemInstrumentVerdict(stemInstruments);
  if (instrumental) {
    return {
      available: false,
      reason: `未检测到明显人声（人声轨更像${instrumental.name}）`,
      likelyInstrument: instrumental,
      voicedShare: round(voicedShare, 3),
      voicedRatio: round(voicedRatio, 3),
      medianHz: round(medianHz, 1),
    };
  }

  const medianMidi = 69 + 12 * Math.log2(Math.max(medianHz, 1) / 440);
  const sustain = measureStableShare(pitch.timeline || []);
  const spoken = sustain.voicedSec > 0 && sustain.stableShare < VOICE_PROFILE.spokenMaxStableShare;
  // 说唱/念白里音高轨迹由辅音和鼓点串音主导，逐窗音区与声部结论都没有意义
  const timeline = spoken ? null : buildVocalTimeline(pitch.timeline || [], analysis.duration);
  const harmonicRatio = analysis.timbre ? analysis.timbre.harmonicRatio || 0 : 0;
  const breathiness = Math.max(0, Math.min(1, 1 - harmonicRatio));
  const breathLabel = breathiness >= 0.6 ? '明显' : breathiness >= 0.35 ? '轻微' : '偏少';

  // 先按音高清晰度筛掉换气、噪声和倍频帧，再取构念表里的分位点
  const selected = selectVoicedByClarity(voiced);
  const midiValues = selected
    .map((point) => 69 + 12 * Math.log2(point.frequency / 440))
    .sort((a, b) => a - b);
  const lowMidi = midiValues[Math.max(0, Math.floor(midiValues.length * VOICE_PROFILE.rangePercentile))];
  const highMidi =
    midiValues[Math.min(midiValues.length - 1, Math.floor(midiValues.length * (1 - VOICE_PROFILE.rangePercentile)))];
  const pitchRange = {
    low: noteFromMidi(lowMidi),
    high: noteFromMidi(highMidi),
    semitones: Math.round(highMidi - lowMidi),
  };

  // 声部是整条轨的属性，只判一次：看音区下限落在哪个区。
  // 阈值、分位点、重叠区全部来自 vocal-construct.mjs，重叠区一律未定，不硬判；
  // 命中说唱/念白或双音区交替过半时同样未定，AST 歌声性别标签只做反证。
  const floorMidi = midiValues[Math.floor(midiValues.length * VOICE_PROFILE.floorPercentile)];
  const floorHz = 440 * 2 ** ((floorMidi - 69) / 12);
  // 双音区交替覆盖过半窗口时，floor 只反映较低的那个声部，单一结论不成立
  const dualSeconds = (timeline || []).reduce(
    (sum, item) => (item.type === '双音区交替' ? sum + (item.end - item.start) : sum),
    0,
  );
  const voicedSeconds = (timeline || []).reduce(
    (sum, item) => (item.type === '无人声' ? sum : sum + (item.end - item.start)),
    0,
  );
  const dualRegisterShare = voicedSeconds > 0 ? dualSeconds / voicedSeconds : 0;
  const genderResult = classifyVocalGender({
    floorHz,
    spoken,
    dualRegisterShare,
    stemInstruments,
  });
  const gender = genderResult.gender;
  const genderEvidence = {
    floorHz: round(floorHz, 1),
    floorNote: noteFromMidi(floorMidi),
    floorPercentile: VOICE_PROFILE.floorPercentile,
    medianHz: round(medianHz, 1),
    pitchRange: `${pitchRange.low}–${pitchRange.high}`,
    thresholds: {
      maleFloorMaxHz: VOICE_PROFILE.maleFloorMaxHz,
      femaleFloorMinHz: VOICE_PROFILE.femaleFloorMinHz,
    },
    pitchVerdict: genderResult.pitchVerdict,
    pitchConfidence: genderResult.pitchConfidence,
    genderConfidence: genderResult.genderConfidence,
    pitchMarginSemitones: genderResult.marginSemitones,
    astSinging: genderResult.ast,
    astRelation: genderResult.astRelation,
    astConflict: genderResult.astConflict,
    dualRegisterShare: round(dualRegisterShare, 2),
    voicedShare: round(voicedShare, 2),
    stableShare: round(sustain.stableShare, 2),
    style: spoken ? 'rap/spoken' : 'sung',
    profileRev: VOICE_PROFILE_VER,
    verdict: gender,
    note: '声部结论是“听起来偏男声/偏女声”的启发式印象与置信度，不是性别鉴定',
  };

  return {
    available: true,
    durationSec: round(analysis.duration, 1),
    gender,
    genderConfidence: genderResult.genderConfidence,
    genderEvidence,
    style: spoken ? '说唱/念白' : '演唱',
    // 说唱/念白命中时，音区时间线与声部结论都不成立，直接说明原因
    reason: spoken
      ? `这条轨更像说唱/念白（音高稳定段仅占 ${(sustain.stableShare * 100).toFixed(0)}%），音区与声部判据不适用`
      : null,
    medianHz: round(medianHz, 1),
    medianNote: noteFromMidi(medianMidi),
    pitchRange,
    voicedShare: round(voicedShare, 3),
    voicedRatio: round(pitch.voicedRatio, 3),
    vibrato: estimateVibrato(pitch.timeline || []),
    breathiness: round(breathiness, 2),
    breathLabel,
    timeline,
    dynamicRangeDb: round(analysis.loudness ? analysis.loudness.dynamicRangeDb : null, 1),
    emotion: analysis.emotion ? analysis.emotion.primary : null,
  };
}

/**
 * 从视频简介里挑歌词。
 * 平台简介常贴着完整歌词（比 ASR 准，且免费），但也会混进标题党、制作信息、剧情大意。
 * 有「歌词:」标记就只取标记之后；没有标记时要求至少 8 行才认——
 * 一两段介绍文案很容易凑出 4 行，那不是歌词。
 */
function parseDescriptionLyrics(text) {
  if (!text || typeof text !== 'string') return [];
  const raw = text.split(/\r?\n/);
  let startIndex = -1;
  for (let i = 0; i < raw.length; i += 1) {
    if (/^\s*歌\s*词\s*[:：]?/.test(raw[i])) {
      startIndex = i;
      break;
    }
  }
  const hasMarker = startIndex >= 0;
  const body = hasMarker ? raw.slice(startIndex) : raw;
  const lines = body
    .map((line) => line.replace(/^\s*歌\s*词\s*[:：]?\s*/, '').replace(/#\S+/g, '').trim())
    .filter((line) => {
      if (!line) return false;
      if (/https?:\/\//i.test(line)) return false;
      // 制作/信息行：歌名、作词、编曲、制作、结构、大意……
      if (/^(歌名|曲名|作词|作曲|编曲|混音|母带|制作|演唱|歌手|策划|视频|剪辑|封面|字幕|原曲|调教|出品|结构|大意|简介|说明|监制|和声|版权)[^:：]{0,6}[:：]/.test(line)) {
        return false;
      }
      const chinese = (line.match(/[\u4e00-\u9fa5]/g) || []).length;
      return chinese >= 4;
    })
    .map((line) => line.replace(/^[-•·\d.、\s]+/, '').trim())
    .filter(Boolean);
  if (!hasMarker && lines.length < 8) return [];
  return lines.length >= 4 ? lines : [];
}

/** 字符多重集重合度：ASR 文本常有同音错字（电量/点亮），按字比重合度比按字符串相等稳 */
function textOverlap(a, b) {
  const bag = (value) => {
    const map = new Map();
    for (const ch of String(value || '').replace(/[\s\p{P}]/gu, '')) {
      map.set(ch, (map.get(ch) || 0) + 1);
    }
    return map;
  };
  const left = bag(a);
  const right = bag(b);
  let hit = 0;
  let leftTotal = 0;
  let rightTotal = 0;
  for (const [ch, count] of left) {
    leftTotal += count;
    hit += Math.min(count, right.get(ch) || 0);
  }
  for (const count of right.values()) rightTotal += count;
  return hit / Math.max(1, Math.max(leftTotal, rightTotal));
}

/**
 * 已知歌词（简介）没有时间轴，用 ASR 句子的起点给它配时间。
 * 只在前方若干句里按文字重合度找，保持顺序单调，找不到就退回比例位置。
 */
function lrcFromKnownLyrics(lines, segments) {
  const usable = segments.filter((segment) => Number.isFinite(segment.start));
  if (!usable.length) return '';
  const stamp = (seconds) => {
    const s = Math.max(0, Number(seconds) || 0);
    const minutes = Math.floor(s / 60);
    const rest = (s % 60).toFixed(2).padStart(5, '0');
    return `[${String(minutes).padStart(2, '0')}:${rest}]`;
  };
  const out = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let bestIndex = -1;
    let bestScore = 0;
    const limit = Math.min(usable.length, cursor + 6);
    for (let j = cursor; j < limit; j += 1) {
      const score = textOverlap(line, usable[j].text);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = j;
      }
    }
    if (bestIndex < 0) {
      bestIndex = Math.min(usable.length - 1, Math.round((i / Math.max(1, lines.length)) * usable.length));
    }
    out.push(`${stamp(usable[bestIndex].start)}${line}`);
    // 一句 ASR 往往盖住两三行歌词，这种情况允许共用同一句；
    // 否则前进一格，避免两句不同段落被压到同一个时间点
    const segChars = String(usable[bestIndex].text || '').replace(/[\s\p{P}]/gu, '').length;
    const lineChars = line.replace(/[\s\p{P}]/gu, '').length;
    cursor = segChars > lineChars * 1.8 ? bestIndex : Math.min(usable.length - 1, bestIndex + 1);
  }
  return out.join('\n');
}

function segmentsToLRC(segments) {
  return segments
    .map((segment) => {
      const start = Math.max(0, Number(segment.start) || 0);
      const minutes = Math.floor(start / 60);
      const seconds = (start % 60).toFixed(2).padStart(5, '0');
      const text = String(segment.text || '').trim();
      return text ? `[${String(minutes).padStart(2, '0')}:${seconds}]${text}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * 把 ASR 分段置信度附加到对齐后的歌词行。
 * 低置信度句子会在文本末尾加 “（?）”，方便人工重点校对。
 */
function markASRConfidence(alignment, asrResult) {
  const segments = Array.isArray(asrResult?.segments) ? asrResult.segments : [];
  if (!alignment || !segments.length) return;

  const used = new Set();
  let lowCount = 0;
  for (const line of alignment.lines) {
    let matchedIndex = -1;
    let bestDiff = Infinity;
    for (let index = 0; index < segments.length; index++) {
      if (used.has(index)) continue;
      const diff = Math.abs(Number(segments[index].start) - line.time);
      if (diff < bestDiff) {
        bestDiff = diff;
        matchedIndex = index;
      }
    }
    if (matchedIndex < 0 || bestDiff > 1.5) continue;
    used.add(matchedIndex);

    const confidence = Number(segments[matchedIndex].confidence);
    if (!Number.isFinite(confidence)) continue;
    line.confidence = Math.max(0, Math.min(1, confidence));
    line.lowConfidence = line.confidence < LOW_CONFIDENCE_THRESHOLD;
    if (line.lowConfidence) {
      lowCount += 1;
      line.text = `${line.text}（?）`;
    }
  }

  alignment.lowConfidenceCount = lowCount;
  alignment.lowConfidenceThreshold = LOW_CONFIDENCE_THRESHOLD;
}

/**
 * 从文件名粗略解析歌手与歌名，例如 “周杰伦 - 晴天.mp3”。
 */
function parseTrackMeta(filename = '') {
  const base = path.basename(String(filename), path.extname(String(filename)));
  const cleaned = base
    .replace(/^\s*\d{1,3}[\s._-]+/, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = cleaned.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  }
  return { artist: '', title: cleaned };
}

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function hasCjk(value) {
  return /[\u3400-\u9fff]/.test(String(value || ''));
}

async function fetchLyricsJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: {
        'user-agent': LYRICS_LOOKUP_USER_AGENT,
        accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (response.status === 404) return { status: 404, data: null };
    if (!response.ok) throw new Error(`歌词库返回 ${response.status}`);
    return { status: response.status, data: await response.json() };
  } finally {
    clearTimeout(timer);
  }
}

async function getLyricsRecord(trackName, artistName, duration, timeoutMs) {
  const params = new URLSearchParams();
  params.set('track_name', trackName);
  if (artistName) params.set('artist_name', artistName);
  if (Number.isFinite(duration) && duration > 0) params.set('duration', String(Math.round(duration)));
  const { data } = await fetchLyricsJson(
    `${LYRICS_LOOKUP_GET_URL}?${params.toString()}`,
    timeoutMs,
  );
  return data && typeof data === 'object' ? data : null;
}

async function searchLyricsLibrary(trackName, artistName, timeoutMs) {
  const params = new URLSearchParams();
  if (trackName) params.set('track_name', trackName);
  if (artistName) params.set('artist_name', artistName);
  const { data } = await fetchLyricsJson(`${LYRICS_LOOKUP_URL}?${params.toString()}`, timeoutMs);
  return Array.isArray(data) ? data : [];
}

function formatLyricsRecord(record, fallbackTitle, fallbackArtist) {
  if (!record || typeof record.syncedLyrics !== 'string' || !record.syncedLyrics.trim()) {
    return null;
  }
  return {
    provider: 'lrclib',
    id: record.id ?? null,
    title: record.trackName || fallbackTitle,
    artist: record.artistName || fallbackArtist,
    album: record.albumName || null,
    duration: Number(record.duration) || null,
    lrc: record.syncedLyrics,
  };
}

/** 标题里的推广尾巴，去掉之后再拿去搜 */
const TITLE_NOISE_CN = /(官方|高音质|完整版|无损|动态歌词|纯享|歌词版|高清|无水印|全景声|杜比)/g;
const TITLE_NOISE_EN = /\b(Hi-?Res|1080P|720P|4K|8K|60FPS|MV|LIVE|HD|OFFICIAL)\b/gi;

/**
 * 平台标题很脏，例如「【4K Hi-Res】我的天空_南征北战NZBZ 挫折和离别不过是生命中的点缀」。
 * 歌名优先取《》里的内容，其次去掉【】、括号副标题与「官方/MV/4K」这类尾巴；
 * 下划线、竖线常被当成「歌名_歌手」的分隔，拆开既多给一个候选歌名，也给一个歌手猜测。
 */
function parseTitleCandidates(value) {
  const text = String(value || '').trim();
  if (!text) return { titles: [], artist: '' };

  const titles = [];
  const book = text.match(/《([^》]{1,60})》/);
  if (book && book[1].trim()) titles.push(book[1].trim());

  const stripped = text
    .replace(/【[^】]*】/g, ' ')
    .replace(/[（(][^）)]{0,30}[）)]/g, ' ')
    .replace(TITLE_NOISE_CN, ' ')
    .replace(TITLE_NOISE_EN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped) titles.push(stripped);

  let artist = '';
  const parts = stripped.split(/[_｜|]/).map((item) => item.trim()).filter(Boolean);
  if (parts.length > 1) {
    if (parts[0].length <= 30) titles.push(parts[0]);
    const guess = String(parts[1] || '').split(/\s+/)[0];
    if (guess && guess.length >= 2 && guess.length <= 20) artist = guess;
  }

  // 超长候选基本是标题里塞的歌词，拿去搜只会污染结果
  const unique = [...new Set(titles.map((item) => item.replace(/\s+/g, ' ').trim()))].filter(
    (item) => item.length >= 2 && item.length <= 30,
  );
  return { titles: unique, artist };
}

async function fetchJsonWithHeaders(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

const NETEASE_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
  referer: 'https://music.163.com/',
  // 不带这个 cookie 时，部分接口会直接返回 -460（风控）
  cookie: 'appver=2.0.2; os=pc; osver=Microsoft-Windows-10-Professional-build-19045-64bit; channel=netease',
  accept: 'application/json, text/plain, */*',
};

async function searchNeteaseSongs(query) {
  const url =
    `${NETEASE_HOST}/api/search/get/web?csrf_token=&s=${encodeURIComponent(query)}` +
    '&type=1&offset=0&total=true&limit=8';
  const data = await fetchJsonWithHeaders(url, NETEASE_HEADERS, NETEASE_TIMEOUT_MS);
  const songs = (data && data.result && Array.isArray(data.result.songs)) ? data.result.songs : [];
  return songs.map((song) => ({
    id: song.id,
    name: String(song.name || ''),
    artists: (Array.isArray(song.artists) ? song.artists : []).map((item) => String(item.name || '')),
    durationMs: Number(song.duration) || 0,
    album: song.album ? String(song.album.name || '') : null,
  }));
}

/** 只接受带时间轴的歌词；纯文本歌词对不上句子，用它等于丢掉整段对齐 */
async function getNeteaseLyric(id) {
  const url = `${NETEASE_HOST}/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`;
  const data = await fetchJsonWithHeaders(url, NETEASE_HEADERS, NETEASE_TIMEOUT_MS);
  const lrc = data && data.lrc ? data.lrc.lyric : '';
  return typeof lrc === 'string' && /\[\d{1,2}:\d{2}/.test(lrc) ? lrc : '';
}

/**
 * 歌词库候选匹配（网易云 / QQ 音乐共用）。歌名要对上、时长差 ≤ 5 秒；
 * 歌手对不上时，只有「歌手只是从标题猜出来的」才允许兜底，调用方明确给了歌手就一律不兜底。
 * 任何一条不满足都返回 null —— 宁可回落到 ASR，也不要把别人的词贴上去。
 */
function pickLyricsSong(songs, titleCandidates, artistName, durationSec, strictArtist) {
  const targets = titleCandidates.map((item) => normalizeTitle(item)).filter(Boolean);
  if (!targets.length) return null;
  const artistKey = normalizeTitle(artistName);
  let relaxed = null;
  for (const song of songs) {
    const songTitle = normalizeTitle(song.name);
    if (!songTitle) continue;
    const titleOk = targets.some(
      (target) => songTitle === target || songTitle.includes(target) || target.includes(songTitle),
    );
    if (!titleOk) continue;
    const songDuration = song.durationMs / 1000;
    const durationKnown = durationSec > 0 && songDuration > 0;
    if (durationKnown && Math.abs(songDuration - durationSec) > LYRICS_DURATION_TOLERANCE_SEC) {
      continue;
    }
    const artistOk = artistKey
      ? song.artists.some((name) => {
          const key = normalizeTitle(name);
          return key && (key === artistKey || key.includes(artistKey) || artistKey.includes(key));
        })
      : false;
    if (artistOk) return song;
    // 只剩歌名 + 时长对得上时才兜底；没有时长就无从证明是同一首
    if (!strictArtist && durationKnown && !relaxed) relaxed = song;
  }
  return relaxed;
}

/** 网易云：搜索 → 取 LRC，命中返回与 LRCLIB 同形状的记录 */
async function lookupNeteaseLyrics(trackName, artistName, durationSec) {
  const parsed = parseTitleCandidates(trackName);
  const candidates = parsed.titles.length ? parsed.titles : [String(trackName || '').trim()].filter(Boolean);
  if (!candidates.length) return null;
  // 调用方给的歌手是硬条件；从「歌名_歌手」猜出来的只用来优选
  const artistKey = artistName || parsed.artist;
  const strictArtist = Boolean(artistName);

  const queries = [];
  if (artistKey) queries.push(`${artistKey} ${candidates[0]}`);
  for (const candidate of candidates.slice(0, 2)) queries.push(candidate);

  for (const query of [...new Set(queries)]) {
    let songs = [];
    try {
      songs = await searchNeteaseSongs(query);
    } catch {
      // 超时/风控是整条链路的事，换关键词重试只是把时间再耗一遍
      break;
    }
    const song = pickLyricsSong(songs, candidates, artistKey, durationSec, strictArtist);
    if (!song) continue;
    let lrc = '';
    try {
      lrc = await getNeteaseLyric(song.id);
    } catch {
      continue;
    }
    if (!lrc) continue;
    return {
      provider: 'netease',
      id: song.id,
      title: song.name,
      artist: song.artists.join('/'),
      album: song.album,
      duration: Math.round((song.durationMs / 1000) * 10) / 10,
      durationDiffSec:
        durationSec > 0 && song.durationMs > 0
          ? Math.round(Math.abs(song.durationMs / 1000 - durationSec) * 10) / 10
          : null,
      lrc,
    };
  }
  return null;
}

const QQ_MUSIC_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
  referer: 'https://y.qq.com/',
  accept: 'application/json, text/plain, */*',
};

const QQ_LYRIC_HEADERS = {
  ...QQ_MUSIC_HEADERS,
  referer: 'https://y.qq.com/portal/player.html',
};

async function searchQqSongs(query) {
  const url =
    `${QQ_MUSIC_HOST}/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(query)}` +
    '&format=json&p=1&n=8&cr=1&new_json=1';
  const data = await fetchJsonWithHeaders(url, QQ_MUSIC_HEADERS, QQ_MUSIC_TIMEOUT_MS);
  const songs =
    data && data.data && data.data.song && Array.isArray(data.data.song.list) ? data.data.song.list : [];
  return songs
    .map((song) => ({
      id: String(song.mid || song.songmid || ''),
      name: String(song.name || song.songname || ''),
      artists: (Array.isArray(song.singer) ? song.singer : []).map((item) => String(item.name || '')),
      durationMs: (Number(song.interval) || 0) * 1000,
      album: song.album ? String(song.album.name || '') : null,
    }))
    .filter((song) => song.id && song.name);
}

/** 只接受带时间轴的歌词；QQ 音乐部分歌曲只给纯文本或需要会员，这时返回空串跳过 */
async function getQqLyric(mid) {
  const url =
    `${QQ_MUSIC_HOST}/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}` +
    '&format=json&nobase64=1&g_tk=5381';
  const data = await fetchJsonWithHeaders(url, QQ_LYRIC_HEADERS, QQ_MUSIC_TIMEOUT_MS);
  const lyric = data && typeof data.lyric === 'string' ? data.lyric : '';
  return /\[\d{1,2}:\d{2}/.test(lyric) ? lyric : '';
}

/** QQ 音乐：搜索 → 取 LRC，命中返回与 LRCLIB 同形状的记录 */
async function lookupQqLyrics(trackName, artistName, durationSec) {
  const parsed = parseTitleCandidates(trackName);
  const candidates = parsed.titles.length ? parsed.titles : [String(trackName || '').trim()].filter(Boolean);
  if (!candidates.length) return null;
  // QQ 音乐上独立音乐/搬运歌曲的歌手名常和视频作者不一致（写成上传者或别名），
  // 所以 QQ 源允许兜底：有歌手匹配的候选优先，没有时接受「歌名 + 时长」都对得上的候选。
  const artistKey = artistName || parsed.artist;
  const strictArtist = false;

  const queries = [];
  if (artistKey) queries.push(`${artistKey} ${candidates[0]}`);
  for (const candidate of candidates.slice(0, 2)) queries.push(candidate);

  for (const query of [...new Set(queries)]) {
    let songs = [];
    try {
      songs = await searchQqSongs(query);
    } catch {
      // 超时/风控是整条链路的事，换关键词重试只是把时间再耗一遍
      break;
    }
    const song = pickLyricsSong(songs, candidates, artistKey, durationSec, strictArtist);
    if (!song) continue;
    let lrc = '';
    try {
      lrc = await getQqLyric(song.id);
    } catch {
      continue;
    }
    if (!lrc) continue;
    return {
      provider: 'qq',
      id: song.id,
      title: song.name,
      artist: song.artists.join('/'),
      album: song.album,
      duration: Math.round((song.durationMs / 1000) * 10) / 10,
      durationDiffSec:
        durationSec > 0 && song.durationMs > 0
          ? Math.round(Math.abs(song.durationMs / 1000 - durationSec) * 10) / 10
          : null,
      lrc,
    };
  }
  return null;
}

/**
 * 按歌名/歌手在线查找带时间轴的歌词。找不到、超时或关闭时返回 null。
 * 只发送歌名、歌手和时长，不上传音频。
 */
export async function lookupLyrics({ title, artist, filename, duration } = {}) {
  if (!LYRICS_LOOKUP_ENABLED) return null;

  const meta = parseTrackMeta(filename);
  const trackName = String(title || meta.title || '').trim();
  const artistName = String(artist || meta.artist || '').trim();
  if (!trackName) return null;

  const durationSec = Number(duration);
  const hasDuration = Number.isFinite(durationSec) && durationSec > 0;

  // 平台标题先清洗：LRCLIB 用清洗后的歌名，网易云还要靠原串拆出「歌名_歌手」
  const parsed = parseTitleCandidates(trackName);
  const lrclibTitle = parsed.titles[0] || trackName;

  let found = null;
  if (LYRICS_PROVIDERS.includes('lrclib')) {
    found = await lookupLrclibLyrics(lrclibTitle, artistName, durationSec, hasDuration);
  }
  if (!found && NETEASE_ENABLED) {
    found = await lookupNeteaseLyrics(trackName, artistName, durationSec).catch(() => null);
  }
  if (!found && QQ_ENABLED) {
    found = await lookupQqLyrics(trackName, artistName, durationSec).catch(() => null);
  }
  return found;
}

/** LRCLIB：优先 /api/get（单条、快），缺歌手时才用搜索兜底 */
async function lookupLrclibLyrics(trackName, artistName, durationSec, hasDuration) {
  // 首选 /api/get：返回单条记录，响应小、速度快，时长允许小幅误差
  if (artistName && hasDuration) {
    const base = Math.round(durationSec);
    for (const delta of [0, -1, 1, -2, 2]) {
      let record = null;
      try {
        record = await getLyricsRecord(trackName, artistName, base + delta, LYRICS_LOOKUP_TIMEOUT_MS);
      } catch {
        break;
      }
      const formatted = formatLyricsRecord(record, trackName, artistName);
      if (
        formatted &&
        normalizeTitle(record.trackName) === normalizeTitle(trackName) &&
        normalizeTitle(record.artistName) === normalizeTitle(artistName)
      ) {
        return formatted;
      }
    }
    // 歌名、歌手、时长都齐全但没命中，通常就是库里没有，直接回退 ASR，避免再等一次搜索
    return null;
  }

  // 文件名没有歌手时才用搜索兜底；过于宽泛的歌名（如 "blue"）容易误匹配，直接放弃
  const titleWords = trackName.split(/\s+/).filter(Boolean).length;
  if (!hasCjk(trackName) && titleWords < 2 && trackName.length < 8) return null;

  let results = [];
  try {
    results = await searchLyricsLibrary(
      trackName,
      artistName,
      LYRICS_LOOKUP_SEARCH_TIMEOUT_MS,
    );
  } catch {
    return null;
  }

  const targetTitle = normalizeTitle(trackName);
  const synced = results.filter(
    (item) =>
      typeof item.syncedLyrics === 'string' &&
      item.syncedLyrics.trim() &&
      normalizeTitle(item.trackName) === targetTitle &&
      normalizeTitle(item.artistName),
  );
  if (!synced.length) return null;

  let best = null;
  let bestDiff = Infinity;
  for (const item of synced) {
    const itemDuration = Number(item.duration);
    const diff = hasDuration && Number.isFinite(itemDuration)
      ? Math.abs(itemDuration - durationSec)
      : 0;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = item;
    }
  }
  if (!best) return null;

  // 时长差太多，可能是同名不同版本，宁可回退到 ASR
  if (hasDuration && bestDiff > Math.max(10, durationSec * 0.05)) return null;

  return formatLyricsRecord(best, trackName, artistName);
}

/**
 * 分析一段音频 Buffer。
 * @param {object} input
 * @param {Buffer} input.buffer
 * @param {string} [input.filename] 用于判断扩展名
 * @param {string} [input.lrc] 可选 LRC 文本
 * @param {boolean} [input.asr] 无 LRC 时是否调用 ASR 生成歌词
 * @param {string} [input.asrUrl] ASR 服务地址
 * @param {string} [input.language] ASR 语言提示（zh / en…；空或 auto 为自动检测）
 * @param {boolean} [input.speech] 语音输入（跳过 ASR 侧的 Demucs 人声分离与 VAD）
 * @param {boolean} [input.classical] ASR 歌词使用后，是否可选调用 LLM 做古文纠错（失败不影响分析）
 * @param {object} [input.options] 分析参数（frameSize/hopSize/minFrequency/maxFrequency）
 */
export async function analyzeBuffer({
  buffer,
  filename = 'audio.bin',
  lrc = '',
  asr = false,
  asrUrl = DEFAULT_ASR_URL,
  language = '',
  speech = false,
  title = '',
  artist = '',
  instruments = true,
  vocal = false,
  vocalSource = 'auto',
  lyricsText = '',
  subtitleLrc = '',
  classical = false,
  options = {},
}) {
  if (!buffer || !buffer.length) throw new Error('音频为空');

  const ext = (path.extname(filename) || '.bin').replace(/[^.\w]/g, '').slice(0, 10) || '.bin';
  const inputPath = path.join(os.tmpdir(), `ma-in-${randomUUID()}${ext}`);
  await writeFile(inputPath, buffer);

  // ASR 服务不认识 SILK，先转成 WAV 再发送
  let asrBuffer = buffer;
  let asrFilename = filename;

  try {
    let decoded;
    if (isSilk(buffer)) {
      decoded = await decodeSilkAudio(buffer);
      asrBuffer = encodeWav16(decoded.pcm, decoded.sampleRate);
      asrFilename = 'audio.wav';
    } else {
      // 先尝试按 WAV 解析（扩展名不可靠时也能工作），失败再交给 ffmpeg
      try {
        decoded = decodeWav(buffer);
      } catch {
        decoded = await decodeWithFfmpeg(inputPath);
      }
    }

    const analysisOptions = { frameSize: 4096, hopSize: 2048 };
    for (const key of ['frameSize', 'hopSize', 'minFrequency', 'maxFrequency', 'curveWindowSec', 'instrumentWindowSec', 'octaveFold']) {
      if (options && options[key] != null) analysisOptions[key] = options[key];
    }

    const analysis = analyzeChannelData(decoded.pcm, decoded.sampleRate, analysisOptions);
    /**
     * 极短素材只标注、不屏蔽结果：调性靠和弦统计、情绪靠音色与节奏统计，
     * 短于一个乐句时这些量都还在，但没有统计意义，直接给数字会被人当真。
     */
    if (analysis.duration > 0 && analysis.duration < SHORT_CLIP_SEC) {
      analysis.shortClip = {
        durationSec: Math.round(analysis.duration * 10) / 10,
        thresholdSec: SHORT_CLIP_SEC,
        note: `素材过短（不足 ${SHORT_CLIP_SEC} 秒），调性、速度、情绪的依据不足，仅供参考`,
      };
    }
    let alignment = lrc && String(lrc).trim() ? alignLyrics(analysis, parseLRC(lrc)) : null;
    let asrResult = null;
    let lyricsLookup = null;
    const noiseDetected = Boolean(analysis.noise && analysis.noise.detected);
    if (noiseDetected && !alignment) {
      // 噪声门控命中后不再查在线歌词、也不跑 ASR：否则 Whisper 会在噪声上编词，再被当成歌词写进摘要；
      // 调用方显式传入的 LRC 保留，不因噪声门控被清掉。
      lyricsLookup = { matched: false, skipped: 'noise' };
    }

    // 视频自带的人工字幕轨：文本与时间轴都是现成的，比任何识别都可靠
    if (!alignment && !noiseDetected && subtitleLrc && String(subtitleLrc).trim()) {
      alignment = alignLyrics(analysis, parseLRC(subtitleLrc));
      if (alignment) {
        alignment.source = 'subtitles';
        lyricsLookup = { matched: true, provider: 'subtitle-track' };
      }
    }

    // 没有歌词来源时，再尝试在线歌词库
    if (!alignment && !noiseDetected) {
      try {
        const found = await lookupLyrics({ title, artist, filename, duration: analysis.duration });
        if (found && found.lrc) {
          alignment = alignLyrics(analysis, parseLRC(found.lrc));
          if (alignment) {
            // 来源要如实写：LRCLIB、网易云和 QQ 音乐是几回事，出错时能立刻分辨是谁给的词
            alignment.source = found.provider || 'lrclib';
            alignment.lookup = {
              provider: found.provider,
              id: found.id,
              title: found.title,
              artist: found.artist,
              album: found.album,
              duration: found.duration,
              durationDiffSec: found.durationDiffSec ?? null,
            };
            lyricsLookup = { matched: true, ...alignment.lookup };
          }
        } else {
          lyricsLookup = { matched: false };
        }
      } catch (err) {
        lyricsLookup = { matched: false, error: err && err.message ? err.message : String(err) };
      }
    }

    if (!alignment && asr && !noiseDetected) {
      // 简介里的歌词比 ASR 准（省下的都是“电量听成点亮”这类同音错字），
      // 但它没有时间轴：用 ASR 的句子起点给它配时间，文字一个都不改。
      const knownLines = parseDescriptionLyrics(lyricsText);
      try {
        asrResult = await transcribeAudio(asrBuffer, asrFilename, asrUrl, language, speech);
        const asrSegments = Array.isArray(asrResult.segments) ? asrResult.segments : [];
        if (knownLines.length >= 4 && asrSegments.length) {
          const knownLrc = lrcFromKnownLyrics(knownLines, asrSegments);
          alignment = knownLrc ? alignLyrics(analysis, parseLRC(knownLrc)) : null;
          if (alignment) {
            alignment.source = 'description';
            alignment.note = `歌词取自视频简介（${knownLines.length} 行），时间轴由 ASR 配`;
            lyricsLookup = { matched: true, provider: 'video-description', lines: knownLines.length };
          }
        }
        if (!alignment && asrSegments.length) {
          let lrcSegments = asrSegments;
          let classicalCorrected = false;
          if (classical) {
            const correction = await correctClassicalLines(
              asrSegments.map((segment) => String(segment.text || '').trim()),
              { title, artist },
            );
            asrResult.classicalCorrection = {
              requested: true,
              applied: correction.applied === true,
              provider: correction.provider || null,
              model: correction.model || null,
              changedLines: correction.changedLines ?? null,
              totalLines: asrSegments.length,
              reason: correction.reason || null,
              error: correction.error || null,
            };
            if (
              correction.applied === true &&
              Array.isArray(correction.lines) &&
              correction.lines.length === asrSegments.length
            ) {
              lrcSegments = asrSegments.map((segment, index) => ({
                ...segment,
                text: correction.lines[index] || segment.text,
              }));
              asrResult.correctedText = correction.lines.join('\n');
              classicalCorrected = true;
            }
          }
          const lrcText = segmentsToLRC(lrcSegments);
          alignment = alignLyrics(analysis, parseLRC(lrcText));
          if (alignment) {
            alignment.source = 'asr';
            if (classicalCorrected) alignment.classicalCorrected = true;
            markASRConfidence(alignment, asrResult);
          }
        }
      } catch (err) {
        asrResult = { error: err && err.message ? err.message : String(err) };
      }
    }

    if (instruments && INSTRUMENTS_ENABLED) {
      try {
        const result = await classifyInstruments(asrBuffer, asrFilename);
        const segments = Array.isArray(result.segments) ? result.segments : [];
        // stems 为空说明分轨失败，音频是按整曲分类的；这个降级必须显式标出来
        const stemNames = Array.isArray(result.stems) ? result.stems : null;
        const wholeTrack = stemNames !== null && stemNames.length === 0;
        if (segments.length) {
          analysis.instrumentTimeline = segments.map((segment) => ({
            start: segment.start,
            end: segment.end,
            primary: segment.primary,
            confidence: segment.confidence,
            candidates: segment.candidates || [],
            strength: segment.strength,
            labels: segment.labels,
            events: segment.events || [],
          }));
          analysis.instrumentTimelineSource = wholeTrack ? 'ast-whole' : 'ast';
          analysis.instrumentStems = stemNames;
        }
        if (result.instruments) {
          analysis.instruments = {
            primary: result.instruments.primary,
            confidence: result.instruments.confidence,
            candidates: (result.instruments.candidates || []).map((item) => ({
              name: item.name,
              score: item.score,
            })),
            detected: result.instruments.detected || [],
            events: result.instruments.events || [],
            source: 'ast',
          };
        }
      } catch (err) {
        analysis.instrumentTimelineSource = 'heuristic';
        if (analysis.instruments) analysis.instruments.source = 'heuristic';
      }
    } else if (analysis.instruments) {
      analysis.instruments.source = 'heuristic';
    }

    // 分类器结果原样保留；低置信只标注，不按分轨能量占比改写主类/候选
    if (analysis.instruments) {
      analysis.instruments.lowConfidence = isLowConfidenceInstrument(
        analysis.instruments.primary,
        analysis.instruments.confidence,
      );
    }

    // AST 结论覆盖启发式时间线后，用最终数据重算情感（织体连贯度）
    if (
      analysis.instrumentTimelineSource === 'ast' ||
      analysis.instrumentTimelineSource === 'ast-whole'
    ) {
      analysis.emotion = rebuildEmotion(analysis);
    }

    if (vocal) {
      // 可用 vocal_source=original 强制直接用原音频，其余走 Demucs 分离
      const useOriginal = vocalSource === 'original';
      try {
        if (useOriginal) {
          analysis.vocal = { ...buildVocalProfile(analysis), source: 'original' };
        } else {
          const vocalFile = await extractVocals(asrBuffer, asrFilename);
          const vocalAudio = decodeWav(Buffer.from(vocalFile.audioBase64, 'base64'));
          // 人声轨单独开子八度修正：干声的二次谐波强，不修会把一个人读成两个声部
          const vocalAnalysis = analyzeChannelData(vocalAudio.pcm, vocalAudio.sampleRate, {
            ...analysisOptions,
            octaveFold: true,
          });
          analysis.vocal = {
            ...buildVocalProfile(vocalAnalysis, vocalFile.stemInstruments || null),
            source: 'separated',
          };
        }
      } catch (err) {
        analysis.vocal = {
          available: false,
          error: err && err.message ? err.message : String(err),
        };
      }
    }

    // 逐窗时间线在这里算一次，summary 与关系层（compare）共用同一份：
    // 谁都不再各自从 frames 重算，同一份音频只有一个响度序列定义。
    analysis.windows = buildCompactWindows(analysis, COMPACT_WINDOW_SEC);

    // 记下来源文件名：关系层靠它回答“比的是哪个文件”，contentHash 里刻意不放文件名
    analysis.file = filename;

    return { analysis, alignment, asr: asrResult, lyricsLookup };
  } finally {
    await unlink(inputPath).catch(() => {});
  }
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function appendSoundEvents(lines, result) {
  const events = result.instruments && Array.isArray(result.instruments.events) ? result.instruments.events : [];
  if (events.length) {
    const items = events
      .slice(0, 5)
      .map((event) => (event.seconds != null ? `${event.name}（约 ${event.seconds} 秒）` : event.name));
    lines.push(`声音事件：${items.join('、')}`);
  }
  const timeline = Array.isArray(result.instrumentTimeline)
    ? result.instrumentTimeline.filter((segment) => Array.isArray(segment.events) && segment.events.length)
    : [];
  if (timeline.length) {
    const items = timeline.map((segment) => {
      const names = segment.events
        .map((event) => (typeof event === 'string' ? event : event.name))
        .filter(Boolean);
      return `${fmtDuration(segment.start)}–${fmtDuration(segment.end)} ${names.join('/')}`;
    });
    lines.push(`声音事件时间线：${items.join('；')}`);
  }
}

function buildText(result) {
  const noise = result.noise && result.noise.detected ? result.noise : null;
  const lines = [`《${result.file}》 ${fmtDuration(result.durationSec)}`];
  if (result.shortClip) lines.push(`注意：${result.shortClip.note}`);
  if (noise) {
    const m = noise.metrics || {};
    lines.push(
      `类型：非音乐/噪声（${noise.reason || '频谱平坦、无稳定音高、调性置信度低'}；平坦度 ${m.flatness ?? '—'}，有声帧 ${m.voicedRatio ?? '—'}，调性置信度 ${m.keyConfidence ?? '—'}）`,
    );
  } else {
    if (result.key) {
      const keyNote = result.key.modeAdjusted
        ? `，按主和弦三音改判（色度轮廓给的是${result.key.evidence.chromaMode === 'major' ? '大调' : '小调'}）`
        : '';
      lines.push(`调性：${result.key.name}（置信度 ${Math.round(result.key.confidence * 100)}%${keyNote}）`);
    }
    if (result.rhythm.bpm) {
      lines.push(`速度：${result.rhythm.tempoLabel} · 约 ${Math.round(result.rhythm.bpm)} BPM`);
    }
    if (result.melody.noteCount > 0) {
      const leap = result.melody.intervals.leapRatio;
      lines.push(`旋律：${result.melody.contour.direction}${leap > 0.35 ? '，跳进较多' : '，以级进为主'}`);
    }
    if (result.harmony.progression.length) {
      lines.push(`和声：${result.harmony.progression.slice(0, 10).join(' → ')}`);
    }
  }
  if (result.timbre.labels) {
    const parts = [result.timbre.labels.brightness, result.timbre.labels.harmonicity].filter(Boolean);
    if (parts.length) lines.push(`音色：${parts.join('，')}`);
  }
  appendSoundEvents(lines, result);
  if (!noise) {
    if (result.instruments) {
      const ins = result.instruments;
      const others = (ins.candidates || [])
        .filter((item) => item.name !== ins.primary)
        .slice(0, 2)
        .map((item) =>
          Number.isFinite(Number(item.score))
            ? `${item.name} ${Math.round(Number(item.score) * 100)}%`
            : item.name,
        );
      const suffix = others.length ? `；候选 ${others.join('、')}` : '';
      const low = ins.lowConfidence ? '，低置信' : '';
      lines.push(`乐器：${ins.primary}（推测 ${Math.round(ins.confidence * 100)}%）${low}${suffix}`);
      if (result.instrumentTimelineSource === 'ast-whole') {
        lines.push('整曲分类：分轨不可用');
      }
    }
    if (result.instrumentTimeline && result.instrumentTimeline.length) {
      const items = result.instrumentTimeline.map(
        (segment) => `${fmtDuration(segment.start)}–${fmtDuration(segment.end)} ${segment.primary}`,
      );
      lines.push(`乐器时间线：${items.join('；')}`);
    }
  }
  if (result.vocal) {
    const v = result.vocal;
    if (v.available) {
      const range = v.pitchRange
        ? ` · 音域 ${v.pitchRange.low}–${v.pitchRange.high}（${v.pitchRange.semitones} 半音）`
        : '';
      const vibrato = v.vibrato
        ? ` · 颤音 ${v.vibrato.rateHz} Hz/${v.vibrato.depthCents} 音分（${v.vibrato.label}）`
        : ' · 颤音不明显';
      const floorText = v.genderEvidence
        ? ` · 音区下限 ${v.genderEvidence.floorNote}（${v.genderEvidence.floorHz} Hz）`
        : '';
      const genderConfidenceText = Number.isFinite(v.genderConfidence)
        ? `（置信度 ${Math.round(v.genderConfidence * 100)}%）`
        : '';
      const styleText = v.style ? ` · ${v.style}` : '';
      lines.push(
        `人声：${v.gender}${genderConfidenceText}${styleText}${floorText} · 平均 ${v.medianNote}（${v.medianHz} Hz）${range}${vibrato} · 气声${v.breathLabel}`,
      );
      if (v.reason) lines.push(`人声判据：${v.reason}`);
      if (Array.isArray(v.timeline)) {
        const items = v.timeline
          .filter((window) => window.type !== '无人声')
          .map((window) => `${fmtDuration(window.start)}–${fmtDuration(window.end)} ${window.type}`);
        if (items.length) lines.push(`音区时间线：${items.join('；')}`);
      }
    } else if (v.error) {
      lines.push(`人声：分离失败（${v.error}）`);
    } else if (v.reason) {
      lines.push(`人声：${v.reason}`);
    }
  }
  if (result.spectralCurve) {
    const sc = result.spectralCurve;
    const peaks = sc.high.peakTimes.length
      ? `，高频峰值 ${sc.high.peakTimes.slice(0, 3).map((time) => fmtDuration(time)).join('/')}`
      : '';
    lines.push(
      `频谱走势：质心 ${Math.round(sc.centroid.start)}→${Math.round(sc.centroid.end)} Hz（${sc.centroid.label}），高频 ${(sc.high.start * 100).toFixed(1)}%→${(sc.high.end * 100).toFixed(1)}%（${sc.high.label}）${peaks}`,
    );
  }
  if (!noise) {
    const d = result.emotion.dimensions;
    const emotionLabel =
      result.emotion.ambiguous && result.emotion.runnerUp
        ? `${result.emotion.primary} / ${result.emotion.runnerUp.name}`
        : result.emotion.primary;
    lines.push(
      `情感：${emotionLabel}（愉悦 ${d.valence} / 唤醒 ${d.arousal} / 紧张 ${d.tension} / 温暖 ${d.warmth}）`,
    );
  }
  if (result.lyrics && (!noise || result.lyrics.source === 'lrc')) {
    const source =
      result.lyrics.source === 'asr'
        ? result.lyrics.classicalCorrected
          ? 'ASR 识别（古文纠错）'
          : 'ASR 识别'
        : result.lyrics.source === 'lrclib'
          ? '在线歌词库（LRCLIB）'
          : result.lyrics.source === 'netease'
            ? '网易云歌词'
            : result.lyrics.source === 'qq'
              ? 'QQ 音乐歌词'
            : result.lyrics.source === 'subtitles'
              ? '视频字幕轨'
              : result.lyrics.source === 'description'
                ? '视频简介（时间轴由 ASR 配）'
                : 'LRC';
    lines.push(
      `歌词：${source}，${result.lyrics.lineCount} 句，${Math.round(result.lyrics.matchedLineRatio * 100)}% 匹配到旋律`,
    );
    const lowLines = result.lyrics.lines.filter((line) => line.lowConfidence);
    if (lowLines.length) {
      const samples = lowLines
        .slice(0, 3)
        .map((line) => `${fmtDuration(line.time)} ${line.text}`)
        .join('；');
      lines.push(`疑似听错：${lowLines.length} 句（${samples}）`);
    }
  } else if (result.asr && result.asr.error) {
    lines.push(`歌词：ASR 不可用（${result.asr.error}）`);
  }
  return lines.join('\n');
}

/**
 * 把完整分析结果压缩成适合 bot/LLM 使用的 JSON。
 */
export function buildSummary(analysis, alignment, filename = 'audio', asr = null, lyricsLookup = null) {
  const num = (value, digits = 3) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
  const p = analysis.pitch;
  const t = analysis.timbre;
  const m = analysis.melody;
  const h = analysis.harmony;
  const rh = analysis.rhythm;
  const dy = analysis.dynamics;
  const em = analysis.emotion;

  const result = {
    file: filename,
    durationSec: num(analysis.duration, 1),
    sampleRate: analysis.sampleRate,
    shortClip: analysis.shortClip || null,
    noise: analysis.noise || null,
    key: analysis.key
      ? {
          name: analysis.key.name,
          confidence: num(analysis.key.confidence),
          candidates: analysis.key.candidates.map((c) => ({ name: c.name, score: num(c.score) })),
        }
      : null,
    chroma: Object.fromEntries(NOTE_NAMES.map((name, i) => [name, num(analysis.chroma[i])])),
    pitch: {
      medianHz: num(p.medianFrequency, 1),
      meanHz: num(p.meanFrequency, 1),
      range: p.range.lowest && p.range.highest
        ? { low: p.range.lowest.full, high: p.range.highest.full, semitones: p.range.semitones }
        : null,
      voicedRatio: num(p.voicedRatio),
      topNotes: p.notes.slice(0, 8).map((note) => ({
        note: note.note,
        ratio: num(note.ratio),
        seconds: num(note.duration, 1),
      })),
    },
    timbre: {
      centroidHz: Math.round(t.centroid),
      rolloffHz: Math.round(t.rolloff),
      flatness: num(t.flatness, 4),
      harmonicRatio: num(t.harmonicRatio),
      oddEvenRatio: num(t.oddEvenRatio, 2),
      harmonicCount: Math.round(t.harmonicCount),
      lowRatio: num(t.lowRatio),
      midRatio: num(t.midRatio),
      highRatio: num(t.highRatio),
      scores: t.scores,
      labels: t.labels,
    },
    instruments: analysis.instruments
      ? {
          primary: analysis.instruments.primary,
          confidence: num(analysis.instruments.confidence),
          lowConfidence: analysis.instruments.lowConfidence === true,
          detected: analysis.instruments.detected,
          events: analysis.instruments.events || [],
          source: analysis.instruments.source || null,
          candidates: analysis.instruments.candidates.map((item) => ({
            name: item.name,
            score: num(item.score),
          })),
        }
      : null,
    spectralCurve: analysis.spectralCurve || null,
    instrumentTimeline: analysis.instrumentTimeline || null,
    instrumentTimelineSource: analysis.instrumentTimelineSource || null,
    vocal: analysis.vocal || null,
    melody: {
      noteCount: m.noteCount,
      notesPerSecond: num(m.notesPerSecond, 2),
      averageNoteDuration: num(m.averageNoteDuration, 2),
      contour: {
        direction: m.contour.direction,
        changeSemitones: num(m.contour.changeSemitones, 1),
      },
      intervals: {
        stepRatio: num(m.intervals.stepRatio),
        leapRatio: num(m.intervals.leapRatio),
        meanAbsSemitones: num(m.intervals.meanAbsSemitones, 2),
      },
      range: m.range,
    },
    harmony: {
      progression: h.progression.slice(0, 48),
      topChords: h.topChords.slice(0, 8).map((chord) => ({
        symbol: chord.symbol,
        roman: chord.roman,
        ratio: num(chord.ratio),
      })),
      transitions: h.transitions,
      majorTriadRatio: num(h.majorTriadRatio),
      minorTriadRatio: num(h.minorTriadRatio),
      diatonicRatio: h.chords.length ? num(h.diatonicRatio) : null,
      chromaticRatio: num(h.chromaticRatio),
      changeRatePerMinute: num(h.changeRatePerMinute, 1),
    },
    rhythm: {
      bpm: rh.bpm ? Math.round(rh.bpm) : null,
      bpmConfidence: num(rh.bpmConfidence, 2),
      tempoLabel: rh.tempoLabel,
      onsetRate: num(rh.onsetRate, 2),
      regularity: num(rh.regularity, 2),
    },
    dynamics: {
      trendLabel: dy.trendLabel,
      trendDb: num(dy.trendDb, 1),
      variabilityDb: num(dy.variabilityDb, 1),
    },
    emotion: {
      primary: em.primary,
      dimensions: em.dimensions,
      labels: em.labels,
      runnerUp: em.runnerUp || null,
      margin: em.margin ?? null,
      ambiguous: em.ambiguous === true,
      summary: em.summary,
    },
    loudness: {
      rmsDb: num(analysis.loudness.rmsDb, 1),
      peakDb: num(analysis.loudness.peakDb, 1),
      dynamicRangeDb: num(analysis.loudness.dynamicRangeDb, 1),
    },
    lyrics: alignment
      ? {
          source: alignment.source || 'lrc',
          classicalCorrected: alignment.classicalCorrected === true,
          title: alignment.meta.ti || null,
          artist: alignment.meta.ar || null,
          lineCount: alignment.lineCount,
          matchedLineRatio: num(alignment.noteLineRatio),
          lowConfidenceCount: alignment.lowConfidenceCount ?? null,
          lowConfidenceThreshold: num(alignment.lowConfidenceThreshold, 2),
          lookup: alignment.lookup || null,
          lines: alignment.lines.map((line) => ({
            time: num(line.time, 2),
            endTime: num(line.endTime, 2),
            text: line.text,
            confidence: num(line.confidence, 2),
            lowConfidence: line.lowConfidence === true,
            noteCount: line.noteCount,
            medianNote: line.medianNote,
            range: line.range,
            direction: line.contour.direction,
            chords: line.chords,
            loudnessDb: num(line.loudnessDb, 1),
            noteSequence: line.noteSequence,
          })),
        }
      : null,
    asr: asr
      ? {
          backend: asr.backend || null,
          model: asr.model || null,
          language: asr.language || null,
          segmentCount: Array.isArray(asr.segments) ? asr.segments.length : 0,
          text: asr.text || '',
          correctedText: asr.correctedText || null,
          classicalCorrection: asr.classicalCorrection || null,
          error: asr.error || null,
        }
      : null,
    lyricsLookup: lyricsLookup || null,
  };

  const text = buildText(result);
  // 逐窗时间线复用 analyzeBuffer 算好的那份：只给 frames 会把逐帧数组塞进响应，
  // 只给 curve 又换了定义（10log10 能量均 vs 20log10 幅度均），两条入口必须同源
  result.windows = Array.isArray(analysis.windows) ? analysis.windows : buildCompactWindows(analysis, COMPACT_WINDOW_SEC);

  return { text, result };
}

/**
 * 按时间窗汇总音频特征，供没有歌词的纯音乐或分析场景使用。
 * 每窗只保留调性、和弦、响度和亮度，避免把逐帧数据塞给模型。
 */
function buildCompactWindows(analysis, windowSec) {
  const duration = analysis.duration || 0;
  const frames = analysis.frames || [];
  const chords = analysis.harmony && Array.isArray(analysis.harmony.chords) ? analysis.harmony.chords : [];
  if (!(duration > 0) || !frames.length) return [];

  const windows = [];
  for (let start = 0; start < duration; start += windowSec) {
    const end = Math.min(duration, start + windowSec);
    const chroma = new Float64Array(12);
    let rmsSum = 0;
    let centroidSum = 0;
    let highSum = 0;
    let count = 0;

    for (const frame of frames) {
      if (frame.time < start || frame.time >= end) continue;
      if (frame.rms > 1e-6) {
        rmsSum += frame.rms;
        centroidSum += (frame.timbre && frame.timbre.centroid) || 0;
        highSum += (frame.timbre && frame.timbre.highRatio) || 0;
        count++;
      }
      for (let i = 0; i < 12; i++) chroma[i] += (frame.chroma && frame.chroma[i]) || 0;
    }
    if (!count) continue;

    const key = estimateKey(chroma);
    const labels = [];
    for (const chord of chords) {
      if (chord.start < end && chord.end > start) {
        const label = chord.roman || chord.symbol;
        if (label && !labels.includes(label)) labels.push(label);
      }
    }

    windows.push({
      t: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      key: key ? key.name : null,
      chords: labels.slice(0, 4),
      db: Math.round(20 * Math.log10(rmsSum / count) * 10) / 10,
      centroidHz: Math.round(centroidSum / count),
      highRatio: Math.round((highSum / count) * 1000) / 1000,
    });
  }
  return windows;
}

/**
 * 面向 LLM 的紧凑结果：只保留摘要、时间轴和少量全局特征。
 * 与 buildSummary 的 text 完全一致，result 体积通常只有原来的几分之一。
 */
export function buildCompactSummary(
  analysis,
  alignment,
  filename = 'audio',
  asr = null,
  lyricsLookup = null,
) {
  const num = (value, digits = 3) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
  const { text } = buildSummary(analysis, alignment, filename, asr, lyricsLookup);
  const m = analysis.melody;
  const h = analysis.harmony;
  const t = analysis.timbre;

  const result = {
    file: filename,
    durationSec: num(analysis.duration, 1),
    shortClip: analysis.shortClip || null,
    noise: analysis.noise || null,
    key: analysis.key
      ? { name: analysis.key.name, confidence: num(analysis.key.confidence) }
      : null,
    bpm: analysis.rhythm.bpm ? Math.round(analysis.rhythm.bpm) : null,
    tempo: analysis.rhythm.tempoLabel,
    melody: {
      direction: m.contour.direction,
      leapRatio: num(m.intervals.leapRatio),
      range: m.range,
    },
    harmony: { progression: h.progression.slice(0, 12) },
    timbre: t.labels
      ? {
          brightness: t.labels.brightness,
          harmonicity: t.labels.harmonicity,
          centroidHz: Math.round(t.centroid),
        }
      : null,
    instruments: analysis.instruments
      ? {
          primary: analysis.instruments.primary,
          confidence: num(analysis.instruments.confidence, 2),
          lowConfidence: analysis.instruments.lowConfidence === true,
          detected: analysis.instruments.detected,
          events: analysis.instruments.events || [],
          source: analysis.instruments.source || null,
        }
      : null,
    instrumentTimeline: analysis.instrumentTimeline
      ? analysis.instrumentTimeline.map((segment) => ({
          start: segment.start,
          end: segment.end,
          primary: segment.primary,
          confidence: num(segment.confidence, 2),
          candidates: segment.candidates.map((item) => item.name),
          events: (segment.events || [])
            .map((event) => (typeof event === 'string' ? event : event.name))
            .filter(Boolean),
        }))
      : null,
    instrumentTimelineSource: analysis.instrumentTimelineSource || null,
    vocal: analysis.vocal || null,
    spectralCurve: analysis.spectralCurve
      ? {
          windowSec: analysis.spectralCurve.windowSec,
          points: analysis.spectralCurve.points.map((point) => [
            point.t,
            point.centroid,
            point.high,
          ]),
          centroid: {
            label: analysis.spectralCurve.centroid.label,
            deltaPct: num(analysis.spectralCurve.centroid.deltaPct, 2),
            cv: num(analysis.spectralCurve.centroid.cv, 2),
            peakTimes: analysis.spectralCurve.centroid.peakTimes,
          },
          high: {
            label: analysis.spectralCurve.high.label,
            deltaPct: num(analysis.spectralCurve.high.deltaPct, 2),
            cv: num(analysis.spectralCurve.high.cv, 2),
            peakTimes: analysis.spectralCurve.high.peakTimes,
          },
          correlation: num(analysis.spectralCurve.correlation, 2),
          signature: analysis.spectralCurve.signature,
        }
      : null,
    emotion: {
      primary: analysis.emotion.primary,
      dimensions: analysis.emotion.dimensions,
      runnerUp: analysis.emotion.runnerUp || null,
      margin: analysis.emotion.margin ?? null,
      ambiguous: analysis.emotion.ambiguous === true,
    },
    lyrics: alignment
      ? {
          source: alignment.source || 'lrc',
          classicalCorrected: alignment.classicalCorrected === true,
          lineCount: alignment.lineCount,
          matchedLineRatio: num(alignment.noteLineRatio, 2),
          lowConfidenceCount: alignment.lowConfidenceCount ?? null,
          lookup: alignment.lookup || null,
          lines: alignment.lines.map((line) => ({
            t: num(line.time, 2),
            text: line.text,
            conf: num(line.confidence, 2),
            low: line.lowConfidence === true,
            note: line.medianNote,
            dir: line.contour ? line.contour.direction : null,
            chords: (line.chords || []).slice(0, 3),
            db: num(line.loudnessDb, 1),
          })),
        }
      : null,
    asr: asr
      ? {
          backend: asr.backend || null,
          model: asr.model || null,
          language: asr.language || null,
          classicalCorrection: asr.classicalCorrection || null,
          error: asr.error || null,
        }
      : null,
    lookup: lyricsLookup
      ? {
          matched: lyricsLookup.matched === true,
          provider: lyricsLookup.provider || null,
          error: lyricsLookup.error || null,
        }
      : null,
  };

  // 逐窗时间线始终带上，并复用 analyzeBuffer 算好的那份：关系层的响度构念依赖 windows[].db
  result.windows = Array.isArray(analysis.windows) ? analysis.windows : buildCompactWindows(analysis, COMPACT_WINDOW_SEC);
  return { text, result };
}

/**
 * 面向 LLM 的最小结果：只回十几个标量，逐窗/逐句/曲线数据留给 query_analysis 按需取。
 */
export function buildMinimalSummary(analysis, alignment, filename = 'audio', asr = null, lyricsLookup = null) {
  const num = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
  const key = analysis.key;
  const timbre = analysis.timbre;
  const emotion = analysis.emotion;
  const vocal = analysis.vocal && analysis.vocal.available ? analysis.vocal : null;
  const minutes = Math.floor((analysis.duration || 0) / 60);
  const seconds = String(Math.round((analysis.duration || 0) % 60)).padStart(2, '0');

  const result = {
    file: filename,
    durationSec: num(analysis.duration, 1),
    shortClip: analysis.shortClip || null,
    noise: analysis.noise || null,
    key: key ? { name: key.name, confidence: num(key.confidence) } : null,
    bpm: analysis.rhythm.bpm ? Math.round(analysis.rhythm.bpm) : null,
    tempo: analysis.rhythm.tempoLabel,
    timbre: timbre.labels
      ? {
          brightness: timbre.labels.brightness,
          harmonicity: timbre.labels.harmonicity,
          centroidHz: Math.round(timbre.centroid),
        }
      : null,
    instruments: analysis.instruments
      ? {
          primary: analysis.instruments.primary,
          confidence: num(analysis.instruments.confidence),
          lowConfidence: analysis.instruments.lowConfidence === true,
          events: (analysis.instruments.events || []).slice(0, 5),
          source: analysis.instruments.source || null,
        }
      : null,
    vocal: vocal
      ? {
          gender: vocal.gender,
          genderConfidence: vocal.genderConfidence ?? null,
          medianNote: vocal.medianNote,
          medianHz: vocal.medianHz,
          pitchRange: vocal.pitchRange,
          vibrato: vocal.vibrato ? { rateHz: vocal.vibrato.rateHz, depthCents: vocal.vibrato.depthCents } : null,
          source: vocal.source || null,
        }
      : null,
    emotion: {
      primary: emotion.primary,
      dimensions: emotion.dimensions,
      runnerUp: emotion.runnerUp ? emotion.runnerUp.name : null,
      margin: emotion.margin ?? null,
      ambiguous: emotion.ambiguous === true,
    },
    lyrics: alignment
      ? {
          source: alignment.source || 'lrc',
          classicalCorrected: alignment.classicalCorrected === true,
          lineCount: alignment.lineCount,
          lowConfidenceCount: alignment.lowConfidenceCount ?? null,
        }
      : null,
    available: {
      windows: alignment ? 0 : buildCompactWindows(analysis, COMPACT_WINDOW_SEC).length,
      instrumentSegments: (analysis.instrumentTimeline || []).length,
      curvePoints: analysis.spectralCurve ? analysis.spectralCurve.points.length : 0,
      lyricLines: alignment ? alignment.lines.length : 0,
      query: 'query_analysis(file_path, start, end) 按秒取窗口/乐器/曲线/歌词',
    },
  };

  const noise = analysis.noise && analysis.noise.detected ? analysis.noise : null;
  const soundEventNames =
    analysis.instruments && Array.isArray(analysis.instruments.events)
      ? analysis.instruments.events.map((event) => event.name).filter(Boolean).slice(0, 4)
      : [];
  const parts = [`《${filename}》 ${minutes}:${seconds}`];
  if (analysis.shortClip) parts.push(`素材过短（不足 ${SHORT_CLIP_SEC} 秒），调性/情绪仅供参考`);
  if (noise) {
    parts.push(`非音乐/噪声（${noise.reason || '频谱平坦、无稳定音高、调性置信度低'}）`);
    if (soundEventNames.length) parts.push(`声音事件 ${soundEventNames.join('/')}`);
    if (timbre.labels) parts.push(`音色${timbre.labels.brightness}`);
    return { text: `${parts.join(' · ')}\n需要细节时用 query_analysis 取指定秒段。`, result };
  }
  if (key) parts.push(`${key.name}（${Math.round((key.confidence || 0) * 100)}%）`);
  if (analysis.rhythm.bpm) parts.push(`${analysis.rhythm.tempoLabel} ≈ ${Math.round(analysis.rhythm.bpm)} BPM`);
  if (timbre.labels) parts.push(`音色${timbre.labels.brightness}`);
  if (analysis.instruments) {
    const low = analysis.instruments.lowConfidence ? '，低置信' : '';
    parts.push(`乐器 ${analysis.instruments.primary}（${Math.round((analysis.instruments.confidence || 0) * 100)}%）${low}`);
  }
  if (soundEventNames.length) parts.push(`声音事件 ${soundEventNames.join('/')}`);
  if (analysis.instrumentTimelineSource === 'ast-whole') parts.push('整曲分类：分轨不可用');
  if (vocal) {
    const genderConfidence = Number.isFinite(vocal.genderConfidence)
      ? `（置信度 ${Math.round(vocal.genderConfidence * 100)}%）`
      : '';
    parts.push(`人声 ${vocal.gender}${genderConfidence} · ${vocal.medianNote}`);
  }
  const emotionLabel =
    emotion.ambiguous && emotion.runnerUp ? `${emotion.primary} / ${emotion.runnerUp.name}` : emotion.primary;
  parts.push(
    `情感 ${emotionLabel}（${emotion.dimensions.valence}/${emotion.dimensions.arousal}/${emotion.dimensions.tension}/${emotion.dimensions.warmth}）`,
  );
  if (alignment) {
    const low = alignment.lowConfidenceCount ? `，${alignment.lowConfidenceCount} 处存疑` : '';
    const corrected = alignment.classicalCorrected ? '，已古文纠错' : '';
    parts.push(`歌词 ${alignment.lineCount} 句${low}${corrected}`);
  }

  return { text: `${parts.join(' · ')}\n需要细节时用 query_analysis 取指定秒段。`, result };
}

/** 读取 PNG / JPEG 实际像素尺寸（legend=1 时 ffmpeg 会在请求尺寸外再加边栏） */
function readImageSize(buffer, outputExt, fallbackWidth, fallbackHeight) {
  if (
    outputExt === 'png' &&
    buffer.length > 24 &&
    buffer[0] === 0x89 &&
    buffer.toString('ascii', 1, 4) === 'PNG'
  ) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (outputExt === 'jpg') {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segmentLength = buffer.readUInt16BE(offset + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(7 + offset) };
      }
      offset += 2 + segmentLength;
    }
  }
  return { width: fallbackWidth, height: fallbackHeight };
}

/**
 * 用 ffmpeg 生成整段频谱图（JPEG/PNG Base64），比逐窗 JSON 更省 token。
 * legend=1 会画出时间刻度（秒）、频率刻度（Hz，对数）与 dB 色标，方便直接对秒。
 */
export async function renderSpectrogram(
  buffer,
  filename = 'audio.bin',
  { width = 1000, height = 500, format = 'jpeg', quality = 4, legend = true, ffmpegPath = DEFAULT_FFMPEG } = {},
) {
  const ext = path.extname(filename) || '.wav';
  const inputPath = path.join(os.tmpdir(), `ai-hear-spec-${randomUUID()}${ext}`);
  const outputExt = format === 'png' ? 'png' : 'jpg';
  const outputPath = path.join(os.tmpdir(), `ai-hear-spec-${randomUUID()}.${outputExt}`);
  // showspectrumpic 的 legend 会在请求尺寸外再固定加约 260×128 的刻度/色标区域
  const legendWidth = 260;
  const legendHeight = 128;
  // 老版本 ffmpeg（如 2018 年的 N-92722）不认识 fscale；逐个尝试，失败时退回旧参数
  const attempts = legend
    ? [
        { legend: true, fscale: true },
        { legend: true, fscale: false },
        { legend: false, fscale: false },
      ]
    : [
        { legend: false, fscale: true },
        { legend: false, fscale: false },
      ];
  await writeFile(inputPath, buffer);
  let lastError = null;
  try {
    for (const attempt of attempts) {
      const plotWidth = attempt.legend ? Math.max(160, width - legendWidth) : width;
      const plotHeight = attempt.legend ? Math.max(120, height - legendHeight) : height;
      // legend 边栏宽度会随刻度文字长度（时长/频率位数）浮动几到二十几像素，
      // 末尾再 scale 一次固定到请求尺寸，保证文档承诺的 1000×500 是真实像素尺寸。
      const filter =
        `showspectrumpic=s=${plotWidth}x${plotHeight}:legend=${attempt.legend ? 1 : 0}` +
        `:color=intensity:scale=log${attempt.fscale ? ':fscale=log' : ''}` +
        `,scale=${width}:${height}`;
      const args = ['-v', 'error', '-y', '-i', inputPath, '-lavfi', filter, '-frames:v', '1'];
      if (outputExt === 'jpg') args.push('-c:v', 'mjpeg', '-q:v', String(quality));
      args.push(outputPath);
      try {
        await execFileAsync(ffmpegPath, args, { timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new Error('生成频谱图需要 ffmpeg，请先安装或设置 FFMPEG_PATH');
        }
        lastError = err;
        await unlink(outputPath).catch(() => {});
        continue;
      }
      const image = await readFile(outputPath);
      const size = readImageSize(
        image,
        outputExt,
        plotWidth + (attempt.legend ? legendWidth : 0),
        plotHeight + (attempt.legend ? legendHeight : 0),
      );
      return {
        width: size.width,
        height: size.height,
        mimeType: outputExt === 'jpg' ? 'image/jpeg' : 'image/png',
        base64: image.toString('base64'),
        bytes: image.length,
      };
    }
    throw lastError || new Error('频谱图生成失败');
  } finally {
    await unlink(inputPath).catch(() => {});
    await unlink(outputPath).catch(() => {});
  }
}
