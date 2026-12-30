import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText,
  characterErrorRate,
  wordErrorRate,
  isSpaceDelimitedText,
  tempoMatches,
  binaryClassification,
  multiClassAccuracy,
  aggregateErrorRates,
  compareWithBaseline,
} from '../eval/core.mjs';
import { runSyntheticBenchmark } from '../eval/synthetic.mjs';

test('评测指标：标点/空白/大小写归一化与 CER/WER', () => {
  assert.equal(normalizeText('春眠不觉晓，处处闻啼鸟！'), '春眠不觉晓处处闻啼鸟');
  assert.equal(normalizeText('Hello, World!'), 'helloworld');

  const perfect = characterErrorRate('春眠不觉晓，处处闻啼鸟', '春眠不觉晓处处闻啼鸟');
  assert.equal(perfect.cer, 0);
  assert.equal(perfect.edits, 0);

  const oneWrong = characterErrorRate('春眠不觉晓处处闻啼鸟', '春眠不觉晓处处闻啼乌');
  assert.equal(oneWrong.referenceLength, 10);
  assert.equal(oneWrong.substitutions, 1);
  assert.equal(oneWrong.cer, 0.1);

  const missing = characterErrorRate('abcd', 'abc');
  assert.equal(missing.deletions, 1);
  assert.equal(missing.cer, 0.25);

  const words = wordErrorRate('the quick brown fox', 'the quick fox');
  assert.equal(words.wer, 0.25);
  assert.equal(words.deletions, 1);
});

test('评测指标：中文不按空格算 WER，英文/空格分词语言才适用', () => {
  assert.equal(isSpaceDelimitedText('春眠不觉晓处处闻啼鸟'), false);
  assert.equal(isSpaceDelimitedText('春眠 不觉 晓 处处 闻 啼鸟'), false);
  assert.equal(isSpaceDelimitedText('hello world'), true);
  assert.equal(isSpaceDelimitedText('single'), false);
  assert.equal(isSpaceDelimitedText(''), false);
});

test('基线对比：任一指标变差判为退步，忽略未跑子集', () => {
  const baseline = {
    name: 'base',
    suites: {
      key: { top1Accuracy: 1 },
      pitch: { medianAbsCents: 0.6, within50Cents: 1 },
      tempo: { hitRate: 0.7143, octaveToleranceHitRate: 1 },
      noise: { accuracy: 1, precision: 1, recall: 1, f1: 1 },
    },
  };
  const same = compareWithBaseline(
    {
      suites: {
        key: { top1Accuracy: 1 },
        pitch: { medianAbsCents: 0.6, within50Cents: 1 },
      },
    },
    baseline,
  );
  assert.equal(same.ok, true);
  assert.equal(same.missingSuites.includes('tempo'), true);

  const worseKey = compareWithBaseline({ suites: { key: { top1Accuracy: 0.9583 } } }, baseline);
  assert.equal(worseKey.ok, false);
  assert.equal(worseKey.regressions[0].suite, 'key');
  assert.equal(worseKey.regressions[0].metric, 'top1Accuracy');

  // 音高误差（越低越好）变小是改进，变大是退步
  const betterPitch = compareWithBaseline({ suites: { pitch: { medianAbsCents: 0.5, within50Cents: 1 } } }, baseline);
  assert.equal(betterPitch.ok, true);
  assert.equal(betterPitch.improvements.length, 1);
  const worsePitch = compareWithBaseline({ suites: { pitch: { medianAbsCents: 1.2, within50Cents: 0.95 } } }, baseline);
  assert.equal(worsePitch.ok, false);
  assert.equal(worsePitch.regressions.length, 2);

  const skipped = compareWithBaseline({ suites: { key: { skipped: true, reason: 'boom' } } }, baseline);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.regressions[0].metric, 'suite');
});

test('评测指标：BPM 命中（含八度容差）与二分类/多分类', () => {
  assert.equal(tempoMatches(120, 120).match, true);
  assert.equal(tempoMatches(121, 120).match, true);
  const half = tempoMatches(70, 140);
  assert.equal(half.match, false);
  assert.equal(half.octaveMatch, true);
  assert.equal(half.mode, 'half');
  assert.equal(tempoMatches(95, 120).match, false);

  const binary = binaryClassification([true, true, false, false, false], [true, false, false, false, true]);
  assert.equal(binary.tp, 1);
  assert.equal(binary.fn, 1);
  assert.equal(binary.fp, 1);
  assert.equal(binary.tn, 2);
  assert.equal(binary.accuracy, 0.6);
  assert.equal(binary.precision, 0.5);
  assert.equal(binary.recall, 0.5);
  assert.equal(binary.f1, 0.5);

  const multi = multiClassAccuracy(
    [
      { truth: 'A', pred: 'A' },
      { truth: 'B', pred: 'C', candidates: ['C', 'B', 'A'] },
    ],
    2,
  );
  assert.equal(multi.top1Accuracy, 0.5);
  assert.equal(multi.topKAccuracy, 1);

  const agg = aggregateErrorRates([
    { cer: 0.2, edits: 2, referenceLength: 10 },
    { cer: 0.5, edits: 5, referenceLength: 10 },
  ]);
  assert.equal(agg.macroCer, 0.35);
  assert.equal(agg.microCer, 0.35);
  assert.equal(agg.edits, 7);
  assert.equal(agg.referenceLength, 20);
});

test('内置合成评测：噪声门控与复调判定在合成样例上可复现', () => {
  const report = runSyntheticBenchmark({ suites: ['noise', 'polyphony'] });
  assert.equal(report.suites.noise.accuracy, 1);
  assert.equal(report.suites.polyphony.accuracy, 1);
  const vocal = report.suites.polyphony.cases.find((item) => item.id === 'solo-vocal-like');
  assert.equal(vocal.pred, false);
});
