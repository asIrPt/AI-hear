/**
 * Trae 插件内的直接分析入口：不依赖 HTTP 服务，直接解码并分析本地音频/视频。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  analyzeBuffer,
  buildSummary,
  buildCompactSummary,
  renderSpectrogram,
  hasFfmpeg,
} from './analyze-core.mjs';
import {
  renderPitchTrack,
  renderPianoRoll,
  normalizeVisualTypes,
  assessPitchQuality,
} from './visualize-core.mjs';
import { buildProsody } from './prosody-core.mjs';
import { fetchMedia } from './download.mjs';
import { correctProsodyAsr } from './classical-correct.mjs';

const IMAGE_LABELS = {
  spectrogram: '频谱图',
  pitch: '音高轨迹',
  pianoRoll: '钢琴卷帘',
};

const VERSION = '0.11.3';
const MAX_FILE_BYTES = Number(process.env.AI_HEAR_FILE_LIMIT_MB || 40) * 1024 * 1024;
const EMBED_TIMEOUT_MS = Number(process.env.AUDIO_EMBED_TIMEOUT_MS) || 360000;
const EMBED_NOTE =
  '通用音频嵌入（AST 池化表示，768 维 L2 归一化），用于相似度检索/聚类/下游模型；不是声纹，也不等同于人工语义标签';

function audioEmbeddingUrl() {
  if (process.env.AUDIO_EMBED_URL) return process.env.AUDIO_EMBED_URL;
  const asr = (process.env.ASR_URL || 'http://127.0.0.1:8790/transcribe').replace(/\/$/, '');
  return asr.endsWith('/transcribe')
    ? `${asr.slice(0, -'/transcribe'.length)}/audio/embedding`
    : `${asr}/audio/embedding`;
}

async function readMedia(filePath, mediaUrl, label = 'audio') {
  const link = (mediaUrl || '').trim();
  if (link && filePath) throw new Error(`${label} 的 file_path 与 url 只能二选一`);
  if (link) {
    const media = await fetchMedia(link, { limitMB: Math.round(MAX_FILE_BYTES / 1024 / 1024) });
    if (!media.buffer.length) throw new Error(`${label} 抓取到的媒体为空`);
    return { buffer: media.buffer, filename: media.filename, source: { url: link, via: media.via } };
  }
  if (!filePath || typeof filePath !== 'string') throw new Error(`缺少 ${label} 的 file_path（或传 url）`);
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）：${absolute}`);
  }
  return { buffer: await fs.readFile(absolute), filename: path.basename(absolute), source: null };
}

async function requestEmbedding(buffer, filename) {
  const url = audioEmbeddingUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ audioBase64: buffer.toString('base64'), filename }),
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new Error(`音频嵌入服务不可用：${url}（需要本机 8790 ASR 服务已启动并加载 AST 模型）`);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      throw new Error(
        (data && data.error) ||
          `音频嵌入服务返回 ${response.status}（确认 ASR 服务 8790 已启动并安装 transformers/torch）`,
      );
    }
    if (!Array.isArray(data.embedding) || !data.embedding.length) {
      throw new Error('音频嵌入服务没有返回 embedding');
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`音频嵌入超时（${Math.round(EMBED_TIMEOUT_MS / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return null;
  return dot / Math.sqrt(normA * normB);
}

/** 提取通用音频嵌入向量；mediaUrl 传入时由插件自己抓链接 */
export async function embedAudio(filePath, mediaUrl = '') {
  const { buffer, filename, source } = await readMedia(filePath, mediaUrl);
  const data = await requestEmbedding(buffer, filename);
  return {
    ok: true,
    model: data.model || null,
    dim: data.dim || data.embedding.length,
    embedding: data.embedding,
    normalized: data.normalized !== false,
    durationSec: data.durationSec ?? null,
    windows: data.windows ?? null,
    windowSec: data.windowSec ?? null,
    device: data.device ?? null,
    source,
    note: data.note || EMBED_NOTE,
  };
}

/** 比较两段音频的通用嵌入余弦相似度 */
export async function compareAudioSimilarity(aFilePath, aUrl, bFilePath, bUrl) {
  const [a, b] = await Promise.all([
    readMedia(aFilePath, aUrl, 'a'),
    readMedia(bFilePath, bUrl, 'b'),
  ]);
  const [dataA, dataB] = await Promise.all([
    requestEmbedding(a.buffer, a.filename),
    requestEmbedding(b.buffer, b.filename),
  ]);
  if (dataA.model && dataB.model && dataA.model !== dataB.model) {
    throw new Error(`两段音频的嵌入模型不一致：${dataA.model} / ${dataB.model}`);
  }
  const similarity = cosineSimilarity(dataA.embedding, dataB.embedding);
  if (similarity == null) throw new Error('嵌入向量无效，无法计算相似度');
  return {
    ok: true,
    model: dataA.model || null,
    dim: dataA.dim || dataA.embedding.length,
    similarity: Number(similarity.toFixed(4)),
    distance: Number((1 - similarity).toFixed(4)),
    normalized: true,
    a: { filename: a.filename, durationSec: dataA.durationSec ?? null, windows: dataA.windows ?? null },
    b: { filename: b.filename, durationSec: dataB.durationSec ?? null, windows: dataB.windows ?? null },
    note: '余弦相似度：1 最接近，-1 最远；同一段音频应接近 1，重编码/剪辑/混音版本通常会低一些',
  };
}

export async function analyzeMusic(
  filePath,
  lrcPath,
  asr = true,
  asrUrl,
  title = '',
  artist = '',
  detail = 'compact',
  vocal = false,
  vocalSource = 'auto',
  mediaUrl = '',
  classical = false,
  image = false,
  imageTypes = null,
) {
  const link = (mediaUrl || '').trim();
  let buffer;
  let filename;
  let source = null;

  if (link) {
    // 链接由插件自己抓：直链直接读字节，平台页面交给 yt-dlp
    const media = await fetchMedia(link, { limitMB: Math.round(MAX_FILE_BYTES / 1024 / 1024) });
    buffer = media.buffer;
    filename = media.filename;
    source = { url: link, via: media.via };
  } else {
    if (!filePath || typeof filePath !== 'string') throw new Error('缺少 file_path（或传 url）');
    const absolute = path.resolve(filePath);
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）`);
    }
    buffer = await fs.readFile(absolute);
    filename = path.basename(absolute);
  }

  let lrc = '';
  if (lrcPath) {
    const absoluteLrc = path.resolve(lrcPath);
    lrc = await fs.readFile(absoluteLrc, 'utf8').catch(() => {
      throw new Error(`LRC 文件不存在：${absoluteLrc}`);
    });
  }

  const { analysis, alignment, asr: asrResult, lyricsLookup } = await analyzeBuffer({
    buffer,
    filename,
    lrc,
    asr: asr !== false,
    asrUrl,
    title,
    artist,
    vocal: vocal === true,
    vocalSource,
    classical: classical === true,
  });
  const summary =
    detail === 'full'
      ? buildSummary(analysis, alignment, filename, asrResult, lyricsLookup)
      : buildCompactSummary(analysis, alignment, filename, asrResult, lyricsLookup);
  const result = source ? { ...summary, source } : summary;
  if (image === true) {
    const types = normalizeVisualTypes(imageTypes);
    const images = [];
    const imageErrors = {};
    const pushImage = (kind, picture) => {
      images.push({
        kind,
        label: IMAGE_LABELS[kind],
        mimeType: picture.mimeType,
        base64: picture.base64,
        width: picture.width,
        height: picture.height,
        bytes: picture.bytes,
      });
    };
    if (types.includes('spectrogram')) {
      try {
        pushImage('spectrogram', await renderSpectrogram(buffer, filename, { width: 1000, height: 500 }));
      } catch (err) {
        imageErrors.spectrogram = err && err.message ? err.message : String(err);
      }
    }
    if (types.includes('pitch') || types.includes('pianoRoll')) {
      try {
        result.pitchQuality = assessPitchQuality(analysis);
        if (types.includes('pitch')) pushImage('pitch', renderPitchTrack(analysis, { width: 1000, height: 500 }));
        if (types.includes('pianoRoll')) pushImage('pianoRoll', renderPianoRoll(analysis, { width: 1000, height: 500 }));
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        if (types.includes('pitch')) imageErrors.pitch = message;
        if (types.includes('pianoRoll')) imageErrors.pianoRoll = message;
      }
    }
    result.images = images;
    if (Object.keys(imageErrors).length) result.imageErrors = imageErrors;
  }
  return result;
}

export async function analyzeProsody(filePath, asr = true, asrUrl, language = '', classical = false, title = '') {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少 file_path');
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`语音文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`语音文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）`);
  }
  const buffer = await fs.readFile(absolute);
  const { analysis, asr: asrResult } = await analyzeBuffer({
    buffer,
    filename: path.basename(absolute),
    asr: asr !== false,
    asrUrl,
    language,
    speech: true,
    instruments: false,
    vocal: false,
    options: { frameSize: 4096, hopSize: 1024, minFrequency: 65, maxFrequency: 600, octaveFold: true },
  });
  const correction = await correctProsodyAsr(asrResult, { classical: classical === true, title });
  const { text, prosody } = buildProsody(analysis, correction.asr);
  return {
    text,
    prosody,
    asr: asrResult || null,
    correctedText: correction.correctedText,
    classicalCorrection: correction.classicalCorrection,
  };
}

export async function healthInfo() {
  return {
    ok: true,
    version: VERSION,
    ffmpeg: await hasFfmpeg(),
    node: process.version,
    platform: process.platform,
  };
}
