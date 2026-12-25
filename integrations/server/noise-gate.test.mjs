import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { analyzeChannelData } from '../../music-analyzer.js';
import { analyzeBuffer, buildSummary } from './analyze-core.mjs';

const SAMPLE_RATE = 16000;
const SECONDS = 3;
const OPTIONS = { frameSize: 4096, hopSize: 2048 };

function noiseSamples(seconds = SECONDS) {
  const length = Math.round(SAMPLE_RATE * seconds);
  const samples = new Float32Array(length);
  // 固定种子的伪随机白噪声，保证测试可复现
  let state = 0x12345678;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    samples[i] = ((state / 0xffffffff) * 2 - 1) * 0.3;
  }
  return samples;
}

function sineSamples(frequency = 440, seconds = SECONDS) {
  const length = Math.round(SAMPLE_RATE * seconds);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    samples[i] = Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE) * 0.3;
  }
  return samples;
}

test('噪声门控：白噪声标记为非音乐/噪声，且不再硬算调性置信度', () => {
  const result = analyzeChannelData(noiseSamples(), SAMPLE_RATE, OPTIONS);
  assert.equal(result.noise.detected, true);
  assert.equal(result.noise.kind, 'broadband');
  assert.equal(result.noise.label, '非音乐/噪声');
  assert.ok(result.noise.metrics.flatness >= 0.15);
  assert.ok(result.noise.metrics.voicedRatio <= 0.15);
  assert.ok(result.noise.metrics.keyConfidence <= 0.7);
});

test('噪声门控：静音不误判为噪声', () => {
  const result = analyzeChannelData(new Float32Array(SAMPLE_RATE * SECONDS), SAMPLE_RATE, OPTIONS);
  assert.equal(result.noise.detected, false);
  assert.equal(result.noise.label, null);
});

test('噪声门控：纯音不误判为噪声', () => {
  const result = analyzeChannelData(sineSamples(), SAMPLE_RATE, OPTIONS);
  assert.equal(result.noise.detected, false);
  assert.ok(result.pitch.voicedRatio > 0.5);
});

function wavFromSamples(samples, sampleRate = SAMPLE_RATE) {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }
  return buffer;
}

test('噪声门控：命中噪声后短路 ASR，不把噪声上的幻觉词当歌词', async () => {
  let asrCalls = 0;
  const server = http.createServer((req, res) => {
    asrCalls += 1;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          text: '这是噪声里胡乱编出来的词',
          language: 'zh',
          segments: [
            { start: 0, end: 1.5, text: '这是噪声里胡乱编出来的词', words: [] },
          ],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const { analysis, alignment, asr, lyricsLookup } = await analyzeBuffer({
      buffer: wavFromSamples(noiseSamples()),
      filename: 'noise.wav',
      asr: true,
      asrUrl: `http://127.0.0.1:${port}/transcribe`,
      instruments: false,
    });
    assert.equal(analysis.noise.detected, true);
    assert.equal(asrCalls, 0);
    assert.equal(alignment, null);
    assert.equal(asr, null);
    assert.equal(lyricsLookup.skipped, 'noise');
    const { text } = buildSummary(analysis, alignment, 'noise.wav', asr, lyricsLookup);
    assert.doesNotMatch(text, /歌词：/);
    assert.doesNotMatch(text, /胡乱编出来的词/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('噪声门控：显式传入的 LRC 保留，只跳过在线歌词与 ASR', async () => {
  let asrCalls = 0;
  const server = http.createServer((req, res) => {
    asrCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: '', language: 'zh', segments: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const lrc = '[00:00.00]显式传入的歌词\n[00:01.50]第二句';
  try {
    const { analysis, alignment, asr } = await analyzeBuffer({
      buffer: wavFromSamples(noiseSamples()),
      filename: 'noise.wav',
      lrc,
      asr: true,
      asrUrl: `http://127.0.0.1:${port}/transcribe`,
      instruments: false,
    });
    assert.equal(analysis.noise.detected, true);
    assert.equal(asrCalls, 0);
    assert.equal(asr, null);
    assert.ok(alignment, '显式 LRC 不应被噪声门控清空');
    assert.equal(alignment.source || 'lrc', 'lrc');
    const { text, result } = buildSummary(analysis, alignment, 'noise.wav', asr, null);
    assert.match(text, /歌词：LRC，2 句/);
    assert.equal(result.lyrics.source, 'lrc');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
