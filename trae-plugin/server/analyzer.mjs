/**
 * Trae 插件内的直接分析入口：不依赖 HTTP 服务，直接解码并分析本地音频/视频。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { analyzeBuffer, buildSummary, buildCompactSummary, hasFfmpeg } from './analyze-core.mjs';

const VERSION = '0.5.10';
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
) {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少 file_path');

  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）`);
  }

  const buffer = await fs.readFile(absolute);
  let lrc = '';
  if (lrcPath) {
    const absoluteLrc = path.resolve(lrcPath);
    lrc = await fs.readFile(absoluteLrc, 'utf8').catch(() => {
      throw new Error(`LRC 文件不存在：${absoluteLrc}`);
    });
  }

  const { analysis, alignment, asr: asrResult, lyricsLookup } = await analyzeBuffer({
    buffer,
    filename: path.basename(absolute),
    lrc,
    asr: asr !== false,
    asrUrl,
    title,
    artist,
    vocal: vocal === true,
    vocalSource,
  });
  const summary =
    detail === 'full'
      ? buildSummary(analysis, alignment, path.basename(absolute), asrResult, lyricsLookup)
      : buildCompactSummary(analysis, alignment, path.basename(absolute), asrResult, lyricsLookup);
  return summary;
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
