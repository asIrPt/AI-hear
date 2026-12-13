#!/usr/bin/env node
/**
 * 关系层自检：用可手算的合成曲线验证状态机、交叉、归因、三态与版本轴。
 * 不依赖音频、模型或 GPU，可直接进 CI。
 */
import { buildArtifact, compareArtifacts, CONSTRUCTS, PLANNED_CONSTRUCTS } from '../integrations/server/compare-core.mjs';

let failed = 0;

function check(name, condition, detail = '') {
  if (condition) console.log(`PASS ${name}`);
  else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

function makeAnalysis({ file, values, rmsValues = null, rmsDb = -20, dynamicRangeDb = 8, step = 5, sampleRate = 44100 }) {
  return {
    file,
    durationSec: values.length * step,
    sampleRate,
    spectralCurve: {
      windowSec: step,
      points: values.map((value, index) => [index * step, value, 0.1]),
    },
    windows: rmsValues
      ? rmsValues.map((db, index) => ({ t: index * step, end: (index + 1) * step, db }))
      : [],
    loudness: { rmsDb, dynamicRangeDb },
  };
}

const ramp = Array.from({ length: 24 }, (_, i) => 100 + i * 20);
const flat = Array.from({ length: 24 }, () => 350);
const crossingChain = (segments, crossings) => {
  if (!segments.length || !crossings.length) return crossings.length === 0;
  if (crossings.length !== segments.length - 1) return false;
  return crossings.every((item, index) => item.from === segments[index].leader && item.to === segments[index + 1].leader);
};

// 1. 自比较必须 0 事件 / 0 交叉，且输出有 id 与父指针
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const result = compareArtifacts(a, a);
  const edges = Object.values(result.metrics).reduce(
    (sum, item) => sum + (item.absolute ? item.absolute.segments.length + item.percentile.segments.length : 0),
    0,
  );
  const crossings = Object.values(result.metrics).reduce(
    (sum, item) => sum + (item.absolute ? item.absolute.crossings.length + item.percentile.crossings.length : 0),
    0,
  );
  check('self-compare 0 edges', edges === 0, `edges=${edges}`);
  check('self-compare 0 crossings', crossings === 0, `crossings=${crossings}`);
  check('self-compare flagged', result.sameInput === true);
  check('output has content id', typeof result.id === 'string' && result.id.startsWith('cmp_'), result.id);
  check('output has parent hashes', result.parents.a.hash === a.hash && result.parents.b.hash === a.hash);
}

// 2. 相同数值、不同文件：空结果 + 三态 no-difference + MDE
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: flat }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  check('identical values -> empty', result.empty === true);
  check('empty result carries MDE', Number.isFinite(result.mde['spectral.centroid_hz'].absolute));
  check('identical values -> no-difference', result.mde['spectral.centroid_hz'].state === 'no-difference');
}

// 3. 已知交叉：crossings 必须由状态机产生，from/to 交替，且不确定度不超过最短持续
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  const crossing = metric.absolute.crossings[0];
  check('known crossing found', Boolean(crossing), JSON.stringify(metric.absolute.crossings));
  if (crossing) {
    check('crossing in middle', crossing.time > 10 && crossing.time < 90, `t=${crossing.time}`);
    check('crossing uncertainty bounded by min segment', crossing.uncertainSec <= 5 + 1e-6, `dt=${crossing.uncertainSec}`);
    check('crossing decidable', crossing.decidable === true);
  }
  check(
    'crossings follow the same state machine as segments',
    crossingChain(metric.absolute.segments, metric.absolute.crossings),
    JSON.stringify({ segments: metric.absolute.segments, crossings: metric.absolute.crossings }),
  );
}

// 4. 整体差异明显、但交接处近乎行平：交叉必须标 decidable=false
{
  // 两侧各 ±150，过渡在 8 个窗内完成，交替抖动 ±1（噪声底约 45）
  // 交接点附近两窗差 < mde，Δ 穿越 0 的斜率不足以在最短持续内定位
  const delta = Array.from({ length: 24 }, (_, i) => {
    const jitter = i % 2 ? 1 : -1;
    if (i < 8) return 150 + jitter;
    if (i < 16) return 150 - ((i - 8) * 300) / 7 + jitter;
    return -150 + jitter;
  });
  const base = 350;
  const a = buildArtifact(makeAnalysis({ file: 'a', values: delta.map((d) => base + d) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: delta.map(() => base) }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('shallow case still classified as difference', metric.absolute.state === 'difference', metric.absolute.state);
  check(
    'shallow crossing flagged undecidable',
    metric.absolute.crossings.length > 0 && metric.absolute.crossings.some((item) => item.decidable === false),
    JSON.stringify(metric.absolute.crossings),
  );
  check(
    'undecidable crossing reports raw uncertainty beyond min segment',
    metric.absolute.crossings.every((item) => !item.decidable || item.uncertainSec > 5),
    JSON.stringify(metric.absolute.crossings),
  );
}

// 5. 形状一致、整体偏移：绝对量报差异，百分位不报，且不产生分歧
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp, rmsDb: -18 }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: ramp.map((v) => v + 40), rmsDb: -22 }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('gain shift: absolute edge exists', metric.absolute.segments.length > 0);
  check('gain shift: percentile has no edge', metric.percentile.segments.length === 0, JSON.stringify(metric.percentile.segments));
  check('gain shift: no disagreement', result.disagreements.length === 0);
}

// 6. 归因用区间 MDE：0.97 dB 的电平差必须归为「电平或 EQ 偏移」
{
  const a = buildArtifact(
    makeAnalysis({ file: 'a', values: ramp, rmsValues: Array.from({ length: 24 }, () => -18) }),
  );
  const b = buildArtifact(
    makeAnalysis({ file: 'b', values: flat, rmsValues: Array.from({ length: 24 }, () => -18.97) }),
  );
  const result = compareArtifacts(a, b);
  check('interval disagreement exists', result.disagreements.length > 0, JSON.stringify(result.disagreements));
  check(
    '0.97 dB level diff attributed to level/EQ',
    result.disagreements.every((item) => item.reason === '电平或 EQ 偏移'),
    JSON.stringify(result.disagreements.map((item) => item.reason)),
  );
}

// 7. 无电平/动态证据时默认未归因，且词表封闭
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp, rmsDb: -20 }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat, rmsDb: -20 }));
  const result = compareArtifacts(a, b);
  const allowed = new Set(['电平或 EQ 偏移', '动态处理', '编码或采样差异', '未归因']);
  check(
    'attribution vocabulary closed',
    result.disagreements.every((item) => allowed.has(item.reason)),
    JSON.stringify(result.disagreements.map((item) => item.reason)),
  );
  check(
    'attribution defaults to unattributed without evidence',
    result.disagreements.every((item) => item.reason === '未归因'),
    JSON.stringify(result.disagreements.map((item) => item.reason)),
  );
}

// 8. 版本轴：每个构念单独哈希 + 容差对象 + 父指针
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  check('construct root is hash', /^[0-9a-f]{12}$/.test(result.versions.construct), result.versions.construct);
  check(
    'per-construct hashes recorded',
    CONSTRUCTS.every((item) => /^[0-9a-f]{12}$/.test(result.versions.constructs[item.id])),
    JSON.stringify(result.versions.constructs),
  );
  check(
    'tolerance carries rev and hash',
    typeof result.versions.tolerance.rev === 'number' && /^[0-9a-f]{12}$/.test(result.versions.tolerance.hash),
    JSON.stringify(result.versions.tolerance),
  );
}

// 9. 构念单位规则：不允许 0–100 主观分
{
  const bad = CONSTRUCTS.filter((item) => /0-100|score/i.test(item.unit));
  check('no 0-100 constructs', bad.length === 0, JSON.stringify(bad));
}

// 10. 测量产物纯净：不得携带情感/乐器/歌词
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const text = JSON.stringify(a);
  check('artifact excludes emotion', !text.includes('emotion'));
  check('artifact excludes lyrics', !text.includes('lyric'));
  check('artifact excludes instruments', !text.includes('instrument'));
}

// 11. 入口兼容：full 结果的 spectralCurve 是对象点，buildArtifact 不得静默变空
{
  const values = ramp;
  const fullShape = {
    file: 'full',
    duration: values.length * 5,
    sampleRate: 44100,
    spectralCurve: {
      windowSec: 5,
      points: values.map((value, index) => ({ t: index * 5, end: (index + 1) * 5, centroid: value, high: 0.1 })),
    },
    frames: Array.from({ length: 240 }, (_, i) => ({ time: i * 0.5, rms: 0.1 })),
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const artifact = buildArtifact(fullShape);
  check('full-shape points parsed', artifact.series.centroid_hz && artifact.series.centroid_hz.length === values.length, JSON.stringify(Object.keys(artifact.series)));
  check('full-shape duration parsed', artifact.durationSec === values.length * 5, String(artifact.durationSec));
  check('full-shape no warnings', artifact.warnings.length === 0, JSON.stringify(artifact.warnings));
  const result = compareArtifacts(artifact, artifact);
  check('full-shape compare not not-applicable', result.mde['spectral.centroid_hz'].state !== 'not-applicable');
}

// 12. state 必须约束 segments：低于噪声底时不得输出段
{
  const jitter = Array.from({ length: 24 }, (_, i) => 350 + (i % 2 ? 0.2 : -0.2));
  const a = buildArtifact(makeAnalysis({ file: 'a', values: jitter }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('below-noise classified no-difference', metric.absolute.state === 'no-difference', metric.absolute.state);
  check('no-difference emits no segments', metric.absolute.segments.length === 0, JSON.stringify(metric.absolute.segments));
  check('no-difference emits no crossings', metric.absolute.crossings.length === 0, JSON.stringify(metric.absolute.crossings));
}

// 13. 验收口径：换手次数只数绝对量中 decidable 的交叉
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  const decidable = metric.absolute.crossings.filter((item) => item.decidable).length;
  check('handovers count from absolute decidable crossings', result.handovers['spectral.centroid_hz'].count === decidable, JSON.stringify(result.handovers['spectral.centroid_hz']));
  check('acceptance criteria recorded', result.acceptance.handoverCount.includes('absolute'), JSON.stringify(result.acceptance));
  check('percentile marked informational', metric.percentile.authoritative === false);
}

// 14. 计划中的构念：带失效场景，但不进构念根
{
  check(
    'existing constructs document known failures',
    CONSTRUCTS.every((item) => Array.isArray(item.knownFailure) && item.knownFailure.length > 0),
  );
  check('planned constructs listed', PLANNED_CONSTRUCTS.length === 2, JSON.stringify(PLANNED_CONSTRUCTS.map((item) => item.id)));
  check(
    'planned constructs document failure modes',
    PLANNED_CONSTRUCTS.every((item) => Array.isArray(item.knownFailure) && item.knownFailure.length > 0),
  );
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  check(
    'planned constructs not in construct hashes',
    PLANNED_CONSTRUCTS.every((item) => !Object.prototype.hasOwnProperty.call(a.version.constructs, item.id)),
  );
}

// 15. 全量分析与 compact 同一份音频：响度序列必须一致，缺数据要留 warnings
{
  const step = 5;
  const windowSec = 10;
  const frames = [];
  for (let t = 0; t < 120; t += 0.5) frames.push({ time: t, rms: 0.1 + 0.05 * Math.sin(t) });
  const fullShape = {
    file: 'full',
    duration: 120,
    sampleRate: 44100,
    spectralCurve: { windowSec: step, points: ramp.map((value, index) => ({ t: index * step, centroid: value, high: 0.1 })) },
    frames,
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const fromFrames = buildArtifact(fullShape);
  check('full-shape rms derived from frames', fromFrames.series.rms_db && fromFrames.series.rms_db.length === 120 / windowSec, JSON.stringify(Object.keys(fromFrames.series)));
  check('full-shape rms source recorded', fromFrames.sources.rms_db === 'frames', JSON.stringify(fromFrames.sources));
  const firstWindow = frames.filter((f) => f.time >= 0 && f.time < windowSec);
  const expected = Math.round(20 * Math.log10(firstWindow.reduce((s, f) => s + f.rms, 0) / firstWindow.length) * 10) / 10;
  check('frames-derived rms matches window mean amplitude', Math.abs(fromFrames.series.rms_db[0][1] - expected) < 1e-6, `${fromFrames.series.rms_db[0][1]} vs ${expected}`);

  const compactShape = {
    file: 'compact',
    durationSec: 120,
    sampleRate: 44100,
    spectralCurve: { windowSec: step, points: ramp.map((value, index) => [index * step, value, 0.1]) },
    windows: Array.from({ length: 120 / windowSec }, (_, i) => {
      const start = i * windowSec;
      const list = frames.filter((f) => f.time >= start && f.time < start + windowSec);
      return { t: start, end: start + windowSec, db: Math.round(20 * Math.log10(list.reduce((s, f) => s + f.rms, 0) / list.length) * 10) / 10 };
    }),
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const fromWindows = buildArtifact(compactShape);
  check(
    'full and compact entries agree on rms',
    JSON.stringify(fromFrames.series.rms_db) === JSON.stringify(fromWindows.series.rms_db),
    JSON.stringify({ full: fromFrames.series.rms_db.slice(0, 3), compact: fromWindows.series.rms_db.slice(0, 3) }),
  );

  const missing = buildArtifact({ file: 'bare', duration: 120, spectralCurve: { windowSec: step, points: ramp.map((v, i) => [i * step, v, 0.1]) } });
  check('missing windows/frames warns instead of silence', missing.warnings.some((item) => item.includes('loudness.rms_db')), JSON.stringify(missing.warnings));
  check('missing loudness series is absent', !missing.series.rms_db);
  const missingCompare = compareArtifacts(missing, missing);
  check(
    'missing series reports not-applicable with null representations',
    missingCompare.metrics['loudness.rms_db'].state === 'not-applicable' &&
      missingCompare.metrics['loudness.rms_db'].absolute === null &&
      missingCompare.metrics['loudness.rms_db'].percentile === null,
    JSON.stringify(missingCompare.metrics['loudness.rms_db']),
  );
  check('missing series surfaces artifact warnings', missingCompare.warnings.some((item) => item.includes('loudness.rms_db')), JSON.stringify(missingCompare.warnings));
}

console.log(failed === 0 ? '\nall compare selftests passed' : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
