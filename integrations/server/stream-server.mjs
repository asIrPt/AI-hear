/**
 * 服务端实时流式分析：
 *   POST /stream   原始 PCM 分片从请求体持续灌入，响应按 NDJSON 逐帧吐出（application/x-ndjson）
 *   WS   /stream   WebSocket：二进制帧发送 PCM 分片，文本帧接收逐帧 JSON；支持文本配置 {type:'config'} / {type:'reset'}
 *
 * PCM 默认 16kHz 单声道 int16le；可用 query 或 WS config 改 sampleRate / frameSize / hopSize / bands / format(f32le)。
 * 每个连接独立维护 StreamAnalyzer 状态，互不影响。
 */
import crypto from 'node:crypto';
import { StreamAnalyzer } from '../../music-analyzer.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD = 8 * 1024 * 1024;

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeFormat(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (['', 'int16', 'int16le', 's16le', 'pcm16'].includes(text)) return 'int16le';
  if (['f32le', 'float32', 'float32le', 'f32', 'pcmf32'].includes(text)) return 'f32le';
  throw new Error(`不支持的 PCM 格式：${value}（支持 int16le / f32le）`);
}

function normalizeParams(raw = {}) {
  const sampleRate = clampInt(raw.sampleRate, 16000, 8000, 96000);
  let frameSize = clampInt(raw.frameSize, 2048, 512, 8192);
  // 必须是 2 的幂
  if ((frameSize & (frameSize - 1)) !== 0) {
    frameSize = 2 ** Math.round(Math.log2(frameSize));
  }
  const hopSize = clampInt(raw.hopSize, 512, 64, frameSize);
  const bands = clampInt(raw.bands, 32, 0, 128);
  const format = normalizeFormat(raw.format || raw.encoding);
  return { sampleRate, frameSize, hopSize, bands, format };
}

function paramsFromUrl(url) {
  const entries = {};
  for (const [key, value] of url.searchParams.entries()) entries[key] = value;
  return normalizeParams(entries);
}

function decodePcm(leftover, chunk, format) {
  const bytesPerSample = format === 'f32le' ? 4 : 2;
  const combined = leftover && leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
  const usable = combined.length - (combined.length % bytesPerSample);
  if (usable <= 0) return { samples: new Float32Array(0), leftover: Buffer.from(combined) };
  const count = usable / bytesPerSample;
  const samples = new Float32Array(count);
  if (format === 'f32le') {
    for (let i = 0; i < count; i++) samples[i] = combined.readFloatLE(i * 4);
  } else {
    for (let i = 0; i < count; i++) samples[i] = combined.readInt16LE(i * 2) / 32768;
  }
  const leftoverBytes = usable < combined.length ? Buffer.from(combined.subarray(usable)) : Buffer.alloc(0);
  return { samples, leftover: leftoverBytes };
}

function readyMessage(version, params) {
  return {
    type: 'ready',
    version,
    sampleRate: params.sampleRate,
    frameSize: params.frameSize,
    hopSize: params.hopSize,
    bands: params.bands,
    format: params.format,
    frameIntervalSec: Number((params.hopSize / params.sampleRate).toFixed(4)),
    fields:
      'frame: {type:"frame", seq, time, rms, db, peak, pitch{voiced,midi,note,frequency,cents,clarity}|null, chroma[12], timbre{centroidHz,rolloffHz,flatness,flux}, bands[bands], key?{name,tonic,mode,confidence}, tempo?{bpm,confidence}}',
    note: 'time 为流内音频时间（秒）；key/tempo 只在更新时出现；发送二进制 PCM 分片即可',
  };
}

function createAnalyzer(params) {
  return new StreamAnalyzer({
    sampleRate: params.sampleRate,
    frameSize: params.frameSize,
    hopSize: params.hopSize,
    bands: params.bands,
  });
}

/* ============================================================
 * POST /stream（chunked HTTP + NDJSON）
 * ============================================================ */

export function handleStreamPost(req, res, url, version) {
  let params;
  try {
    params = paramsFromUrl(url);
  } catch (err) {
    const body = JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) });
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(body);
    return;
  }
  let analyzer;
  try {
    analyzer = createAnalyzer(params);
  } catch (err) {
    const body = JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) });
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(body);
    return;
  }

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*',
  });
  const writeLine = (payload) => {
    if (!res.writableEnded) res.write(`${JSON.stringify(payload)}\n`);
  };
  writeLine(readyMessage(version, params));

  let leftover = Buffer.alloc(0);
  let frames = 0;
  let lastTime = 0;
  req.on('data', (chunk) => {
    try {
      const decoded = decodePcm(leftover, chunk, params.format);
      leftover = decoded.leftover;
      if (!decoded.samples.length) return;
      for (const frame of analyzer.push(decoded.samples)) {
        frames++;
        lastTime = frame.time;
        writeLine(frame);
      }
    } catch (err) {
      writeLine({ type: 'error', error: err && err.message ? err.message : String(err) });
    }
  });
  req.on('end', () => {
    writeLine({ type: 'done', frames, processedSec: lastTime });
    if (!res.writableEnded) res.end();
  });
  req.on('aborted', () => {
    if (!res.writableEnded) res.end();
  });
  req.on('error', () => {
    if (!res.writableEnded) res.end();
  });
}

/* ============================================================
 * WebSocket /stream（无第三方依赖的最小实现）
 * ============================================================ */

function encodeWsFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsSend(socket, opcode, payload) {
  if (socket.destroyed) return;
  try {
    socket.write(encodeWsFrame(opcode, payload));
  } catch {
    // 对端已断开，忽略
  }
}

function wsSendJson(socket, value) {
  wsSend(socket, 0x1, Buffer.from(JSON.stringify(value), 'utf8'));
}

export function handleStreamUpgrade(req, socket, head, version) {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/stream' && url.pathname !== '/stream/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  let params;
  let analyzer;
  try {
    params = paramsFromUrl(url);
    analyzer = createAnalyzer(params);
  } catch (err) {
    const message = Buffer.from(`不支持的流式参数：${err && err.message ? err.message : err}`);
    socket.write(
      `HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${message.length}\r\n\r\n`,
    );
    socket.end(message);
    return;
  }

  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay(true);

  let leftover = Buffer.alloc(0);
  let pending = Buffer.alloc(0);
  let fragments = null;
  let frames = 0;
  let closed = false;

  const sendReady = () => wsSendJson(socket, readyMessage(version, params));

  const handleBinary = (payload) => {
    try {
      const decoded = decodePcm(leftover, payload, params.format);
      leftover = decoded.leftover;
      for (const frame of analyzer.push(decoded.samples)) {
        frames++;
        wsSendJson(socket, frame);
      }
    } catch (err) {
      wsSendJson(socket, { type: 'error', error: err && err.message ? err.message : String(err) });
    }
  };

  const handleText = (payload) => {
    let message;
    try {
      message = JSON.parse(payload.toString('utf8'));
    } catch {
      wsSendJson(socket, { type: 'error', error: '文本帧必须是 JSON' });
      return;
    }
    const type = message && message.type;
    if (type === 'config') {
      try {
        const next = normalizeParams({
          ...params,
          ...message,
        });
        analyzer = createAnalyzer(next);
        params = next;
        leftover = Buffer.alloc(0);
        frames = 0;
        sendReady();
      } catch (err) {
        wsSendJson(socket, { type: 'error', error: err && err.message ? err.message : String(err) });
      }
      return;
    }
    if (type === 'reset') {
      analyzer.reset();
      leftover = Buffer.alloc(0);
      frames = 0;
      wsSendJson(socket, { type: 'reset' });
      return;
    }
    if (type === 'ping') {
      wsSendJson(socket, { type: 'pong' });
      return;
    }
    wsSendJson(socket, { type: 'error', error: `未知指令：${type}` });
  };

  const handleMessage = (opcode, payload) => {
    if (opcode === 0x1) handleText(payload);
    else if (opcode === 0x2) handleBinary(payload);
  };

  const handleFrame = (opcode, payload, fin) => {
    if (opcode === 0x8) {
      // close
      wsSend(socket, 0x8, Buffer.alloc(0));
      closed = true;
      socket.end();
      return;
    }
    if (opcode === 0x9) {
      wsSend(socket, 0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) handleMessage(opcode, payload);
      else fragments = { opcode, chunks: [payload] };
      return;
    }
    if (opcode === 0x0 && fragments) {
      fragments.chunks.push(payload);
      if (fin) {
        const data = Buffer.concat(fragments.chunks);
        const originalOpcode = fragments.opcode;
        fragments = null;
        handleMessage(originalOpcode, data);
      }
    }
  };

  const consume = (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let offset = 0;
    while (offset + 2 <= pending.length) {
      const b0 = pending[offset];
      const b1 = pending[offset + 1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let cursor = offset + 2;
      if (length === 126) {
        if (cursor + 2 > pending.length) break;
        length = pending.readUInt16BE(cursor);
        cursor += 2;
      } else if (length === 127) {
        if (cursor + 8 > pending.length) break;
        const big = pending.readBigUInt64BE(cursor);
        if (big > BigInt(MAX_WS_PAYLOAD)) throw new Error('WebSocket 帧过大');
        length = Number(big);
        cursor += 8;
      }
      let mask = null;
      if (masked) {
        if (cursor + 4 > pending.length) break;
        mask = pending.subarray(cursor, cursor + 4);
        cursor += 4;
      }
      if (cursor + length > pending.length) break;
      const payload = Buffer.from(pending.subarray(cursor, cursor + length));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      offset = cursor + length;
      handleFrame(opcode, payload, fin);
      if (closed) break;
    }
    pending = offset > 0 ? Buffer.from(pending.subarray(offset)) : pending;
  };

  socket.on('data', (chunk) => {
    try {
      consume(chunk);
    } catch (err) {
      wsSendJson(socket, { type: 'error', error: err && err.message ? err.message : String(err) });
      closed = true;
      socket.end();
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    closed = true;
    fragments = null;
  });

  sendReady();
  if (head && head.length) {
    try {
      consume(head);
    } catch {
      // 忽略握手首包解析错误
    }
  }
}

export { normalizeParams as normalizeStreamParams };
