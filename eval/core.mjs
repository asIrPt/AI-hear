/**
 * 评测集公共指标：文本归一化、CER/WER、BPM 命中、二分类与多分类评分。
 * 不依赖分析内核，便于外部数据集脚本和单元测试复用。
 */

export const round = (value, digits = 4) => {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/**
 * 歌词比较用归一化：NFKC、去标点/符号/空白、英文小写。
 * 中文按字符比较，标点与空格差异不算错字；需要词级 WER 时另用 wordErrorRate。
 */
export function normalizeText(text) {
  return String(text == null ? '' : text)
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}\s]+/gu, '')
    .toLowerCase();
}

/** 按词切分的文本（保留英文词/数字，中文连续字作为一个 token 组） */
export function tokenizeWords(text) {
  const normalized = String(text == null ? '' : text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ');
  return normalized.split(/\s+/).filter(Boolean);
}

function editOperations(reference, hypothesis) {
  const ref = Array.from(reference);
  const hyp = Array.from(hypothesis);
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  const dp = Array.from({ length: rows }, () => new Uint32Array(cols));
  for (let i = 0; i < rows; i++) dp[i][0] = i;
  for (let j = 0; j < cols; j++) dp[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  // 回溯得到插入/删除/替换计数
  let i = ref.length;
  let j = hyp.length;
  let substitutions = 0;
  let insertions = 0;
  let deletions = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] !== hyp[j - 1]) substitutions++;
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      deletions++;
      i--;
    } else {
      insertions++;
      j--;
    }
  }
  return {
    edits: substitutions + insertions + deletions,
    substitutions,
    insertions,
    deletions,
    referenceLength: ref.length,
    hypothesisLength: hyp.length,
  };
}

/** 字符错误率（中文/混合文本主指标）：编辑距离 / 参考字符数 */
export function characterErrorRate(reference, hypothesis, { normalize = true } = {}) {
  const ref = normalize ? normalizeText(reference) : String(reference == null ? '' : reference);
  const hyp = normalize ? normalizeText(hypothesis) : String(hypothesis == null ? '' : hypothesis);
  const ops = editOperations(ref, hyp);
  return {
    cer: ops.referenceLength ? round(ops.edits / ops.referenceLength) : ops.edits ? null : 0,
    ...ops,
    normalizedReference: ref,
    normalizedHypothesis: hyp,
  };
}

/** 词错误率（英文/空格分词文本）：编辑距离按词计 */
export function wordErrorRate(reference, hypothesis) {
  const ref = tokenizeWords(reference);
  const hyp = tokenizeWords(hypothesis);
  const ops = editOperations(ref, hyp);
  return {
    wer: ops.referenceLength ? round(ops.edits / ops.referenceLength) : ops.edits ? null : 0,
    ...ops,
    referenceWords: ref,
    hypothesisWords: hyp,
  };
}

/** 实时/离线 BPM 命中：直接 ±tolerance，或允许二倍/一半速度的八度等价 */
export function tempoMatches(estimated, reference, tolerance = 0.04) {
  if (!Number.isFinite(estimated) || !(reference > 0)) {
    return { match: false, octaveMatch: false, ratio: null, mode: null };
  }
  const ratio = estimated / reference;
  if (Math.abs(ratio - 1) <= tolerance) {
    return { match: true, octaveMatch: false, ratio: round(ratio), mode: 'exact' };
  }
  for (const candidate of [ratio / 2, ratio * 2]) {
    if (Math.abs(candidate - 1) <= tolerance) {
      // ratio < 1 时估的是参考的一半速度（candidate = ratio*2 ≈ 1）；ratio > 1 时是两倍速度
      return { match: false, octaveMatch: true, ratio: round(ratio), mode: candidate === ratio * 2 ? 'half' : 'double' };
    }
  }
  return { match: false, octaveMatch: false, ratio: round(ratio), mode: null };
}

/** 二分类指标；truths/preds 为等长布尔数组 */
export function binaryClassification(truths, preds) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (let i = 0; i < truths.length; i++) {
    const truth = Boolean(truths[i]);
    const pred = Boolean(preds[i]);
    if (truth && pred) tp++;
    else if (!truth && pred) fp++;
    else if (!truth && !pred) tn++;
    else fn++;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 = precision != null && recall != null && precision + recall > 0
    ? (2 * precision * recall) / (precision + recall)
    : null;
  const total = truths.length;
  return {
    total,
    tp,
    fp,
    tn,
    fn,
    accuracy: total ? round((tp + tn) / total) : null,
    precision: precision == null ? null : round(precision),
    recall: recall == null ? null : round(recall),
    f1: f1 == null ? null : round(f1),
  };
}

/** 多分类：pairs 为 [{truth, pred, candidates?}]，返回 top1/topK 准确率与混淆明细 */
export function multiClassAccuracy(pairs, topK = 3) {
  const total = pairs.length;
  let top1 = 0;
  let topKHit = 0;
  const confusion = {};
  const failures = [];
  for (const item of pairs) {
    const truth = String(item.truth);
    const pred = String(item.pred);
    const candidates = Array.isArray(item.candidates) ? item.candidates.map(String) : [pred];
    if (pred === truth) top1++;
    else failures.push({ id: item.id ?? null, truth, pred, candidates: candidates.slice(0, 5) });
    if (candidates.slice(0, topK).includes(truth)) topKHit++;
    confusion[truth] = confusion[truth] || {};
    confusion[truth][pred] = (confusion[truth][pred] || 0) + 1;
  }
  return {
    total,
    top1Accuracy: total ? round(top1 / total) : null,
    topK,
    topKAccuracy: total ? round(topKHit / total) : null,
    confusion,
    failures: failures.slice(0, 20),
  };
}

/** 宏平均/微平均 CER 聚合 */
export function aggregateErrorRates(rows) {
  if (!rows.length) return { count: 0, macroCer: null, microCer: null };
  let edits = 0;
  let referenceLength = 0;
  let cerSum = 0;
  let cerCount = 0;
  for (const row of rows) {
    if (row.cer != null) {
      cerSum += row.cer;
      cerCount++;
    }
    edits += row.edits || 0;
    referenceLength += row.referenceLength || 0;
  }
  return {
    count: rows.length,
    macroCer: cerCount ? round(cerSum / cerCount) : null,
    microCer: referenceLength ? round(edits / referenceLength) : null,
    edits,
    referenceLength,
  };
}

export function average(values) {
  const valid = values.filter((v) => Number.isFinite(v));
  if (!valid.length) return null;
  return valid.reduce((sum, v) => sum + v, 0) / valid.length;
}

export function sortedQuantile(values, q) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[index];
}
