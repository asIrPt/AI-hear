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
  const perMetric = Object.values(result.metrics);
  check(
    'self-compare 0 edges per metric',
    perMetric.every((item) => !item.absolute || (item.absolute.segments.length === 0 && item.percentile.segments.length === 0)),
  );
  check(
    'self-compare 0 crossings per metric',
    perMetric.every((item) => !item.absolute || (item.absolute.crossings.length === 0 && item.percentile.crossings.length === 0)),
  );
  check(
    'self-compare 0 handovers per metric',
    Object.values(result.handovers).every(
      (item) => item.count === 0 && item.undecidable === 0 && item.lowConfidence === 0 && item.censoredTail === 0,
    ),
    JSON.stringify(result.handovers),
  );
  check('self-compare flagged', result.sameInput === true);
  check('output has a finding id', typeof result.findingId === 'string' && result.findingId.startsWith('find_'), result.findingId);
  check(
    'output has a comparison id',
    typeof result.comparisonId === 'string' && result.comparisonId.startsWith('cmp_') && result.comparisonId !== result.findingId,
    result.comparisonId,
  );
  check('output has parent hashes', result.parents.a.contentHash === a.contentHash && result.parents.b.contentHash === a.contentHash);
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
    check('crossing uncertainty bounded by min segment', crossing.uncertainSec <= 10 + 1e-6, `dt=${crossing.uncertainSec}`);
    check('crossing decidable', crossing.decidable === true);
    check('crossing confidence high', crossing.confidence === 'high', JSON.stringify(crossing));
  }
  check(
    'crossings follow the same state machine as segments',
    crossingChain(metric.absolute.segments, metric.absolute.crossings),
    JSON.stringify({ segments: metric.absolute.segments, crossings: metric.absolute.crossings }),
  );
}

// 4. 整体差异明显、但交接处近乎行平：交叉必须标 decidable=false
{
  // 两侧各 ±150 带 ±15 抖动（窗级 σ≈31 → mde 63），但过零点附近去掉抖动，
  // 只剩斜坡本身的 3.6/s；不确定度 17.8 s 远超最短持续 10 s
  const amp = 150;
  const rampFrom = 3;
  const rampSteps = 18;
  const jitter = (i) => (i % 2 ? 15 : -15);
  const delta = Array.from({ length: 24 }, (_, i) => {
    let base;
    if (i < rampFrom) base = amp;
    else if (i < rampFrom + rampSteps) base = amp - ((i - rampFrom) / (rampSteps - 1)) * 2 * amp;
    else base = -amp;
    return Math.abs(base) >= 40 ? base + jitter(i) : base;
  });
  const baseValue = 350;
  const a = buildArtifact(makeAnalysis({ file: 'a', values: delta.map((d) => baseValue + d) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: delta.map(() => baseValue) }));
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
    metric.absolute.crossings.every((item) => item.decidable || item.uncertainSec > 10),
    JSON.stringify(metric.absolute.crossings),
  );
  check('undecidable crossing not counted as handover', result.handovers['spectral.centroid_hz'].count === 0, JSON.stringify(result.handovers['spectral.centroid_hz']));
  check(
    'undecidable crossing counted separately',
    result.handovers['spectral.centroid_hz'].undecidable === metric.absolute.crossings.filter((item) => !item.decidable).length,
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
    // 真实 /analyze?detail=full 的形状：没有 frames，但有 windows 逐窗时间线
    windows: Array.from({ length: 12 }, (_, index) => ({ t: index * 10, end: index * 10 + 10, db: -20 })),
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const artifact = buildArtifact(fullShape);
  check('full-shape points parsed', artifact.series.centroid_hz && artifact.series.centroid_hz.length === values.length, JSON.stringify(Object.keys(artifact.series)));
  check('full-shape duration parsed', artifact.durationSec === values.length * 5, String(artifact.durationSec));
  check('full-shape no warnings', artifact.warnings.length === 0, JSON.stringify(artifact.warnings));
  check('full-shape rms comes from windows', artifact.sources.rms_db === 'windows', JSON.stringify(artifact.sources));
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

// 13. 验收口径：换手次数只数绝对量中可判且高置信的交叉
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  const counted = metric.absolute.crossings.filter((item) => item.decidable && item.confidence === 'high').length;
  check('handovers count from absolute decidable crossings', result.handovers['spectral.centroid_hz'].count === counted, JSON.stringify(result.handovers['spectral.centroid_hz']));
  check('acceptance criteria recorded', result.acceptance.handoverCount.includes('absolute'), JSON.stringify(result.acceptance));
  check('percentile marked informational', metric.percentile.authoritative === false);
  check('low confidence counted separately', typeof result.handovers['spectral.centroid_hz'].lowConfidence === 'number');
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

// 15. 响度序列来源唯一：直接用 analyzeBuffer 给的 windows，不再从 frames 另算一套
{
  const step = 5;
  const windowSec = 10;
  const windows = Array.from({ length: 12 }, (_, i) => ({ t: i * windowSec, end: i * windowSec + windowSec, db: -20 + i * 0.1 }));
  const fullShape = {
    file: 'full',
    // full 给的是原始时长（未取整），compact 给的是 1 位小数，且 compact 不带 sampleRate
    duration: 121.08108843537416,
    sampleRate: 44100,
    spectralCurve: { windowSec: step, points: ramp.map((value, index) => ({ t: index * step, centroid: value, high: 0.1 })) },
    windows,
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const fromFull = buildArtifact(fullShape);
  check('full-shape rms comes from windows', fromFull.sources.rms_db === 'windows', JSON.stringify(fromFull.sources));
  check('rms points sit at window centres', fromFull.series.rms_db[0][0] === 5 && fromFull.series.rms_db[1][0] === 15, JSON.stringify(fromFull.series.rms_db.slice(0, 2)));
  check('rms values pass through unchanged', fromFull.series.rms_db[0][1] === -20, JSON.stringify(fromFull.series.rms_db[0]));

  const compactShape = {
    file: 'compact',
    durationSec: 121.1,
    spectralCurve: { windowSec: step, points: ramp.map((value, index) => [index * step, value, 0.1]) },
    windows,
    loudness: { rmsDb: -20, dynamicRangeDb: 8 },
  };
  const fromCompact = buildArtifact(compactShape);
  check(
    'full and compact entries agree on rms',
    JSON.stringify(fromFull.series.rms_db) === JSON.stringify(fromCompact.series.rms_db),
    JSON.stringify({ full: fromFull.series.rms_db.slice(0, 3), compact: fromCompact.series.rms_db.slice(0, 3) }),
  );
  check(
    'full and compact entries share a contentHash',
    fromFull.contentHash === fromCompact.contentHash,
    `${fromFull.contentHash.slice(0, 12)} vs ${fromCompact.contentHash.slice(0, 12)}`,
  );
  check('artifact keeps the precise duration', fromFull.durationSec === 121.08108843537416, String(fromFull.durationSec));
  const retimed = buildArtifact({ ...fullShape, duration: 121.9, sampleRate: 48000 });
  check(
    'contentHash ignores sampleRate and sub-step duration drift',
    retimed.contentHash === fromFull.contentHash,
    `${retimed.contentHash.slice(0, 12)} vs ${fromFull.contentHash.slice(0, 12)}`,
  );

  const missing = buildArtifact({ file: 'bare', duration: 120, spectralCurve: { windowSec: step, points: ramp.map((v, i) => [i * step, v, 0.1]) } });
  check('missing windows warns instead of recomputing', missing.warnings.some((item) => item.includes('loudness.rms_db')), JSON.stringify(missing.warnings));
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

// 16. 段级 MDE：段均值把噪声压了 √n，段自己的 mde 远小于窗级 mde
{
  const jitter = (i) => (i % 2 ? 5 : -5);
  const both = Array.from({ length: 24 }, (_, i) => (i < 12 ? 150 : -150) + jitter(i));
  const a = buildArtifact(makeAnalysis({ file: 'a', values: both.map((d) => 350 + d) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: both.map(() => 350) }));
  const metric = compareArtifacts(a, b).metrics['spectral.centroid_hz'];
  check('long segment carries many windows', metric.absolute.segments.every((item) => item.windows >= 10), JSON.stringify(metric.absolute.segments));
  check(
    'segment mde is smaller than window mde',
    metric.absolute.segments.every((item) => item.mde < metric.absolute.mde * 0.6),
    JSON.stringify({ segments: metric.absolute.segments.map((item) => item.mde), window: metric.absolute.mde }),
  );
  check('long segments are high confidence', metric.absolute.segments.every((item) => item.confidence === 'high'), JSON.stringify(metric.absolute.segments));
}

// 17. 亚阈值但稳定的偏移：不该硬判“无差异”，也不该编出段
{
  const jitter = (i) => (i % 2 ? 15 : -15);
  const weak = Array.from({ length: 24 }, (_, i) => 45 + jitter(i));
  const a = buildArtifact(makeAnalysis({ file: 'a', values: weak.map((d) => 350 + d) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: weak.map(() => 350) }));
  const metric = compareArtifacts(a, b).metrics['spectral.centroid_hz'];
  check('sub-threshold offset stays undetermined', metric.absolute.state === 'undetermined', metric.absolute.state);
  check('sub-threshold offset emits no segments', metric.absolute.segments.length === 0, JSON.stringify(metric.absolute.segments));
  check('sub-threshold offset keeps its lean', metric.absolute.lean === 'a', JSON.stringify(metric.absolute.lean));
}

// 18. 单窗尖峰不能成段（n=1 正是阈值自身的假阳性率）
{
  const spike = Array.from({ length: 24 }, (_, i) => (i % 2 ? 2 : -2));
  spike[10] = 60;
  const a = buildArtifact(makeAnalysis({ file: 'a', values: spike.map((d) => 350 + d) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: spike.map(() => 350) }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('single-window spike is not a segment', metric.absolute.segments.length === 0, JSON.stringify(metric.absolute.segments));
  check('single-window spike not classified as difference', metric.absolute.state !== 'difference', metric.absolute.state);
  check('no handovers from a spike', result.handovers['spectral.centroid_hz'].count === 0, JSON.stringify(result.handovers['spectral.centroid_hz']));
}

// 19. 段级分歧：绝对量说 b 领先，百分位说 a 领先，同一段时间内方向相反
{
  // a 整体比 b 暗，但 a 在轨内是渐强的、b 是平的：两条表示给出相反的领先者
  const a = buildArtifact(makeAnalysis({ file: 'a', values: Array.from({ length: 24 }, (_, i) => 100 + i * 10) }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: Array.from({ length: 24 }, () => 350) }));
  const result = compareArtifacts(a, b);
  check('segment disagreement exists', result.disagreements.length > 0, JSON.stringify({ abs: result.metrics['spectral.centroid_hz'].absolute.segments, pct: result.metrics['spectral.centroid_hz'].percentile.segments }));
  check(
    'disagreement reports opposite leaders',
    result.disagreements.every((item) => item.absoluteLeader !== item.percentileLeader),
    JSON.stringify(result.disagreements),
  );
  check(
    'disagreement interval covers at least the min segment duration',
    result.disagreements.every((item) => item.interval[1] - item.interval[0] >= 10 - 1e-6),
    JSON.stringify(result.disagreements.map((item) => item.interval)),
  );
}

// 20. 版本轴：impl 只记关系层版本，实测版本由 analyzedBy 单独记
{
  const base = makeAnalysis({ file: 'a', values: ramp });
  const without = buildArtifact(base);
  check('analyzedBy is null when the caller does not stamp it', without.version.analyzedBy === null, JSON.stringify(without.version));
  const stamped = buildArtifact({ ...base, analyzedBy: '0.5.2' });
  check('analyzedBy keeps the measuring version', stamped.version.analyzedBy === '0.5.2', JSON.stringify(stamped.version));
  check('impl stays the compare-core version', stamped.version.impl !== stamped.version.analyzedBy, JSON.stringify(stamped.version));
  const result = compareArtifacts(stamped, stamped);
  check(
    'parents carry analyzedBy',
    result.parents.a.artifact.analyzedBy === '0.5.2' && result.parents.b.artifact.analyzedBy === '0.5.2',
    JSON.stringify(result.parents.a.artifact),
  );
}

// 21. 边界截断只做标注：贴住观测末端的段不因此改判显著性或置信度
{
  const flat = Array.from({ length: 24 }, () => 350);
  const tail = flat.map((value, i) => (i >= 21 ? value + 300 : value));
  const result = compareArtifacts(
    buildArtifact(makeAnalysis({ file: 'a', values: tail })),
    buildArtifact(makeAnalysis({ file: 'b', values: flat })),
  );
  const segment = result.metrics['spectral.centroid_hz'].absolute.segments[0];
  check('right-censored segment is marked', segment && segment.censored === 'end', JSON.stringify(segment));
  check('censoring does not decide confidence', segment && typeof segment.confidence === 'string', JSON.stringify(segment));

  const middle = flat.map((value, i) => (i >= 5 && i < 11 ? value + 300 : value));
  const inner = compareArtifacts(
    buildArtifact(makeAnalysis({ file: 'a', values: middle })),
    buildArtifact(makeAnalysis({ file: 'b', values: flat })),
  ).metrics['spectral.centroid_hz'].absolute.segments[0];
  check('segment away from the edges is not censored', inner && inner.censored === null, JSON.stringify(inner));
}

// 22. contentHash 只认测量内容：改名、换版本不改 id，测量一变就换 id
{
  const base = makeAnalysis({ file: 'a', values: ramp });
  const same = buildArtifact(base);
  const renamed = buildArtifact({ ...base, file: 'b' });
  const stamped = buildArtifact({ ...base, analyzedBy: '9.9.9' });
  check('contentHash ignores the file name', same.contentHash === renamed.contentHash, `${same.contentHash} vs ${renamed.contentHash}`);
  check('contentHash ignores provenance', same.contentHash === stamped.contentHash, `${same.contentHash} vs ${stamped.contentHash}`);
  check('contentHash is not the old whole-artifact hash', !Object.prototype.hasOwnProperty.call(same, 'hash'));
  const changed = buildArtifact(makeAnalysis({ file: 'a', values: ramp.map((value) => value + 1) }));
  check('contentHash changes with the measurement', same.contentHash !== changed.contentHash);
  const compareIds = [compareArtifacts(same, stamped), compareArtifacts(renamed, stamped)];
  check(
    'comparison id ignores provenance',
    compareIds[0].comparisonId === compareIds[1].comparisonId,
    `${compareIds[0].comparisonId} vs ${compareIds[1].comparisonId}`,
  );
  check('finding id ignores provenance', compareIds[0].findingId === compareIds[1].findingId);
}

// 23. 两个 id 分工：结论相同但两侧不同时，findingId 不变、comparisonId 变
{
  const a = buildArtifact(makeAnalysis({ file: 'a', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b', values: flat }));
  // b 侧整体平移一个远小于显示精度的量：结论（分段/交接/中位差）逐字节不变，contentHash 变
  const nudged = buildArtifact(makeAnalysis({ file: 'b', values: flat.map((value) => value + 0.0001) }));
  const first = compareArtifacts(a, b);
  const second = compareArtifacts(a, nudged);
  check('contentHash differs for the nudged input', b.contentHash !== nudged.contentHash);
  check('same conclusion keeps the finding id', first.findingId === second.findingId, `${first.findingId} vs ${second.findingId}`);
  check(
    'different inputs get different comparison ids',
    first.comparisonId !== second.comparisonId,
    `${first.comparisonId} vs ${second.comparisonId}`,
  );
}

// 24. 交接分类：被截断的尾段与真正的弱段分开计数，四个数互斥且加起来等于 times
{
  const jitter = (i) => (i % 2 ? 20 : -20);
  const values = Array.from({ length: 24 }, (_, i) => 350 + (i < 21 ? -150 + jitter(i) : [70, 90, 110][i - 21]));
  const flatValues = Array.from({ length: 24 }, () => 350);
  const result = compareArtifacts(
    buildArtifact(makeAnalysis({ file: 'a', values })),
    buildArtifact(makeAnalysis({ file: 'b', values: flatValues })),
  );
  const absolute = result.metrics['spectral.centroid_hz'].absolute;
  const hand = result.handovers['spectral.centroid_hz'];
  const crossing = absolute.crossings[0];
  check('tail segment is marked censored', absolute.segments.at(-1).censored === 'end', JSON.stringify(absolute.segments.at(-1)));
  check('tail handover is decidable', crossing && crossing.decidable === true, JSON.stringify(absolute.crossings));
  check('tail handover names the censored side', crossing && crossing.censoredTail === 'to', JSON.stringify(crossing));
  check('censored tail is counted separately', hand.censoredTail === 1 && hand.count === 0 && hand.lowConfidence === 0, JSON.stringify(hand));
  check(
    'handover categories partition the crossings',
    hand.times.length === hand.count + hand.censoredTail + hand.lowConfidence + hand.undecidable,
    JSON.stringify(hand),
  );
}

// 25. 单位与出处：百分位表示的单位是百分点，父指针带文件名
{
  const a = buildArtifact(makeAnalysis({ file: 'a.mp3', values: ramp }));
  const b = buildArtifact(makeAnalysis({ file: 'b.mp3', values: flat }));
  const result = compareArtifacts(a, b);
  const metric = result.metrics['spectral.centroid_hz'];
  check('construct keeps its own unit', metric.unit === 'Hz', metric.unit);
  check('percentile representation uses percentage points', metric.percentile.unit === 'percentage points', JSON.stringify(metric.percentile.unit));
  check('parents record the file names', result.parents.a.file === 'a.mp3' && result.parents.b.file === 'b.mp3', JSON.stringify([result.parents.a.file, result.parents.b.file]));
}

console.log(failed === 0 ? '\nall compare selftests passed' : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
