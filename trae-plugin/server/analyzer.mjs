/**
 * Trae 插件内的直接分析入口：不依赖 HTTP 服务，直接解码并分析本地音频/视频。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { analyzeBuffer, buildSummary, buildCompactSummary, hasFfmpeg } from './analyze-core.mjs';
import { buildProsody } from './prosody-core.mjs';
import { fetchMedia } from './download.mjs';
import { correctProsodyAsr } from './classical-correct.mjs';

const VERSION = '0.6.17';
const MAX_FILE_BYTES = Number(process.env.AI_HEAR_FILE_LIMIT_MB || 40) * 1024 * 1024;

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
  return source ? { ...summary, source } : summary;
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
