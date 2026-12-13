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
 *       "audioBase64": "...",     // 必填
 *       "filename": "song.mp3",  // 用于判断格式
 *       "lrc": "[00:12.00]...",  // 可选歌词
 *       "options": { "hopSize": 2048 }
 *     }
 */
import http from 'node:http';
import {
  analyzeBuffer,
  buildSummary,
  buildCompactSummary,
  buildMinimalSummary,
  renderSpectrogram,
  hasFfmpeg,
} from './analyze-core.mjs';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = '0.5.3';
const MAX_BODY = 80 * 1024 * 1024;
const MAX_AUDIO = 40 * 1024 * 1024;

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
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

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, { ok: true, version: VERSION, ffmpeg: ffmpegAvailable });
  }

  if (req.method === 'POST' && url.pathname === '/spectrogram') {
    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw.toString('utf8'));
      if (!payload || !payload.audioBase64) throw new Error('缺少 audioBase64');
      const audio = Buffer.from(payload.audioBase64, 'base64');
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

  if (req.method !== 'POST' || url.pathname !== '/analyze') {
    return send(res, 404, { ok: false, error: 'Not found' });
  }

  try {
    const raw = await readBody(req);
    const payload = JSON.parse(raw.toString('utf8'));
    if (!payload || !payload.audioBase64) throw new Error('缺少 audioBase64');

    const audio = Buffer.from(payload.audioBase64, 'base64');
    if (!audio.length) throw new Error('媒体数据为空');
    if (audio.length > MAX_AUDIO) throw new Error('媒体文件过大（音频/视频上限 40MB）');

    const { analysis, alignment, asr, lyricsLookup } = await analyzeBuffer({
      buffer: audio,
      filename: payload.filename || 'audio.bin',
      lrc: payload.lrc || '',
      asr: payload.asr === true,
      asrUrl: payload.asrUrl,
      title: payload.title || '',
      artist: payload.artist || '',
      instruments: payload.instruments !== false,
      vocal: payload.vocal === true,
      vocalSource: payload.vocalSource,
      options: payload.options || {},
    });
    const detail = ['compact', 'minimal'].includes(payload.detail) ? payload.detail : 'full';
    const summary =
      detail === 'minimal'
        ? buildMinimalSummary(analysis, alignment, payload.filename || 'audio', asr, lyricsLookup)
        : detail === 'compact'
          ? buildCompactSummary(analysis, alignment, payload.filename || 'audio', asr, lyricsLookup)
          : buildSummary(analysis, alignment, payload.filename || 'audio', asr, lyricsLookup);
    send(res, 200, { ok: true, detail, text: summary.text, result: summary.result });
  } catch (err) {
    console.error('[analyze]', err);
    send(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
  }
});

ffmpegAvailable = await hasFfmpeg();

server.listen(PORT, HOST, () => {
  console.log(`music-analyzer server: http://${HOST}:${PORT}`);
  console.log(`ffmpeg: ${ffmpegAvailable ? 'available' : 'missing (only WAV supported)'}`);
});
