import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamAnalyzer } from '../music-analyzer.js';

function sine(freq, seconds, sampleRate = 16000, amplitude = 0.5) {
  const length = Math.round(seconds * sampleRate);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return samples;
}

test('StreamAnalyzer：分片推送输出音高、响度、色度、频段与实时调性', () => {
  const sampleRate = 16000;
  const samples = sine(261.63, 2, sampleRate);
  const analyzer = new StreamAnalyzer({ sampleRate, frameSize: 2048, hopSize: 512, bands: 16 });
  const frames = [];
  for (let offset = 0; offset < samples.length; offset += 1000) {
    frames.push(...analyzer.push(samples.subarray(offset, Math.min(samples.length, offset + 1000))));
  }
  assert.ok(frames.length > 20, `帧数过少：${frames.length}`);
  assert.ok(frames.some((frame) => frame.key), '应输出实时调性');
  const voiced = frames.filter((frame) => frame.pitch && frame.pitch.voiced);
  assert.ok(voiced.length > 10);
  const sample = voiced[Math.floor(voiced.length / 2)];
  assert.equal(sample.pitch.note, 'C4');
  assert.ok(Math.abs(sample.pitch.midi - 60) <= 0.1);
  assert.ok(sample.db > -40 && sample.db < 0);
  assert.equal(sample.chroma.length, 12);
  assert.ok(sample.chroma[0] >= Math.max(...sample.chroma));
  assert.equal(sample.bands.length, 16);
  assert.ok(Array.isArray(sample.bands));
  for (let i = 1; i < frames.length; i++) {
    assert.ok(frames[i].time > frames[i - 1].time);
  }
});

test('StreamAnalyzer：大块与碎块输入产生的帧数和时间一致', () => {
  const sampleRate = 8000;
  const samples = sine(440, 1.5, sampleRate);
  const whole = new StreamAnalyzer({ sampleRate, frameSize: 1024, hopSize: 256, bands: 0 });
  const wholeFrames = whole.push(samples);
  const chunked = new StreamAnalyzer({ sampleRate, frameSize: 1024, hopSize: 256, bands: 0 });
  const chunkedFrames = [];
  for (let offset = 0; offset < samples.length; offset += 333) {
    chunkedFrames.push(...chunked.push(samples.subarray(offset, Math.min(samples.length, offset + 333))));
  }
  assert.equal(chunkedFrames.length, wholeFrames.length);
  assert.equal(chunkedFrames[0].time, wholeFrames[0].time);
  assert.equal(chunkedFrames.at(-1).time, wholeFrames.at(-1).time);
});

test('StreamAnalyzer：静音帧不虚报音高', () => {
  const analyzer = new StreamAnalyzer({ sampleRate: 16000, frameSize: 1024, hopSize: 256, bands: 8 });
  const frames = analyzer.push(new Float32Array(16000));
  assert.ok(frames.length > 20);
  assert.ok(frames.every((frame) => frame.pitch === null || frame.pitch.voiced === false));
  assert.ok(frames.every((frame) => frame.rms === 0));
});

test('StreamAnalyzer：120 BPM 点击轨能估算出接近的实时 BPM', () => {
  const sampleRate = 16000;
  const duration = 6;
  const samples = new Float32Array(sampleRate * duration);
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  for (let t = 0; t < duration; t += 0.5) {
    const start = Math.round(t * sampleRate);
    for (let j = 0; j < 800 && start + j < samples.length; j++) {
      samples[start + j] = (rand() * 2 - 1) * Math.exp(-j / 150) * 0.8;
    }
  }
  const analyzer = new StreamAnalyzer({ sampleRate, frameSize: 1024, hopSize: 256, bands: 0 });
  const frames = [];
  for (let offset = 0; offset < samples.length; offset += 512) {
    frames.push(...analyzer.push(samples.subarray(offset, Math.min(samples.length, offset + 512))));
  }
  const tempos = frames.filter((frame) => frame.tempo);
  assert.ok(tempos.length > 0, '应输出实时 BPM');
  const last = tempos.at(-1).tempo;
  assert.ok(last.bpm >= 105 && last.bpm <= 135, `BPM 偏离过大：${last.bpm}`);
  assert.ok(last.confidence > 0.2);
});
