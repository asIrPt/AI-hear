import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProsody } from './prosody-core.mjs';

/** 构造 101 帧受控音高数据：freqAt(t) 的 t 为 0..1 的归一化时间 */
function makeAnalysis(freqAt) {
  const count = 101;
  const step = 0.02;
  const frames = [];
  for (let i = 0; i < count; i++) {
    frames.push({
      time: Number((i * step).toFixed(3)),
      rms: 0.1,
      pitch: { voiced: true, clarity: 0.9, frequency: freqAt(i / (count - 1)) },
    });
  }
  return {
    duration: count * step,
    frames,
    loudness: { rmsDb: -20, peakDb: -3, dynamicRangeDb: 17 },
    dynamics: { trendLabel: '平稳', variabilityDb: 1 },
  };
}

function pitchOf(analysis) {
  return buildProsody(analysis, null).prosody.pitch;
}

test('音高轮廓：上行', () => {
  const pitch = pitchOf(makeAnalysis((t) => 106 + (212 - 106) * t));
  assert.equal(pitch.contour, '上行');
  assert.ok(pitch.contourDeltaSemitones > 1, `上行差应为正且超过阈值，实际 ${pitch.contourDeltaSemitones}`);
  assert.ok(pitch.tailDeltaSemitones > 0, `句尾应高于整体中位，实际 ${pitch.tailDeltaSemitones}`);
});

test('音高轮廓：下行（不能因为按数值排序切半而误判为上行）', () => {
  const pitch = pitchOf(makeAnalysis((t) => 212 - (212 - 106) * t));
  assert.equal(pitch.contour, '下行');
  assert.ok(pitch.contourDeltaSemitones < -1, `下行差应为负且超过阈值，实际 ${pitch.contourDeltaSemitones}`);
  assert.ok(pitch.tailDeltaSemitones < 0, `句尾应低于整体中位，实际 ${pitch.tailDeltaSemitones}`);
});

test('音高轮廓：平稳', () => {
  const pitch = pitchOf(makeAnalysis(() => 150));
  assert.equal(pitch.contour, '平稳');
  assert.equal(pitch.contourDeltaSemitones, 0);
  assert.equal(pitch.tailDeltaSemitones, 0);
});
