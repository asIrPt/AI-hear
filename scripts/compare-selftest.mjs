#!/usr/bin/env node
/**
 * 关系层自检：用可手算的合成曲线验证边检测、交叉、归因与空结果语义。
 * 不依赖音频、模型或 GPU，可直接进 CI。
 */
import { buildArtifact, compareArtifacts, CONSTRUCTS } from '../integrations/server/compare-core.mjs';

let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

function makeAnalysis({ file, values, rmsDb = -20, dynamicRangeDb = 8, step = 5, sampleRate = 44100 }) {
  return {
    file,
    durationSec: values.length * step,
    sampleRate,
    spectralCurve: {
      windowSec: step,
      points: values.map((value, index) => [index * step, value, 0.1]),
    },
    windows: [],
    loudness: { rmsDb, dynamicRangeDb },
  };
}

const ramp = Array.from({ length: 24 }, (_, i) => 100 + i * 20);
const flat = Array.from({ length: 24 }, () => 350);

// 1. 自比较必须 0 事件（最强的反例测试）
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const result = compareArtifacts(a, a);
  const edges = Object.values(result.metrics).reduce(
    (sum, item) => sum + item.absolute.segments.length + item.percentile.segments.length,
    0,
  );
  const crossings = Object.values(result.metrics).reduce(
    (sum, item) => sum + item.absolute.crossings.length + item.percentile.crossings.length,
    0,
  );
  check('self-compare 0 edges', edges === 0, `edges=${edges}`);
  check('self-compare 0 crossings', crossings === 0, `crossings=${crossings}`);
  check('self-compare flagged', result.sameInput === true);
}

// 2. 完全相同内容、不同文件：差值恒 0，应当空且带 MDE
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: flat }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  check('identical values -> empty', result.empty === true);
  check('empty result carries MDE', Number.isFinite(result.mde['spectral.centroid_hz'].absolute));
}

// 3. 已知交叉：A 线性上行、B 恒定，交叉应出现在中段且带时间不确定度
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  const crossing = metric.absolute.crossings[0];
  check('known crossing found', Boolean(crossing), JSON.stringify(metric.absolute.crossings));
  if (crossing) {
    check('crossing in middle', crossing.time > 10 && crossing.time < 90, `t=${crossing.time}`);
    check('crossing has uncertainty', crossing.uncertainSec > 0, `dt=${crossing.uncertainSec}`);
  }
  check('absolute edges list both leaders', new Set(metric.absolute.segments.map((s) => s.leader)).size === 2);
}

// 4. 形状一致但整条偏移：百分位不应报差异，绝对量应报；差异区间归因为电平
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp, rmsDb: -18 }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: ramp.map((v) => v + 40), rmsDb: -22 }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('gain shift: absolute edge exists', metric.absolute.segments.length > 0);
  check(
    'gain shift: percentile agrees (same shape)',
    metric.percentile.segments.length === 0,
    JSON.stringify(metric.percentile.segments),
  );
  check('gain shift: no disagreement', result.disagreements.length === 0);
}

// 5. 归因词表封闭：只有四类，且默认未归因
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp, rmsDb: -20 }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat, rmsDb: -20 }));
  const result = compareArtifacts(a, b);
  const allowed = new Set(['电平或 EQ 偏移', '动态处理', '编码或采样差异', '未归因']);
  check(
    'attribution vocabulary closed',
    result.disagreements.every((item) => allowed.has(item.reason)),
    JSON.stringify(result.disagreements.map((d) => d.reason)),
  );
  check(
    'attribution defaults to unattributed without gain/DR evidence',
    result.disagreements.every((item) => item.reason === '未归因'),
    JSON.stringify(result.disagreements.map((d) => d.reason)),
  );
}

// 6. 构念单位规则：不允许 0–100 主观分
{
  const bad = CONSTRUCTS.filter((item) => /0-100|score/i.test(item.unit));
  check('no 0-100 constructs', bad.length === 0, JSON.stringify(bad));
}

// 7. 测量产物纯净：不得携带情感/乐器/歌词
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const text = JSON.stringify(a);
  check('artifact excludes emotion', !text.includes('emotion'));
  check('artifact excludes lyrics', !text.includes('lyric'));
  check('artifact excludes instruments', !text.includes('instrument'));
}

console.log(failed === 0 ? '\nall compare selftests passed' : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
