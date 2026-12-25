import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeChannelData } from '../../music-analyzer.js';
import { buildSummary } from './analyze-core.mjs';

function toneAnalysis() {
  const sampleRate = 16000;
  const samples = new Float32Array(sampleRate * 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.3;
  }
  return analyzeChannelData(samples, sampleRate, { frameSize: 4096, hopSize: 2048 });
}

test('摘要输出中文声音事件与声音事件时间线', () => {
  const analysis = toneAnalysis();
  analysis.instruments = {
    primary: '不确定',
    confidence: 0,
    candidates: [],
    detected: [],
    source: 'ast',
    events: [
      { name: '狗叫', seconds: 3, score: 0.8 },
      { name: '脚步', seconds: 1.5, score: 0.4 },
    ],
  };
  analysis.instrumentTimeline = [
    { start: 0, end: 3, primary: '不确定', confidence: 0, candidates: [], events: [{ name: '狗叫', score: 0.8 }] },
    { start: 3, end: 4.5, primary: '不确定', confidence: 0, candidates: [], events: [{ name: '脚步', score: 0.4 }] },
  ];
  const { text, result } = buildSummary(analysis, null, 'event-test.wav');
  assert.match(text, /声音事件：狗叫（约 3 秒）、脚步（约 1\.5 秒）/);
  assert.match(text, /声音事件时间线：0:00–0:03 狗叫；0:03–0:05 脚步/);
  assert.equal(result.instruments.events.length, 2);
});

test('噪声门控命中时仍保留声音事件', () => {
  const analysis = toneAnalysis();
  analysis.noise = {
    detected: true,
    kind: 'broadband',
    label: '非音乐/噪声',
    reason: '频谱平坦度高、几乎没有稳定音高、调性置信度低',
    metrics: { flatness: 0.5, voicedRatio: 0, keyConfidence: 0.3, harmonicRatio: 0 },
  };
  analysis.instruments = {
    primary: '不确定',
    confidence: 0,
    candidates: [],
    detected: [],
    source: 'ast',
    events: [{ name: '电钻', seconds: 2, score: 0.9 }],
  };
  analysis.instrumentTimeline = [
    { start: 0, end: 2, primary: '不确定', confidence: 0, candidates: [], events: [{ name: '电钻', score: 0.9 }] },
  ];
  const { text } = buildSummary(analysis, null, 'noise-event.wav');
  assert.match(text, /类型：非音乐\/噪声/);
  assert.match(text, /声音事件：电钻（约 2 秒）/);
  assert.match(text, /声音事件时间线：0:00–0:02 电钻/);
});
