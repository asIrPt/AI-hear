/**
 * 关系层（compare）核心：只做跨曲/跨段的差与交接，不产出情感或标签。
 *
 * 设计约束（见 README「关系层」）：
 *   - 输入是测量产物（artifact），不是原始文件；产物内容寻址、不可变。
 *   - 只允许物理量与可复算比值；0–100 的主观评分不进入这里。
 *   - 交接（crossing）只由滞回后的状态机产生，不再看相邻两点的瞬时符号。
 *   - 交叉时刻的不确定度上限与最短持续时长挂钩；超限的交叉标 decidable=false。
 *   - 归因按区间统计与区间 MDE 判定，默认「未归因」；词表封闭。
 *   - 空结果必须带该跨度下的 MDE 与三态（无差异 / 检验不足 / 有差异）。
 *   - 版本三轴：每个构念的哈希 + Merkle 根、实现版本、容差哈希；输出自带 id 与父指针。
 */
import { createHash } from 'node:crypto';

export const VERSION = '0.5.2';

/** 容差表：所有数字都必须有出处；改这里必须升 rev，容差哈希随结果输出。 */
export const TOLERANCE = Object.freeze({
  rev: 2,
  /** 判定「有差异」所需的效应/噪声底倍数（结论强度阈值） */
  mdeFactor: 2,
  /** 区间级电平差归因的兜底阈值（dB），仅在缺少响度序列时使用 */
  gainDbFallback: 1,
  /** 区间级动态范围差归因的兜底阈值（dB） */
  dynamicRangeDbFallback: 1.5,
  /** 最短持续：1 个窗；同时作为交叉时间不确定度的上限 */
  minSegmentWindows: 1,
});

/** 构念清单：只有物理单位或可复算比值；哈希只覆盖语义字段，文档字段不参与。 */
export const CONSTRUCTS = Object.freeze([
  {
    id: 'spectral.centroid_hz',
    unit: 'Hz',
    series: 'centroid_hz',
    formula: 'spectralCurve.points[i].centroid（compact 投影为 [t, centroid, high] 的下标 1）',
    knownFailure: [
      '混音里同时有镲片/齿音时，质心主要反映高频激励，不等于“音色变亮”',
      '强压缩会把峰值质心拉平，区间比较会低估差异',
    ],
  },
  {
    id: 'spectral.high_ratio',
    unit: 'ratio 0-1',
    series: 'high_ratio',
    formula: 'spectralCurve.points[i].high（compact 投影下标 2）',
    knownFailure: [
      '有损编码（尤其 128 kbps 以下）会系统性抬高/削掉高频占比，读成“更亮”',
      '低采样率重采样会在高频端留下镜像能量',
    ],
  },
  {
    id: 'loudness.rms_db',
    unit: 'dBFS',
    series: 'rms_db',
    formula: 'mean(windows[i].db)',
    knownFailure: [
      '母带限幅会把区间响度差压到噪声底以下，此时应判检验不足而不是“一样响”',
      '不同容器/解码链的增益元数据（ReplayGain）会造成整轨偏移',
    ],
  },
]);

/**
 * 计划中但尚未实现的构念：不进构念根，只记录定义与失效场景，
 * 避免实现前先被下游当成已存在。
 */
export const PLANNED_CONSTRUCTS = Object.freeze([
  {
    id: 'timbre.attack_rise_ms',
    unit: 'ms',
    status: 'planned',
    knownFailure: [
      '全混音上测的是鼓的瞬态而不是演奏法；必须走 HPSS 谐波分量或按轨测量',
      '失效方向固定：任何有打击乐的混音都会显得“起音更硬”',
    ],
  },
  {
    id: 'space.reverb_decay_slope',
    unit: 'dB/s',
    status: 'planned',
    knownFailure: [
      '有损编码会先砍混响尾巴；128 kbps 以下主要测到编码器，不是房间',
      '需要把码率/容器作为已知协变量，或限定无损输入',
    ],
  },
]);

const CONSTRUCT_HASH_FIELDS = ['id', 'unit', 'series', 'formula'];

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

const TOLERANCE_HASH = sha256(canonical(TOLERANCE)).slice(0, 12);
function semanticOf(item) {
  return Object.fromEntries(CONSTRUCT_HASH_FIELDS.map((key) => [key, item[key]]));
}
const CONSTRUCT_HASHES = Object.fromEntries(
  CONSTRUCTS.map((item) => [item.id, sha256(canonical(semanticOf(item))).slice(0, 12)]),
);
export const CONSTRUCT_VER = sha256(
  canonical(CONSTRUCTS.map((item) => `${item.id}:${CONSTRUCT_HASHES[item.id]}`)),
).slice(0, 12);
export const TOLERANCE_VER = TOLERANCE_HASH;

function round(value, digits = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[position];
}

/** 稳健标准差：用四分位距（IQR/1.349）估计，避免 MAD 在多数差分相同时退化成 0 */
function robustSigma(values) {
  if (values.length < 4) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)];
  const q3 = sorted[Math.floor((sorted.length - 1) * 0.75)];
  return (q3 - q1) / 1.349;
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
 * 全量分析没有 compact 的 windows 投影，但保留了逐帧 rms。
 * 按与 windows[i].db 相同的定义重建：窗长取 analyze-core 的 COMPACT_WINDOW_SEC 默认值，
 * 窗内先平均幅度再取 20log10（不是逐帧能量平均），保证同一份音频走 full 或 compact
 * 入口得到同一条响度序列。
 */
const RMS_WINDOW_SEC = 10;

function rmsSeriesFromFrames(frames, duration) {
  const output = [];
  const step = RMS_WINDOW_SEC;
  if (!Array.isArray(frames) || !frames.length) return output;
  const last = frames[frames.length - 1];
  const total = duration > 0 ? duration : last && last.time ? last.time + step : 0;
  if (!(total > 0)) return output;
  let index = 0;
  for (let start = 0; start < total - 1e-6; start += step) {
    const end = Math.min(total, start + step);
    let sum = 0;
    let count = 0;
    while (index < frames.length && frames[index].time < end) {
      const frame = frames[index];
      if (frame.time >= start && Number.isFinite(frame.rms) && frame.rms > 1e-6) {
        sum += frame.rms;
        count += 1;
      }
      index += 1;
    }
    if (!count) continue;
    output.push([Number((start + (end - start) / 2).toFixed(3)), Math.round(20 * Math.log10(sum / count) * 10) / 10]);
  }
  return output;
}

/** 曲线点兼容两种形状：compact 投影是 [t, centroid, high]，full 结果是 {t, centroid, high} */
function normalizeCurve(points) {
  const centroid = [];
  const high = [];
  let skipped = 0;
  for (const point of Array.isArray(points) ? points : []) {
    const t = Array.isArray(point) ? point[0] : point && point.t;
    const c = Array.isArray(point) ? point[1] : point && point.centroid;
    const h = Array.isArray(point) ? point[2] : point && point.high;
    if (!Number.isFinite(t) || !Number.isFinite(c) || !Number.isFinite(h)) {
      skipped += 1;
      continue;
    }
    centroid.push([t, c]);
    high.push([t, h]);
  }
  return { centroid, high, skipped };
}

/**
 * 从分析结果抽出测量产物。
 * 兼容 compact 与 full 两种 spectralCurve 形状；抽不出可用序列时记录 warnings，
 * 不再静默产出空比较。
 */
export function buildArtifact(analysis) {
  const curve = analysis.spectralCurve || null;
  const windows = Array.isArray(analysis.windows) ? analysis.windows : [];
  const step = curve && curve.windowSec ? curve.windowSec : 5;
  const warnings = [];

  const series = {};
  const sources = {};
  if (curve && Array.isArray(curve.points) && curve.points.length) {
    const normalized = normalizeCurve(curve.points);
    if (normalized.centroid.length >= 2) {
      series.centroid_hz = normalized.centroid;
      series.high_ratio = normalized.high;
      sources.spectral = 'spectralCurve.points';
    } else {
      warnings.push(`spectralCurve.points 无法解析（${curve.points.length} 个点，跳过 ${normalized.skipped}）`);
    }
  }
  if (windows.length) {
    series.rms_db = windows.map((item) => [(item.t + item.end) / 2, item.db]);
    sources.rms_db = 'windows';
  } else {
    const derived = rmsSeriesFromFrames(analysis.frames, analysis.duration ?? analysis.durationSec ?? 0);
    if (derived.length >= 2) {
      series.rms_db = derived;
      sources.rms_db = 'frames';
    } else {
      warnings.push('缺少 windows/frames，loudness.rms_db 不可比较');
    }
  }

  const durationSec = analysis.durationSec ?? analysis.duration ?? null;
  const artifact = {
    version: {
      construct: CONSTRUCT_VER,
      constructs: CONSTRUCT_HASHES,
      tolerance: TOLERANCE_VER,
      impl: VERSION,
    },
    file: analysis.file,
    durationSec,
    sampleRate: analysis.sampleRate || null,
    stepSec: step,
    series,
    sources,
    scalars: {
      rmsDb: analysis.loudness ? analysis.loudness.rmsDb : null,
      dynamicRangeDb: analysis.loudness ? analysis.loudness.dynamicRangeDb : null,
    },
    warnings,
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
 * 滞回状态机：进入阈值 = 2σ（噪声底），退出阈值取一半；小于最短持续的段被丢弃。
 * state 不达标（no-difference / insufficient / not-applicable）时不出 segments，
 * 只回 lean（倾向哪一边），避免噪声在同一字段里冒充交接。
 */
function segmentsFromDelta(times, delta, step) {
  const mde = 2 * noiseFloor(delta);
  const enter = mde;
  const exit = mde / 2;
  const minDuration = TOLERANCE.minSegmentWindows * step;
  const effect = median(delta.map((value) => Math.abs(value)));
  const center = median(delta);
  const lean = center > 0 ? 'a' : center < 0 ? 'b' : null;

  let state;
  if (!delta.length) state = 'not-applicable';
  else if (effect === 0) state = 'no-difference';
  else if (mde === 0) state = 'difference';
  else if (effect < mde) state = 'no-difference';
  else if (effect < mde * TOLERANCE.mdeFactor) state = 'insufficient';
  else state = 'difference';

  if (state !== 'difference') return { segments: [], mde, effect, state, lean };

  const raw = [];
  let current = null;

  for (let i = 0; i < delta.length; i += 1) {
    const value = delta[i];
    const leader = value > enter ? 'a' : value < -enter ? 'b' : current && Math.abs(value) > exit ? current.leader : null;
    if (!leader) {
      if (current) {
        raw.push(current);
        current = null;
      }
      continue;
    }
    if (!current || current.leader !== leader) {
      if (current) raw.push(current);
      current = { start: times[i], end: times[i] + step, leader };
    } else {
      current.end = times[i] + step;
    }
  }
  if (current) raw.push(current);

  const segments = raw
    .filter((segment) => segment.end - segment.start >= minDuration - 1e-6)
    .map((segment) => ({ ...segment }));

  return { segments, mde, effect, state, lean };
}

/**
 * 交叉只由状态机产生：相邻两段 leader 不同才算一次换手，因此 from/to 必然交替。
 * 时间用 Δ 穿越 0 的插值；Δt = 带宽 / 斜率，超过最短持续时长则标 decidable=false。
 */
function crossingsFromSegments(times, delta, segments, step, mde) {
  const minDuration = TOLERANCE.minSegmentWindows * step;
  const crossings = [];
  for (let i = 1; i < segments.length; i += 1) {
    const previous = segments[i - 1];
    const next = segments[i];
    if (previous.leader === next.leader) continue;

    let time = (previous.end + next.start) / 2;
    let slope = 0;
    for (let k = 1; k < delta.length; k += 1) {
      const t = times[k];
      if (t < previous.end || t > next.start) continue;
      const before = delta[k - 1];
      const after = delta[k];
      if (before === 0 || after === 0 || Math.sign(before) === Math.sign(after)) continue;
      const ratio = before / (before - after);
      time = times[k - 1] + ratio * step;
      slope = Math.abs(after - before) / step;
    }

    const uncertainty = slope > 0 ? mde / slope : minDuration;
    const decidable = uncertainty <= minDuration + 1e-6;
    crossings.push({
      time: round(time, 2),
      from: previous.leader,
      to: next.leader,
      uncertainSec: round(uncertainty, 2),
      decidable,
    });
  }
  return crossings;
}

/** 区间内的电平与动态范围统计（用于归因），缺序列时回落到整曲标量 */
function intervalStats(artifact, from, to) {
  const series = artifact.series.rms_db;
  if (!Array.isArray(series) || !series.length) {
    return {
      level: artifact.scalars.rmsDb,
      dynamicRange: artifact.scalars.dynamicRangeDb,
      mde: null,
      source: 'scalar',
    };
  }
  const values = series.filter((point) => point[0] >= from && point[0] <= to).map((point) => point[1]);
  if (values.length < 2) {
    return {
      level: artifact.scalars.rmsDb,
      dynamicRange: artifact.scalars.dynamicRangeDb,
      mde: null,
      source: 'scalar',
    };
  }
  return {
    level: median(values),
    dynamicRange: percentile(values, 0.95) - percentile(values, 0.1),
    values,
    source: 'series',
  };
}

/** 归因：区间级统计 + 区间级 MDE，默认未归因，词表封闭 */
function attributionFor(a, b, from, to) {
  if (a.sampleRate && b.sampleRate && a.sampleRate !== b.sampleRate) return '编码或采样差异';

  const statsA = intervalStats(a, from, to);
  const statsB = intervalStats(b, from, to);
  const gain = Math.abs((statsA.level ?? 0) - (statsB.level ?? 0));
  const range = Math.abs((statsA.dynamicRange ?? 0) - (statsB.dynamicRange ?? 0));

  let levelMde = null;
  if (statsA.values && statsB.values && statsA.values.length === statsB.values.length) {
    const diffs = statsA.values.map((value, index) => value - statsB.values[index]);
    levelMde = 2 * noiseFloor(diffs);
  }

  const gainThreshold = levelMde !== null ? levelMde : TOLERANCE.gainDbFallback;
  if (gain > 0 && gain >= gainThreshold) return '电平或 EQ 偏移';
  if (range > 0 && range >= TOLERANCE.dynamicRangeDbFallback) return '动态处理';
  return '未归因';
}

/**
 * 比较两份测量产物。
 * 每个构念给出绝对量、轨内百分位两条表示的状态机结果；
 * 两条表示逐点比对，超过各自 MDE 且方向相反的区段算作分歧，并给区间级归因。
 */
export function compareArtifacts(a, b) {
  const sameInput = a.hash === b.hash;
  const { times, step } = gridFor(a, b);
  const coverage = times.length ? [0, times[times.length - 1] + step] : [0, 0];
  const metrics = {};
  const disagreements = [];

  for (const construct of CONSTRUCTS) {
    const pointsA = a.series[construct.series];
    const pointsB = b.series[construct.series];
    if (!pointsA || !pointsB) {
      metrics[construct.id] = {
        unit: construct.unit,
        absolute: null,
        percentile: null,
        state: 'not-applicable',
        reason: 'artifact 缺少该序列',
      };
      continue;
    }
    const valuesA = sampleSeries(pointsA, times);
    const valuesB = sampleSeries(pointsB, times);
    if (!valuesA || !valuesB) continue;

    const deltaAbs = valuesA.map((value, i) => value - valuesB[i]);
    const pctA = percentileSeries(valuesA);
    const pctB = percentileSeries(valuesB);
    const deltaPct = pctA.map((value, i) => (value - pctB[i]) * 100);

    const abs = sameInput
      ? { segments: [], mde: 2 * noiseFloor(deltaAbs), effect: 0, state: 'no-difference', lean: null }
      : segmentsFromDelta(times, deltaAbs, step);
    const pct = sameInput
      ? { segments: [], mde: 2 * noiseFloor(deltaPct), effect: 0, state: 'no-difference', lean: null }
      : segmentsFromDelta(times, deltaPct, step);

    const absCrossings = sameInput ? [] : crossingsFromSegments(times, deltaAbs, abs.segments, step, abs.mde);
    const pctCrossings = sameInput ? [] : crossingsFromSegments(times, deltaPct, pct.segments, step, pct.mde);

    metrics[construct.id] = {
      unit: construct.unit,
      absolute: {
        authoritative: true,
        medianDelta: round(median(deltaAbs), 2),
        mde: round(abs.mde, 3),
        effect: round(abs.effect, 3),
        state: abs.state,
        lean: abs.lean,
        segments: abs.segments,
        crossings: absCrossings,
      },
      percentile: {
        authoritative: false,
        medianDelta: round(median(deltaPct), 2),
        mde: round(pct.mde, 3),
        effect: round(pct.effect, 3),
        state: pct.state,
        lean: pct.lean,
        segments: pct.segments,
        crossings: pctCrossings,
      },
    };

    if (sameInput) continue;

    // 逐点分歧：两条表示都进入 difference 状态、都超过各自 MDE，且方向相反；再合并成区间。
    // 任一条表示整体判为 no-difference/insufficient 时，它的单点越界属于噪声，不构成“分歧”。
    if (abs.state !== 'difference' || pct.state !== 'difference') continue;
    let open = null;
    for (let i = 0; i < times.length; i += 1) {
      const absBeyond = Math.abs(deltaAbs[i]) > abs.mde;
      const pctBeyond = Math.abs(deltaPct[i]) > pct.mde;
      const conflict =
        absBeyond && pctBeyond && Math.sign(deltaAbs[i]) !== Math.sign(deltaPct[i]) && deltaAbs[i] !== 0 && deltaPct[i] !== 0;
      if (conflict && !open) open = { start: times[i], end: times[i] + step };
      else if (conflict) open.end = times[i] + step;
      if (!conflict && open) {
        const reason = attributionFor(a, b, open.start, open.end);
        disagreements.push({
          metric: construct.id,
          interval: [open.start, open.end],
          absoluteLeader: deltaAbs[times.indexOf(open.start)] > 0 ? 'a' : 'b',
          percentileLeader: deltaPct[times.indexOf(open.start)] > 0 ? 'a' : 'b',
          reason,
        });
        open = null;
      }
    }
    if (open) {
      const reason = attributionFor(a, b, open.start, open.end);
      const index = times.indexOf(open.start);
      disagreements.push({
        metric: construct.id,
        interval: [open.start, open.end],
        absoluteLeader: deltaAbs[index] > 0 ? 'a' : 'b',
        percentileLeader: deltaPct[index] > 0 ? 'a' : 'b',
        reason,
      });
    }
  }

  const edges = Object.values(metrics).reduce((sum, item) => {
    if (!item.absolute && !item.percentile) return sum;
    const absCount = item.absolute ? item.absolute.segments.length : 0;
    const pctCount = item.percentile ? item.percentile.segments.length : 0;
    return sum + absCount + pctCount;
  }, 0);

  // 验收口径：换手次数只数绝对量表示中 decidable 的交叉，百分位只作参考
  const handovers = Object.fromEntries(
    Object.entries(metrics).map(([id, item]) => {
      const crossings = item.absolute ? item.absolute.crossings : [];
      return [
        id,
        {
          count: crossings.filter((item) => item.decidable).length,
          undecidable: crossings.filter((item) => !item.decidable).length,
          times: crossings.map((item) => item.time),
        },
      ];
    }),
  );

  const payload = {
    versions: {
      construct: CONSTRUCT_VER,
      constructs: CONSTRUCT_HASHES,
      impl: VERSION,
      tolerance: { rev: TOLERANCE.rev, hash: TOLERANCE_VER },
    },
    parents: { a: { hash: a.hash, file: a.file, artifact: a.version }, b: { hash: b.hash, file: b.file, artifact: b.version } },
    acceptance: {
      handoverCount: 'absolute representation, decidable crossings only',
      selfCompare: 'must be 0 handovers',
      percentileRole: 'informational, not counted',
      stateGating: 'segments/crossings emitted only when state=difference',
      disagreementGating: 'only when both representations are state=difference',
    },
    warnings: [...(a.warnings || []).map((item) => `a: ${item}`), ...(b.warnings || []).map((item) => `b: ${item}`)],
    coverage,
    stepSec: step,
    sameInput,
    empty: edges === 0,
    handovers,
    mde: Object.fromEntries(
      Object.entries(metrics).map(([id, item]) => [
        id,
        item.absolute
          ? {
              absolute: item.absolute.mde,
              percentile: item.percentile.mde,
              state: item.absolute.state === 'not-applicable' ? item.percentile.state : combineState(item.absolute.state, item.percentile.state),
            }
          : { state: 'not-applicable' },
      ]),
    ),
    metrics,
    disagreements,
  };

  payload.id = `cmp_${sha256(canonical(payload)).slice(0, 16)}`;
  return payload;
}

/** 两条表示的状态合并：任一 insufficient 且另一没有 difference 时，整体算 insufficient */
function combineState(first, second) {
  if (first === 'not-applicable') return second;
  if (second === 'not-applicable') return first;
  if (first === 'difference' || second === 'difference') {
    return first === 'insufficient' || second === 'insufficient' ? 'insufficient' : 'difference';
  }
  if (first === 'insufficient' || second === 'insufficient') return 'insufficient';
  return 'no-difference';
}
