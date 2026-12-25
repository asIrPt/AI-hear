import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeChannelData } from '../../music-analyzer.js';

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
