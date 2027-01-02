/**
 * 通用音乐分析 HTTP 服务。
 *
 * 启动：
 *   node server.mjs
 *
 * 环境变量：
 *   PORT=8787           监听端口
 *   HOST=127.0.0.1      监听地址（远程部署用 0.0.0.0）
 *   FFMPEG_PATH=ffmpeg  ffmpeg 可执行文件路径
 *
 * 接口：
 *   GET  /health
 *   POST /analyze
 *     {
 *       "audioBase64": "...",     // 与 url 二选一
 *       "url": "https://...",     // 直链或平台页面（B站/YouTube/抖音，需 yt-dlp）
 *       "filename": "song.mp3",  // 用于判断格式
 *       "lrc": "[00:12.00]...",  // 可选歌词
 *       "options": { "hopSize": 2048 }
 *     }
 *   POST /compare
 *     {
 *       "a": { "audioBase64": "...", "filename": "a.mp3" },
 *       "b": { "audioBase64": "...", "filename": "b.mp3" }
 *     }
 *     只比测量量（构念/表示/状态/交接），不产出情感或标签；响应 { ok, version, result }
 *   POST /visualize
 *     {
 *       "audioBase64": "...",     // 与 url 二选一
 *       "url": "https://...",
 *       "filename": "song.mp3",
 *       "types": ["spectrogram", "pitch", "pianoRoll"], // 可选，默认全部三张
 *       "width": 1000, "height": 500 // 可选
 *     }
 *     返回 { ok, version, images: { spectrogram?, pitch?, pianoRoll? }, errors? }；
 *     频谱图走 ffmpeg（JPEG），音高轨迹与钢琴卷帘用纯 JS 画 PNG。只取频谱图仍可用 /spectrogram。
 *   POST /prosody
 *     {
 *       "audioBase64": "...",     // 与 url 二选一；语音输入直接喂这里
 *       "url": "https://...",
 *       "filename": "voice.m4a",
 *       "asr": true,
 *       "title": "岳阳楼记",       // 可选，古文纠错时作为篇名上下文
 *       "classical": true          // 可选，对 ASR 分段做古文纠错并替换 prosody.text
 *     }
 *     语音口径：语速 / 停顿 / 音高起伏 / 音量变化 / 重音，
 *     不报调性、和弦与情感标签；响应 { ok, text, prosody, correctedText, classicalCorrection, asr }
 *   POST /audio/embedding
 *     { "audioBase64": "...", "url": "https://...", "filename": "song.mp3" }  // audioBase64 与 url 二选一
 *     返回 { ok, version, model, dim, embedding, normalized, durationSec, windows, ... }
 *     通用音频嵌入（AST AudioSet 池化表示，768 维 L2 归一化），供检索/聚类/模型接入
 *   POST /audio/similarity
 *     { "a": { "audioBase64"|"url", "filename" }, "b": { ... } }
 *     返回 { ok, version, similarity, distance, model, dim, a, b }，余弦相似度
 *   POST /stream?sampleRate=16000&frameSize=2048&hopSize=512&bands=32&format=int16le
 *     请求体持续灌入原始 PCM 分片（默认 16k 单声道 int16le）；响应 application/x-ndjson，
 *     逐帧输出 {type:"frame", seq, time, rms, db, pitch, chroma, timbre, bands, key?, tempo?}
 *   WS   /stream（同参数）          二进制帧发送 PCM，文本帧收帧 JSON；支持 {type:"config"/"reset"/"ping"}
 *   GET  /voice-memory              列出已记住的声纹（不含向量）
 *   POST /voice-memory/remember     { name, note?, audioBase64|url, filename?, source? }
 *   POST /voice-memory/compare      { audioBase64|url, filename?, source?, name?, threshold? }
 *   POST /voice-memory/compare-pair { a: {audioBase64|url,...}, b: {audioBase64|url,...}, threshold? }
 *   POST /voice-memory/forget       { name }
 *     音色记忆：ECAPA 说话人声纹 + 余弦相似度，有伴奏默认先 Demucs 分离人声；
 *     结果只给「像同一个人 / 不太像同一个人」，不确认身份。
 */
import http from 'node:http';
import { buildArtifact, compareArtifacts } from './compare-core.mjs';
import {
  analyzeBuffer,
  buildSummary,
  buildCompactSummary,
  buildMinimalSummary,
  renderSpectrogram,
  hasFfmpeg,
} from './analyze-core.mjs';
import { fetchMedia } from './download.mjs';
import {
  renderPitchTrack,
  renderPianoRoll,
  normalizeVisualTypes,
  assessPitchQuality,
} from './visualize-core.mjs';
import { buildProsody } from './prosody-core.mjs';
import { correctProsodyAsr } from './classical-correct.mjs';
import {
  rememberVoice,
  compareVoice,
  compareVoicePair,
  listVoiceMemory,
  forgetVoice,
} from './voice-memory.mjs';
import { embedAudio, compareAudio } from './audio-embedding.mjs';
import { handleStreamPost, handleStreamUpgrade } from './stream-server.mjs';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = '0.12.0';
const MAX_BODY = 80 * 1024 * 1024;
const MAX_AUDIO = 40 * 1024 * 1024;
/** /compare 要同时收两个文件（base64 后约 1.4 倍），单独放宽请求体上限 */
const MAX_COMPARE_BODY = 120 * 1024 * 1024;

let ffmpegAvailable = false;

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    });
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'POST' && url.pathname === '/stream') {
    handleStreamPost(req, res, url, VERSION);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, { ok: true, version: VERSION, ffmpeg: ffmpegAvailable });
  }

  if (req.method === 'POST' && url.pathname === '/spectrogram') {
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw.toString('utf8'));
      const urlInput = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
      if (!payload || (!payload.audioBase64 && !urlInput)) throw new Error('缺少 audioBase64（或传 url）');
      const audio = urlInput ? (await fetchMedia(urlInput)).buffer : Buffer.from(payload.audioBase64, 'base64');
      if (!audio.length) throw new Error('媒体数据为空');
      if (audio.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');
      const width = Math.min(2000, Math.max(320, Number(payload.width) || 1000));
      const height = Math.min(1200, Math.max(200, Number(payload.height) || 500));
      const image = await renderSpectrogram(audio, payload.filename || 'audio.bin', { width, height });
      return send(res, 200, {
        ok: true,
        mimeType: image.mimeType,
        imageBase64: image.base64,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
      });
    } catch (err) {
      console.error('[spectrogram]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/visualize') {
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw.toString('utf8') || '{}');
      const urlInput = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
      if (!payload || (!payload.audioBase64 && !urlInput)) throw new Error('缺少 audioBase64（或传 url）');
      const audio = urlInput ? (await fetchMedia(urlInput)).buffer : Buffer.from(payload.audioBase64, 'base64');
      if (!audio.length) throw new Error('媒体数据为空');
      if (audio.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');
      const filename = payload.filename || 'audio.bin';
      const width = Math.min(2000, Math.max(320, Number(payload.width) || 1000));
      const height = Math.min(1200, Math.max(200, Number(payload.height) || 500));
      const types = normalizeVisualTypes(payload.types);
      const images = {};
      const errors = {};
      let pitchQuality = null;

      const toPayload = (picture) => ({
        mimeType: picture.mimeType,
        imageBase64: picture.base64,
        width: picture.width,
        height: picture.height,
        bytes: picture.bytes,
      });

      if (types.includes('spectrogram')) {
        try {
          images.spectrogram = toPayload(await renderSpectrogram(audio, filename, { width, height }));
        } catch (err) {
          errors.spectrogram = err && err.message ? err.message : String(err);
        }
      }
      if (types.includes('pitch') || types.includes('pianoRoll')) {
        try {
          // 只跑轻量测量（不跑 ASR、分轨与乐器模型），音高轨迹和卷帘都从同一份 analysis 画
          const { analysis } = await analyzeBuffer({
            buffer: audio,
            filename,
            lrc: '',
            asr: false,
            instruments: false,
            vocal: false,
          });
          pitchQuality = assessPitchQuality(analysis);
          if (types.includes('pitch')) images.pitch = toPayload(renderPitchTrack(analysis, { width, height }));
          if (types.includes('pianoRoll')) images.pianoRoll = toPayload(renderPianoRoll(analysis, { width, height }));
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          if (types.includes('pitch')) errors.pitch = message;
          if (types.includes('pianoRoll')) errors.pianoRoll = message;
        }
      }

      if (!Object.keys(images).length) {
        throw new Error(Object.values(errors).join('；') || '所有图像生成失败');
      }
      const response = { ok: true, version: VERSION, images };
      if (pitchQuality) response.pitchQuality = pitchQuality;
      if (Object.keys(errors).length) response.errors = errors;
      return send(res, 200, response);
    } catch (err) {
      console.error('[visualize]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/compare') {
    try {
      const raw = await readBody(req, MAX_COMPARE_BODY);
      const payload = JSON.parse(raw.toString('utf8') || '{}');
      const artifacts = {};
      for (const side of ['a', 'b']) {
        const entry = payload[side] || {};
        if (!entry.audioBase64) throw new Error(`缺少 ${side}.audioBase64`);
        const audio = Buffer.from(entry.audioBase64, 'base64');
        if (!audio.length) throw new Error(`${side} 媒体数据为空`);
        if (audio.length > MAX_AUDIO) throw new Error(`${side} 媒体文件过大（上限 40MB）`);
        // 关系层只吃测量量：不跑 ASR、分轨与乐器识别，避免为比较付额外的模型开销
        const { analysis } = await analyzeBuffer({
          buffer: audio,
          filename: entry.filename || `${side}.bin`,
          lrc: '',
          asr: false,
          instruments: false,
          vocal: false,
        });
        artifacts[side] = buildArtifact({ ...analysis, analyzedBy: VERSION });
      }
      return send(res, 200, { ok: true, version: VERSION, result: compareArtifacts(artifacts.a, artifacts.b) });
    } catch (err) {
      console.error('[compare]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/prosody') {
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw.toString('utf8') || '{}');
      const urlInput = typeof payload.url === 'string' ? payload.url.trim() : '';
      if (!payload.audioBase64 && !urlInput) throw new Error('缺少 audioBase64（或传 url）');

      let audio;
      let filename = payload.filename || 'voice.bin';
      let source = null;
      if (urlInput) {
        const media = await fetchMedia(urlInput);
        audio = media.buffer;
        filename = payload.filename || media.filename;
        source = { url: urlInput, via: media.via };
      } else {
        audio = Buffer.from(payload.audioBase64, 'base64');
      }
      if (!audio.length) throw new Error('媒体数据为空');
      if (audio.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');

      // 语音口径：hop 缩到 1024 让停顿有更好的时间分辨率；音高上限收到 600 Hz 并开子八度修正
      const { analysis, asr } = await analyzeBuffer({
        buffer: audio,
        filename,
        asr: payload.asr !== false,
        asrUrl: payload.asrUrl,
        language: typeof payload.language === 'string' ? payload.language : '',
        speech: true,
        instruments: false,
        vocal: false,
        options: {
          frameSize: 4096,
          hopSize: 1024,
          minFrequency: 65,
          maxFrequency: 600,
          octaveFold: true,
        },
      });
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      const correction = await correctProsodyAsr(asr, {
        classical: payload.classical === true,
        title,
      });
      const { text, prosody } = buildProsody(analysis, correction.asr);
      return send(res, 200, {
        ok: true,
        version: VERSION,
        text,
        prosody,
        correctedText: correction.correctedText,
        classicalCorrection: correction.classicalCorrection,
        asr: asr
          ? { language: asr.language || null, text: asr.text || '', error: asr.error || null }
          : null,
        source,
      });
    } catch (err) {
      console.error('[prosody]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/audio/embedding') {
    try {
      const payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = await embedAudio({
        audioBase64: payload.audioBase64,
        url: payload.url,
        filename: payload.filename,
      });
      return send(res, 200, { version: VERSION, ...result });
    } catch (err) {
      console.error('[audio/embedding]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/audio/similarity') {
    try {
      const payload = JSON.parse((await readBody(req, MAX_COMPARE_BODY)).toString('utf8') || '{}');
      const result = await compareAudio(payload.a, payload.b);
      return send(res, 200, { version: VERSION, ...result });
    } catch (err) {
      console.error('[audio/similarity]', err);
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/voice-memory') {
    try {
      return send(res, 200, { version: VERSION, ...listVoiceMemory() });
    } catch (err) {
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/voice-memory/remember') {
    try {
      const payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = await rememberVoice({
        name: payload.name,
        note: payload.note,
        source: payload.source,
        input: {
          audioBase64: payload.audioBase64,
          url: payload.url,
          filename: payload.filename,
          source: payload.source,
        },
      });
      return send(res, 200, { version: VERSION, ...result });
    } catch (err) {
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/voice-memory/compare') {
    try {
      const payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = await compareVoice({
        input: {
          audioBase64: payload.audioBase64,
          url: payload.url,
          filename: payload.filename,
          source: payload.source,
        },
        source: payload.source,
        name: payload.name,
        threshold: payload.threshold,
      });
      return send(res, 200, { version: VERSION, ...result });
    } catch (err) {
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/voice-memory/compare-pair') {
    try {
      const payload = JSON.parse((await readBody(req, MAX_COMPARE_BODY)).toString('utf8') || '{}');
      const result = await compareVoicePair({
        a: payload.a,
        b: payload.b,
        threshold: payload.threshold,
      });
      return send(res, 200, { version: VERSION, ...result });
    } catch (err) {
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/voice-memory/forget') {
    try {
      const payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      return send(res, 200, { version: VERSION, ...forgetVoice({ name: payload.name }) });
    } catch (err) {
      return send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (req.method !== 'POST' || url.pathname !== '/analyze') {
    return send(res, 404, { ok: false, error: 'Not found' });
  }

  try {
    const raw = await readBody(req);
    const payload = JSON.parse(raw.toString('utf8'));
    const urlInput = typeof payload.url === 'string' ? payload.url.trim() : '';
    if (!payload.audioBase64 && !urlInput) throw new Error('缺少 audioBase64（或传 url 让服务自己抓）');

    let audio;
    let filename = payload.filename || 'audio.bin';
    let source = null;
    let lyricsText = '';
    let subtitleLrc = '';
    let title = payload.title || '';
    let artist = payload.artist || '';
    if (urlInput) {
      // 链接由服务端抓：直链直接读字节，平台页面交给 yt-dlp
      const media = await fetchMedia(urlInput);
      if (!media.buffer.length) throw new Error('抓取到的媒体为空');
      if (media.buffer.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');
      audio = media.buffer;
      filename = payload.filename || media.filename;
      // 简介里的歌词比 ASR 准，歌名也能拿来查在线歌词库；
      // uploader 是投稿人不是歌手（B站搬运号、YouTube Topic 频道都可能对不上），
      // 当歌手传进去会把「歌手必须对上」变成误杀，所以这里不用
      lyricsText = media.description || '';
      subtitleLrc = media.subtitleLrc || '';
      title = title || media.title || '';
      source = {
        url: urlInput,
        via: media.via,
        hasDescription: Boolean(lyricsText),
        subtitle: media.subtitleLang || null,
      };
    } else {
      audio = Buffer.from(payload.audioBase64, 'base64');
      if (!audio.length) throw new Error('媒体数据为空');
      if (audio.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');
    }

    const { analysis, alignment, asr, lyricsLookup } = await analyzeBuffer({
      buffer: audio,
      filename,
      lrc: payload.lrc || '',
      asr: payload.asr === true,
      asrUrl: payload.asrUrl,
      title,
      artist,
      lyricsText,
      subtitleLrc,
      instruments: payload.instruments !== false,
      vocal: payload.vocal === true,
      vocalSource: payload.vocalSource,
      classical: payload.classical === true || payload.classicalCorrection === true,
      options: payload.options || {},
    });
    const detail = ['compact', 'minimal'].includes(payload.detail) ? payload.detail : 'full';
    const summary =
      detail === 'minimal'
        ? buildMinimalSummary(analysis, alignment, filename, asr, lyricsLookup)
        : detail === 'compact'
          ? buildCompactSummary(analysis, alignment, filename, asr, lyricsLookup)
          : buildSummary(analysis, alignment, filename, asr, lyricsLookup);
    send(res, 200, { ok: true, detail, text: summary.text, result: summary.result, source });
  } catch (err) {
    console.error('[analyze]', err);
    send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
  }
});

ffmpegAvailable = await hasFfmpeg();

server.on('upgrade', (req, socket, head) => {
  handleStreamUpgrade(req, socket, head, VERSION);
});

server.listen(PORT, HOST, () => {
  console.log(`music-analyzer server: http://${HOST}:${PORT}`);
  console.log(`ffmpeg: ${ffmpegAvailable ? 'available' : 'missing (only WAV supported)'}`);
});
