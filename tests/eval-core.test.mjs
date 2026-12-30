import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText,
  characterErrorRate,
  wordErrorRate,
  tempoMatches,
  binaryClassification,
  multiClassAccuracy,
  aggregateErrorRates,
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
