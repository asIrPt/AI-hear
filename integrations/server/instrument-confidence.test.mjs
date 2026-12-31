import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeBuffer, buildSummary, isLowConfidenceInstrument } from './analyze-core.mjs';

test('乐器低置信判定：低于阈值标低置信，保留主类与候选分数', () => {
  assert.equal(isLowConfidenceInstrument('弦乐', 0.412), true);
  assert.equal(isLowConfidenceInstrument('钢琴', 0.72), false);
  assert.equal(isLowConfidenceInstrument('钢琴', 0.5), false);
});

test('乐器低置信判定：不确定或缺少置信度都算低置信', () => {
  assert.equal(isLowConfidenceInstrument('不确定', 0.9), true);
  assert.equal(isLowConfidenceInstrument('弦乐', null), true);
  assert.equal(isLowConfidenceInstrument('弦乐', undefined), true);
});

function makeChordWav({ seconds = 4, sampleRate = 16000 } = {}) {
  const samples = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(samples * 2);
  const freqs = [261.63, 329.63, 392.0];
  for (let i = 0; i < samples; i += 1) {
    const t = i / sampleRate;
    let value = 0;
    for (const f of freqs) value += 0.22 * Math.sin(2 * Math.PI * f * t);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test('集成回归：/instruments 给出高 vocals 占比时仍保留 AST 主类、候选与低置信标记', async () => {
  const originalFetch = globalThis.fetch;
  const segmentBase = {
    primary: '弦乐',
    confidence: 0.412,
    candidates: [
      { name: '弦乐', score: 0.412 },
      { name: '钢琴', score: 0.294 },
      { name: '鼓/打击乐', score: 0.235 },
    ],
    strength: 0.5,
    labels: [{ name: 'Violin', score: 0.6 }],
    events: [],
    // 旧规则下这组占比会触发清唱覆盖：vocals≥0.55 且 other/guitar/piano 低，但鼓和贝斯仍在
    stems: { drums: 0.22, bass: 0.08, other: 0.05, vocals: 0.57, guitar: 0.02, piano: 0.06 },
  };
  const mockInstruments = {
    ok: true,
    backend: 'ast',
    model: 'mock-ast',
    windowSec: 10,
    duration: 4,
    stems: ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals'],
    segments: [
      { start: 0, end: 2, ...segmentBase },
      { start: 2, end: 4, ...segmentBase },
    ],
    events: [],
    instruments: {
      primary: '弦乐',
      confidence: 0.412,
      candidates: [
        { name: '弦乐', score: 0.412 },
        { name: '钢琴', score: 0.294 },
        { name: '鼓/打击乐', score: 0.235 },
      ],
      detected: ['弦乐', '钢琴'],
      events: [],
      source: 'ast',
    },
    error: null,
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/instruments')) {
      return { ok: true, status: 200, async json() { return mockInstruments; } };
    }
    throw new Error(`未预期的请求：${url}`);
  };
  try {
    const { analysis, alignment } = await analyzeBuffer({
      buffer: makeChordWav(),
      filename: 'mock.wav',
      lrc: '[00:00.00]mock',
      asr: false,
      instruments: true,
      vocal: false,
    });
    assert.equal(analysis.instruments.primary, '弦乐');
    assert.equal(analysis.instruments.source, 'ast');
    assert.equal(analysis.instruments.lowConfidence, true);
    assert.equal(analysis.instruments.confidence, 0.412);
    assert.deepEqual(
      analysis.instruments.candidates.map((item) => item.name),
      ['弦乐', '钢琴', '鼓/打击乐'],
    );
    assert.equal(analysis.instrumentTimelineSource, 'ast');
    assert.equal(analysis.instrumentTimeline.length, 2);
    assert.equal(analysis.cappella, undefined);

    const summary = buildSummary(analysis, alignment, 'mock.wav');
    assert.match(summary.text, /乐器：弦乐（推测 41%），低置信；候选 钢琴 29%、鼓\/打击乐 24%/);
    assert.doesNotMatch(summary.text, /清唱|未检出伴奏/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
