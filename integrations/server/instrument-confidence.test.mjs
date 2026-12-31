import test from 'node:test';
import assert from 'node:assert/strict';
import { isLowConfidenceInstrument } from './analyze-core.mjs';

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
