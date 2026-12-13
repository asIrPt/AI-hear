/**
 * 关系层（compare）核心：只做跨曲/跨段的差与交接，不产出情感或标签。
 *
 * 设计约束（见 README「关系层」）：
 *   - 输入是测量产物（artifact），不是原始文件；产物内容寻址、不可变。
 *   - 只允许物理量与可复算的比值；0–100 的主观评分不进入这里。
 *   - 浮点量只做粗筛（形状），结构量精确，判定量给 ±Δ 且 Δ 由带宽/斜率推出。
 *   - 归因词表封闭，默认「未归因」；空结果必须带 MDE。
 */
import { createHash } from 'node:crypto';

export const VERSION = '0.5.0';

/** 容差表（独立版本轴；改这里必须升 rev，历史 pass 随之失效） */
export const TOLERANCE = Object.freeze({
  rev: 1,
  /** 增益差达到多少 dB 才归因为电平/EQ 偏移（取整合电平的估计噪声底） */
  gainDb: 1,
  /** 动态范围差达到多少 dB 才归因为动态处理 */
  dynamicRangeDb: 1.5,
  /** 判定量的时间不确定度下限与上限（单位：窗） */
  minSlopeWindows: 1,
  maxSlopeWindows: 3,
});

/** 构念清单：只有物理单位或可复算比值；清单哈希即 construct_ver */
export const CONSTRUCTS = Object.freeze([
  {
    id: 'spectral.centroid_hz',
    unit: 'Hz',
    series: 'centroid_hz',
    formula: 'spectralCurve.points[i][1]',
  },
  {
    id: 'spectral.high_ratio',
    unit: 'ratio 0-1',
    series: 'high_ratio',
    formula: 'spectralCurve.points[i][2]',
  },
  {
    id: 'loudness.rms_db',
    unit: 'dBFS',
    series: 'rms_db',
    formula: 'mean(windows[i].db)',
  },
]);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export const CONSTRUCT_VER = sha256(canonical(CONSTRUCTS)).slice(0, 12);

function round(value, digits = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 稳健标准差：1.4826 × MAD，用于从数据本身推噪声底 */
function robustSigma(values) {
  if (values.length < 2) return 0;
  const center = median(values);
  return 1.4826 * median(values.map((value) => Math.abs(value - center)));
}

/**
 * 差值序列的噪声底：先一阶差分去掉趋势，再估稳健标准差（除以 √2 还原单点噪声）。
 * 直接对整条 Δ 求 σ 会把“趋势”当成“噪声”，阈值大到永远不触发。
 */
function noiseFloor(values) {
  if (values.length < 3) return 0;
  const diffs = [];
  for (let i = 1; i < values.length; i += 1) diffs.push(values[i] - values[i - 1]);
  return robustSigma(diffs) / Math.SQRT2;
}

/**
 * 从分析结果（compact）抽出测量产物。
 * 刻意只挑测量层字段：不含 emotion / instruments / lyrics / vocal，避免构念问题回流。
 */
export function buildArtifact(analysis) {
  const curve = analysis.spectralCurve || null;
  const windows = Array.isArray(analysis.windows) ? analysis.windows : [];
  const step = curve && curve.windowSec ? curve.windowSec : 5;

  const series = {};
  if (curve && Array.isArray(curve.points)) {
    series.centroid_hz = curve.points.map((point) => [point[0], point[1]]);
    series.high_ratio = curve.points.map((point) => [point[0], point[2]]);
  }
  if (windows.length) {
    series.rms_db = windows.map((item) => [(item.t + item.end) / 2, item.db]);
  }

  const artifact = {
    version: { construct: CONSTRUCT_VER, impl: VERSION, tolerance: TOLERANCE.rev },
    file: analysis.file,
    durationSec: analysis.durationSec,
    sampleRate: analysis.sampleRate || null,
    stepSec: step,
    series,
    scalars: {
      rmsDb: analysis.loudness ? analysis.loudness.rmsDb : null,
      dynamicRangeDb: analysis.loudness ? analysis.loudness.dynamicRangeDb : null,
    },
  };
  artifact.hash = sha256(canonical({ ...artifact, hash: undefined }));
  return artifact;
}

function gridFor(a, b) {
  const step = Math.max(a.stepSec || 5, b.stepSec || 5);
  const duration = Math.min(a.durationSec || 0, b.durationSec || 0);
  const times = [];
  for (let t = 0; t + step <= duration + 1e-6; t += step) times.push(Number(t.toFixed(3)));
  return { times, step };
}

function sampleSeries(points, times) {
  if (!Array.isArray(points) || !points.length) return null;
  const output = [];
  let index = 0;
  for (const t of times) {
    while (index + 1 < points.length && points[index + 1][0] <= t) index += 1;
    const [t0, v0] = points[index];
    const next = points[index + 1];
    if (!next || t <= t0) {
      output.push(v0);
      continue;
    }
    const [t1, v1] = next;
    const ratio = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    output.push(v0 + (v1 - v0) * ratio);
  }
  return output;
}

/** 轨内百分位（0–1）：只回答“形状是否不同”，与绝对电平无关 */
function percentileSeries(values) {
  const sorted = [...values].sort((x, y) => x - y);
  return values.map((value) => {
    let low = 0;
    let high = sorted.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sorted[mid] < value) low = mid + 1;
      else high = mid;
    }
    return sorted.length > 1 ? low / (sorted.length - 1) : 0.5;
  });
}

/**
 * 在一组差值上找“谁占优”的持续段。
 * 进入阈值 = 2σ（噪声底），退出阈值取一半做滞回；最短持续 1 个窗。
 */
function segmentsFromDelta(times, delta, step, scale = 1) {
  const threshold = Math.max(2 * noiseFloor(delta), 0) / scale;
  const enter = threshold;
  const exit = threshold / 2;
  const segments = [];
  let current = null;
  for (let i = 0; i < delta.length; i += 1) {
    const value = delta[i] / scale;
    const leader = value > enter ? 'a' : value < -enter ? 'b' : current && Math.abs(value) > exit ? current.leader : null;
    if (!leader) {
      if (current) {
        segments.push(current);
        current = null;
      }
      continue;
    }
    if (!current || current.leader !== leader) {
      if (current) segments.push(current);
      current = { start: times[i], end: times[i] + step, leader };
    } else {
      current.end = times[i] + step;
    }
  }
  if (current) segments.push(current);
  return { segments, threshold };
}

/** 交叉点：符号翻转处插值出时间，Δt = 带宽 / 交叉处斜率，夹在 1–3 个窗 */
function crossingsFromDelta(times, delta, step, threshold, scale = 1) {
  const crossings = [];
  for (let i = 1; i < delta.length; i += 1) {
    const previous = delta[i - 1] / scale;
    const current = delta[i] / scale;
    if (previous === 0 || current === 0 || Math.sign(previous) === Math.sign(current)) continue;
    const ratio = previous / (previous - current);
    const time = times[i - 1] + ratio * step;
    const slope = Math.abs(current - previous) / step;
    const windows = slope > 0 ? Math.min(TOLERANCE.maxSlopeWindows, Math.max(TOLERANCE.minSlopeWindows, threshold / slope / step)) : TOLERANCE.maxSlopeWindows;
    crossings.push({ time: round(time, 2), from: previous > 0 ? 'a' : 'b', to: current > 0 ? 'a' : 'b', uncertainSec: round(windows * step, 2) });
  }
  return crossings;
}

function attributionFor(metric, a, b) {
  if (a.sampleRate && b.sampleRate && a.sampleRate !== b.sampleRate) return '编码或采样差异';
  const gain = Math.abs((a.scalars.rmsDb ?? 0) - (b.scalars.rmsDb ?? 0));
  const range = Math.abs((a.scalars.dynamicRangeDb ?? 0) - (b.scalars.dynamicRangeDb ?? 0));
  if (gain >= TOLERANCE.gainDb) return '电平或 EQ 偏移';
  if (range >= TOLERANCE.dynamicRangeDb) return '动态处理';
  return '未归因';
}

/**
 * 比较两份测量产物。
 * 每个构念给出：绝对量、轨内百分位两条表示，各自的主导段与交叉点；
 * 两种表示结论不一致的区间单独列出，并给出封闭词表内的归因（默认未归因）。
 */
export function compareArtifacts(a, b) {
  const versions = { construct: CONSTRUCT_VER, impl: VERSION, tolerance: TOLERANCE.rev };
  const sameInput = a.hash === b.hash;
  const { times, step } = gridFor(a, b);
  const coverage = times.length ? [0, times[times.length - 1] + step] : [0, 0];
  const metrics = {};
  const disagreements = [];

  for (const construct of CONSTRUCTS) {
    const pointsA = a.series[construct.series];
    const pointsB = b.series[construct.series];
    if (!pointsA || !pointsB) continue;
    const valuesA = sampleSeries(pointsA, times);
    const valuesB = sampleSeries(pointsB, times);
    if (!valuesA || !valuesB) continue;

    const deltaAbs = valuesA.map((value, i) => value - valuesB[i]);
    const pctA = percentileSeries(valuesA);
    const pctB = percentileSeries(valuesB);
    const deltaPct = pctA.map((value, i) => (value - pctB[i]) * 100);

    const abs = segmentsFromDelta(times, deltaAbs, step);
    const pct = segmentsFromDelta(times, deltaPct, step);
    const absCross = crossingsFromDelta(times, deltaAbs, step, abs.threshold);
    const pctCross = crossingsFromDelta(times, deltaPct, step, pct.threshold);

    metrics[construct.id] = {
      unit: construct.unit,
      absolute: {
        medianDelta: round(median(deltaAbs), 2),
        mde: round(abs.threshold, 3),
        segments: sameInput ? [] : abs.segments,
        crossings: sameInput ? [] : absCross,
      },
      percentile: {
        unit: 'percentile points',
        medianDelta: round(median(deltaPct), 2),
        mde: round(pct.threshold, 3),
        segments: sameInput ? [] : pct.segments,
        crossings: sameInput ? [] : pctCross,
      },
    };

    if (!sameInput) {
      for (const segment of abs.segments) {
        const overlapping = pct.segments.find((item) => item.start < segment.end && item.end > segment.start);
        if (overlapping && overlapping.leader !== segment.leader) {
          disagreements.push({
            metric: construct.id,
            interval: [segment.start, segment.end],
            absoluteLeader: segment.leader,
            percentileLeader: overlapping.leader,
            reason: attributionFor(construct.id, a, b),
          });
        }
      }
    }
  }

  const edgeCount = Object.values(metrics).reduce(
    (sum, item) => sum + item.absolute.segments.length + item.percentile.segments.length,
    0,
  );

  return {
    versions,
    inputs: {
      a: { file: a.file, hash: a.hash, durationSec: a.durationSec },
      b: { file: b.file, hash: b.hash, durationSec: b.durationSec },
    },
    coverage,
    stepSec: step,
    sameInput,
    empty: edgeCount === 0,
    mde: Object.fromEntries(
      Object.entries(metrics).map(([id, item]) => [
        id,
        { absolute: item.absolute.mde, percentile: item.percentile.mde },
      ]),
    ),
    metrics,
    disagreements,
  };
}
