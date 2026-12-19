/**
 * 关系层（compare）核心：只做跨曲/跨段的差与交接，不产出情感或标签。
 *
 * 设计约束（见 README「关系层」）：
 *   - 输入是测量产物（artifact），不是原始文件；产物内容寻址、不可变。
 *   - 只允许物理量与可复算比值；0–100 的主观评分不进入这里。
 *   - 交接（crossing）只由滞回后的状态机产生，不再看相邻两点的瞬时符号。
 *   - 交叉时刻的不确定度上限与最短持续时长挂钩；超限的交叉标 decidable=false。
 *   - 段级判定用段自己的 MDE（2σ/√n）；窗级 MDE 只用来判单窗噪声和交叉带宽。
 *   - 状态三档：no-difference 只在「未检出」时用，中间地带一律 undetermined 并照样出低置信段。
 *   - 归因按区间统计与区间 MDE 判定，默认「未归因」；词表封闭。
 *   - 空结果必须带该跨度下的 MDE 与三态（未检出 / 不确定 / 有差异）。
 *   - 版本三轴：每个构念的哈希 + Merkle 根、实现版本、容差哈希；输出自带 id 与父指针。
 */
import { createHash } from 'node:crypto';

export const VERSION = '0.6.10';

/** 容差表：所有数字都必须有出处；改这里必须升 rev，容差哈希随结果输出。 */
export const TOLERANCE = Object.freeze({
  rev: 3,
  /** 判定「有差异」所需的效应/噪声底倍数（结论强度阈值），段级同样用这个倍数 */
  mdeFactor: 2,
  /** 低于 mde 的这么多倍才算「未检出」；中间地带一律 undetermined，不写「无差异」 */
  nullEffectFactor: 0.5,
  /** 区间级电平差归因的兜底阈值（dB），仅在缺少响度序列时使用 */
  gainDbFallback: 1,
  /** 区间级动态范围差归因的兜底阈值（dB） */
  dynamicRangeDbFallback: 1.5,
  /**
   * 最短持续：2 个窗。单窗越过 2σ 正是阈值自身的假阳性率（约 2.5%/窗），
   * 不能成立为「段」；同时作为交叉时间不确定度的上限。
   */
  minSegmentWindows: 2,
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
    // 响度序列只认 windows：analyzeBuffer 会带一份，summary 与 compare 共用。
    // 不再从 frames 另算一套——那会引入第二个定义，同一份音频走不同入口就换了数。
    warnings.push('缺少 windows，loudness.rms_db 不可比较');
  }

  const durationSec = analysis.durationSec ?? analysis.duration ?? null;
  const artifact = {
    version: {
      construct: CONSTRUCT_VER,
      constructs: CONSTRUCT_HASHES,
      tolerance: TOLERANCE_VER,
      /** 关系层（本文件）的实现版本 */
      impl: VERSION,
      /** 实际产出测量的分析代码版本：由调用方按服务 /health 填入，缺省 null 表示未知 */
      analyzedBy: analysis.analyzedBy || null,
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
  // contentHash 只覆盖会被比较的测量内容：改名、换版本、换数据来源都不改 id，
  // 这样 id 才能当引用用。出处（file / analyzedBy / impl / 构念根 / 容差 / sampleRate /
  // scalars / sources / warnings）一律附在旁，不进 id；要判断“这批数是谁算的”读 provenance。
  // durationSec 量化到 step：full 与 compact 的摘要精度不同（121.081… / 121.1），
  // 同一份音频不能因此变成两个 id；sampleRate 与 scalars 在 compact 投影里没有，也不进哈希
  // （响度以 series.rms_db 为准，scalars 只在缺序列时兜底）。
  const hashDuration = durationSec !== null && step > 0 ? Math.ceil(durationSec / step) * step : durationSec;
  artifact.contentHash = sha256(
    canonical({
      series: artifact.series,
      stepSec: artifact.stepSec,
      durationSec: hashDuration,
    }),
  );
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
 * 段级显著性与置信度。
 * 段均值把窗内噪声压了 √n，所以段的 MDE 必须是 2σ/√n；
 * 拿单窗噪声底去判段级效应，量纲不匹配，混音一复杂就只剩响度敢说话。
 * σ 由窗级一阶差分估计（假设窗间近独立；长段内若缓慢漂移，实际 se 更大，high 会更难拿到）。
 */
function segmentStats(values, sigma) {
  const n = values.length;
  if (!n) return { mean: 0, mde: 0, ratio: 0, confidence: 'low' };
  let sum = 0;
  for (const value of values) sum += value;
  const mean = sum / n;
  const mde = (2 * sigma) / Math.sqrt(n);
  const ratio = mde > 0 ? Math.abs(mean) / mde : mean === 0 ? 0 : Infinity;
  return { mean, mde, ratio, confidence: ratio >= TOLERANCE.mdeFactor ? 'high' : 'low' };
}

/**
 * 段是否被观测窗口截断：贴住 coverage 两端说明「观测到时仍在继续」，不是「段就这么长」。
 * 只做标注，不改变显著性判定——截断不会让已有的 n 个窗变得更有信息量。
 */
function censoringOf(segment, times, step) {
  if (!times.length) return null;
  const first = times[0];
  const last = times[times.length - 1] + step;
  const left = Math.abs(segment.start - first) < 1e-6;
  const right = Math.abs(segment.end - last) < 1e-6;
  if (left && right) return 'both';
  if (left) return 'start';
  if (right) return 'end';
  return null;
}

/**
 * 滞回状态机：进入阈值 = 2σ（窗级噪声底），退出阈值取一半；少于最短持续的段丢弃。
 *
 * state 不再单独决定“要不要出段”，而是由段本身导出：
 *   - 任一段 confidence=high  → difference
 *   - 有段但不是 high         → undetermined（低置信结构照样输出）
 *   - 没有段且 effect < 0.5·mde → no-difference（真的未检出）
 *   - 没有段但 effect 不算小   → undetermined
 * 因此 state=no-difference 必然 0 段，不需要再事后裁剪。
 */
function segmentsFromDelta(times, delta, step) {
  const mde = 2 * noiseFloor(delta);
  const enter = mde;
  const exit = mde / 2;
  const minWindows = TOLERANCE.minSegmentWindows;
  const effect = median(delta.map((value) => Math.abs(value)));
  const center = median(delta);
  const lean = center > 0 ? 'a' : center < 0 ? 'b' : null;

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
      current = { start: times[i], end: times[i] + step, leader, values: [value] };
    } else {
      current.end = times[i] + step;
      current.values.push(value);
    }
  }
  if (current) raw.push(current);

  const segments = raw
    .filter((segment) => segment.values.length >= minWindows)
    .map((segment) => {
      const stats = segmentStats(segment.values, mde / 2);
      return {
        start: segment.start,
        end: segment.end,
        leader: segment.leader,
        windows: segment.values.length,
        mean: round(stats.mean, 2),
        mde: round(stats.mde, 3),
        confidence: stats.confidence,
        censored: censoringOf(segment, times, step),
      };
    });

  let state;
  if (!delta.length) state = 'not-applicable';
  else if (segments.some((segment) => segment.confidence === 'high')) state = 'difference';
  else if (segments.length) state = 'undetermined';
  else if (mde === 0 || effect < mde * TOLERANCE.nullEffectFactor) state = 'no-difference';
  else state = 'undetermined';

  return { segments, mde, effect, state, lean };
}

/**
 * 交叉只由状态机产生：相邻两段 leader 不同才算一次换手，因此 from/to 必然交替。
 * 时间用 Δ 穿越 0 的插值；Δt = 窗级带宽 / 斜率，超过最短持续时长则标 decidable=false。
 * 相邻段任一是低置信（或整体不是 difference）时，交接时间仍给出，但标 confidence=low。
 */
function crossingsFromSegments(times, delta, segments, step, mde, state) {
  const minDuration = TOLERANCE.minSegmentWindows * step;
  const crossings = [];
  for (let i = 1; i < segments.length; i += 1) {
    const previous = segments[i - 1];
    const next = segments[i];
    if (previous.leader === next.leader) continue;

    let time = (previous.end + next.start) / 2;
    let slope = 0;
    // 交接点取「下一段开始前最后一次变号」：变号可能落在前一段内部
    // （前一段的尾巴可以靠在死区里），只搜两段之间的空隙会漏掉真实的过零点。
    for (let k = 1; k < delta.length; k += 1) {
      const t = times[k];
      if (t <= previous.start || t > next.start) continue;
      const before = delta[k - 1];
      const after = delta[k];
      if (before === 0 || after === 0 || Math.sign(before) === Math.sign(after)) continue;
      const ratio = before / (before - after);
      time = times[k - 1] + ratio * step;
      slope = Math.abs(after - before) / step;
    }

    const uncertainty = slope > 0 ? mde / slope : Math.max(minDuration, next.start - previous.end + step);
    const decidable = uncertainty <= minDuration + 1e-6;
    const high = state === 'difference' && decidable && previous.confidence === 'high' && next.confidence === 'high';
    // 交接的低置信若只来自「被观测窗口截断的那一侧」，单独标出来：
    // 它和「内部 2 窗鼓包」性质不同，不该在同一个 low 标签里混着。
    const lowFrom = previous.confidence === 'low';
    const lowTo = next.confidence === 'low';
    const censoredTail = !decidable
      ? null
      : lowTo && !lowFrom && next.censored
        ? 'to'
        : lowFrom && !lowTo && previous.censored
          ? 'from'
          : null;
    crossings.push({
      time: round(time, 2),
      from: previous.leader,
      to: next.leader,
      uncertainSec: round(uncertainty, 2),
      decidable,
      confidence: high ? 'high' : 'low',
      censoredTail,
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
  const sameInput = a.contentHash === b.contentHash;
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

    const absCrossings = sameInput ? [] : crossingsFromSegments(times, deltaAbs, abs.segments, step, abs.mde, abs.state);
    const pctCrossings = sameInput ? [] : crossingsFromSegments(times, deltaPct, pct.segments, step, pct.mde, pct.state);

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
        // 轨内百分位差被 ×100 成百分点，不是构念的单位（Hz / ratio / dBFS）
        unit: 'percentage points',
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

    // 段级分歧：两条表示在时间上重叠、leader 相反、且两段都是 high，
    // 才算“同一个时间段给出相反的领先者”。逐点比对会把单窗越界当分歧，是噪声来源。
    const minOverlap = TOLERANCE.minSegmentWindows * step;
    for (const absSegment of abs.segments.filter((item) => item.confidence === 'high')) {
      for (const pctSegment of pct.segments.filter((item) => item.confidence === 'high')) {
        if (absSegment.leader === pctSegment.leader) continue;
        const start = Math.max(absSegment.start, pctSegment.start);
        const end = Math.min(absSegment.end, pctSegment.end);
        if (end - start < minOverlap - 1e-6) continue;
        disagreements.push({
          metric: construct.id,
          interval: [start, end],
          absoluteLeader: absSegment.leader,
          percentileLeader: pctSegment.leader,
          reason: attributionFor(a, b, start, end),
        });
      }
    }
  }

  const edges = Object.values(metrics).reduce((sum, item) => {
    if (!item.absolute && !item.percentile) return sum;
    const absCount = item.absolute ? item.absolute.segments.length : 0;
    const pctCount = item.percentile ? item.percentile.segments.length : 0;
    return sum + absCount + pctCount;
  }, 0);

  // 验收口径：换手次数只数绝对量表示中「可判且高置信」的交叉，百分位只作参考。
  // 四个数互斥，加起来等于 times.length：
  //   count        可判、两侧段都是 high
  //   censoredTail 可判，低置信只来自被观测窗口截断的那一侧（不是证据弱）
  //   lowConfidence 可判，低置信来自真正的弱段（如内部 2 窗鼓包）
  //   undecidable  斜率不够，时间给不出
  const handovers = Object.fromEntries(
    Object.entries(metrics).map(([id, item]) => {
      const crossings = item.absolute ? item.absolute.crossings : [];
      const decided = crossings.filter((entry) => entry.decidable);
      const high = decided.filter((entry) => entry.confidence === 'high');
      const tail = decided.filter((entry) => entry.confidence === 'low' && entry.censoredTail);
      return [
        id,
        {
          count: high.length,
          censoredTail: tail.length,
          lowConfidence: decided.length - high.length - tail.length,
          undecidable: crossings.length - decided.length,
          times: crossings.map((entry) => entry.time),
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
    parents: {
      a: { contentHash: a.contentHash, file: a.file, artifact: a.version },
      b: { contentHash: b.contentHash, file: b.file, artifact: b.version },
    },
    acceptance: {
      handoverCount: 'absolute representation; decidable and high-confidence crossings only',
      handoverScope: 'per construct and per representation; counts are never summed across physical quantities',
      selfCompare: 'must be 0 handovers',
      percentileRole: 'informational, not counted',
      stateGating: 'no-difference emits nothing; undetermined still emits low-confidence segments',
      segmentResolution: 'segment MDE = 2σ/√n (σ from window-level first differences)',
      censoring: 'segments touching the coverage edges are marked censored; this never changes their significance',
      disagreementGating: 'both representations need overlapping high-confidence segments with opposite leaders',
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

  // 结果 id 只由结论决定：实现版本、文件名、验收文案变动都不改 id，
  // 否则同一个结论每升一次版本就换一个引用。
  // 两个 id，各管一件事：
  //   findingId    = 结论本身（coverage / sameInput / metrics / handovers / disagreements），
  //                  用来回答“同一个结论出现过几次”，与谁跟谁比无关；
  //   comparisonId = 这一次比较（结论 + 两侧 contentHash + stepSec），才是可引用的对象。
  // 版本、文件名、验收文案都不进任何一个 id。
  const findings = { coverage, sameInput, metrics, handovers, disagreements };
  payload.findingId = `find_${sha256(canonical(findings)).slice(0, 16)}`;
  payload.comparisonId = `cmp_${sha256(
    canonical({ findings, a: a.contentHash || null, b: b.contentHash || null, stepSec: step }),
  ).slice(0, 16)}`;
  return payload;
}

/** 两条表示的状态合并：任一 undetermined 且另一没有 difference 时，整体算 undetermined */
function combineState(first, second) {
  if (first === 'not-applicable') return second;
  if (second === 'not-applicable') return first;
  if (first === 'difference' || second === 'difference') {
    return first === 'undetermined' || second === 'undetermined' ? 'undetermined' : 'difference';
  }
  if (first === 'undetermined' || second === 'undetermined') return 'undetermined';
  return 'no-difference';
}
