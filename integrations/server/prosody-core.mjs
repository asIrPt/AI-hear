/**
 * 语气（prosody）分析：把已有的逐帧测量按「语音」口径重新组装。
 *
 * 与音乐口径的差别：
 *   - 只关心语速、停顿、音高起伏、音量变化，不报调性/和弦/情感标签
 *   - 音高只统计清晰度够的帧，并剔除八度离群（语音上自相关会偶发跳高八度）
 *   - 停顿按相对电平判定，阈值随录音电平浮动，不写死
 *
 * 输入是 analyzeBuffer 的 analysis（含逐帧 rms 与音高）+ ASR 结果（含词级时间戳）。
 */

/** 比语音电平低多少 dB 算「静音」 */
const PAUSE_BELOW_DB = 20;
/** 短于这个时长的静音不算停顿（那是词间换气，不是句间停顿） */
const MIN_PAUSE_SEC = 0.25;
/** 音高只用清晰度不低于此值的帧 */
const MIN_CLARITY = 0.6;
/** 句尾看时间上最后这么长的一段 */
const TAIL_WINDOW_SEC = 0.4;
/** 重音：高出基线的音高与响度阈值 */
const EMPHASIS_SEMITONES = 2;
const EMPHASIS_DB = 4;
/** 轮廓判定：前后半段中位音高差超过这个值才算上行/下行 */
const CONTOUR_SEMITONES = 1;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const ampToDb = (value) => 20 * Math.log10(Math.max(value, 1e-9));
const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);
const midiToHz = (midi) => 440 * 2 ** ((midi - 69) / 12);
const cjkCount = (text) => (String(text).match(/[\u4e00-\u9fff]/g) || []).length;

function noteName(hz) {
  const midi = Math.round(hzToMidi(hz));
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function median(values) {
  if (!values.length) return null;
  return percentile([...values].sort((a, b) => a - b), 0.5);
}

/** 帧级视图：只保留语气需要的量（时间 / 电平 / 音高） */
function frameView(analysis) {
  return (analysis.frames || []).map((frame) => {
    const pitch = frame.pitch;
    const usable = pitch && pitch.voiced && (pitch.clarity ?? 1) >= MIN_CLARITY;
    return {
      time: frame.time,
      db: ampToDb(frame.rms),
      midi: usable ? hzToMidi(pitch.frequency) : null,
      clarity: usable ? pitch.clarity : null,
    };
  });
}

/** 停顿：相对语音电平（90 分位）低 20 dB 以上、持续 ≥0.25 秒的段；首尾单独统计 */
function findPauses(frames, duration) {
  if (!frames.length) return { pauses: [], leadingSec: 0, trailingSec: 0, speechDb: null, pauseDb: null };
  const speechDb = percentile(frames.map((frame) => frame.db).sort((a, b) => a - b), 0.9);
  const pauseDb = speechDb - PAUSE_BELOW_DB;
  const frameSec = frames.length > 1 ? frames[1].time - frames[0].time : 0.02;

  const runs = [];
  let start = null;
  for (const frame of frames) {
    const quiet = frame.db < pauseDb;
    if (quiet && start == null) start = frame.time;
    if (!quiet && start != null) {
      runs.push({ start, end: frame.time });
      start = null;
    }
  }
  if (start != null) runs.push({ start, end: frames[frames.length - 1].time + frameSec });

  const leading = runs.find((run) => run.start <= 0.05);
  const trailing = runs.find((run) => run.end >= duration - 0.05);
  const pauses = runs
    .filter((run) => run !== leading && run !== trailing && run.end - run.start >= MIN_PAUSE_SEC)
    .map((run) => ({ start: round(run.start), end: round(run.end), sec: round(run.end - run.start) }));

  return {
    pauses,
    leadingSec: leading ? round(leading.end - leading.start) : 0,
    trailingSec: trailing ? round(trailing.end - trailing.start) : 0,
    speechDb: round(speechDb, 1),
    pauseDb: round(pauseDb, 1),
  };
}

/**
 * 音高：清晰帧 → 剔除离中位数超过一个八度的帧 → 统计
 * @returns {{midi: number|null, low: number|null, high: number|null, spread: number|null, contour: string|null, contourDelta: number|null, tailDelta: number|null, frames: number}}
 */
function pitchStats(frames) {
  const pitched = frames.filter((frame) => frame.midi != null);
  const rough = median(pitched.map((frame) => frame.midi));
  const kept = rough == null ? pitched : pitched.filter((frame) => Math.abs(frame.midi - rough) <= 12);
  const midis = kept.map((frame) => frame.midi).sort((a, b) => a - b);
  const midi = median(midis);
  if (midi == null) {
    return { midi: null, low: null, high: null, spread: null, contour: null, contourDelta: null, tailDelta: null, frames: 0 };
  }

  const low = percentile(midis, 0.05);
  const high = percentile(midis, 0.95);
  const spread = Math.sqrt(midis.reduce((sum, value) => sum + (value - midi) ** 2, 0) / midis.length);

  // 前后半段必须按时间顺序切分：midis 已按数值排序，只用于分位数/均值，
  // 不能拿它切半，否则永远是在比较较小的一半和较大的一半，轮廓只会是上行/平稳。
  const half = Math.floor(kept.length / 2);
  const firstHalf = median(kept.slice(0, half).map((frame) => frame.midi));
  const secondHalf = median(kept.slice(half).map((frame) => frame.midi));
  const contourDelta = firstHalf != null && secondHalf != null ? secondHalf - firstHalf : null;

  // 句尾看时间上的最后一段，不是数值上最高的那几个音
  const lastTime = kept[kept.length - 1].time;
  const tail = kept.filter((frame) => frame.time >= lastTime - TAIL_WINDOW_SEC).map((frame) => frame.midi);
  const tailMedian = median(tail);

  return {
    midi,
    low,
    high,
    spread,
    contour:
      contourDelta == null
        ? null
        : contourDelta > CONTOUR_SEMITONES
          ? '上行'
          : contourDelta < -CONTOUR_SEMITONES
            ? '下行'
            : '平稳',
    contourDelta,
    tailDelta: tailMedian == null ? null : tailMedian - midi,
    frames: kept.length,
  };
}

/** 重音：逐词比基线，音高高出 2 半音或响度高出 4 dB 算加重 */
function emphasisWords(frames, asr, baselineMidi) {
  const words = [];
  for (const segment of (asr && asr.segments) || []) {
    for (const word of segment.words || []) {
      if (!(word.end - word.start >= 0.1)) continue;
      const inWord = frames.filter((frame) => frame.time >= word.start && frame.time <= word.end);
      const pitched = inWord.filter((frame) => frame.midi != null);
      const f0 = median(pitched.map((frame) => frame.midi));
      const level = median(inWord.map((frame) => frame.db));
      words.push({
        word: word.word,
        start: round(word.start),
        f0: f0 == null ? null : round(midiToHz(f0), 0),
        f0Delta: f0 == null || baselineMidi == null ? null : round(f0 - baselineMidi, 1),
        db: level == null ? null : round(level, 1),
      });
    }
  }

  const levels = words.map((item) => item.db).filter((value) => value != null);
  const levelMedian = median(levels);
  return words.filter(
    (item) =>
      (item.f0Delta != null && item.f0Delta >= EMPHASIS_SEMITONES) ||
      (item.db != null && levelMedian != null && item.db >= levelMedian + EMPHASIS_DB),
  );
}

/**
 * 主入口：analysis + ASR → { text, prosody }
 * @param {object} analysis analyzeBuffer 返回的 analysis（需要 frames）
 * @param {object} asr ASR 结果（segments[].words[] 带时间戳）
 */
export function buildProsody(analysis, asr = null) {
  const frames = frameView(analysis);
  const duration = analysis.duration || 0;
  const { pauses, leadingSec, trailingSec, speechDb, pauseDb } = findPauses(frames, duration);
  const pauseTotal = pauses.reduce((sum, item) => sum + item.sec, 0);
  const speakingSec = Math.max(0.1, duration - pauseTotal - leadingSec - trailingSec);

  const text = (asr && asr.text) || '';
  const chars = cjkCount(text);

  const stats = pitchStats(frames);
  const emphasis = emphasisWords(frames, asr, stats.midi);
  const loudness = analysis.loudness || {};
  const dynamics = analysis.dynamics || {};

  const prosody = {
    durationSec: round(duration, 1),
    characters: chars,
    levels: { speechDb: speechDb ?? null, pauseDb: pauseDb ?? null },
    speechRate: {
      perSecTotal: round(chars / Math.max(duration, 0.1), 2),
      perSecSpeaking: round(chars / speakingSec, 2),
      speakingSec: round(speakingSec, 2),
    },
    pauses: {
      count: pauses.length,
      totalSec: round(pauseTotal, 2),
      ratio: round(pauseTotal / Math.max(duration, 0.1), 2),
      longestSec: pauses.length ? Math.max(...pauses.map((item) => item.sec)) : 0,
      leadingSec,
      trailingSec,
      detail: pauses,
    },
    pitch: {
      medianHz: stats.midi == null ? null : round(midiToHz(stats.midi), 0),
      medianNote: stats.midi == null ? null : noteName(midiToHz(stats.midi)),
      lowNote: stats.low == null ? null : noteName(midiToHz(stats.low)),
      highNote: stats.high == null ? null : noteName(midiToHz(stats.high)),
      rangeSemitones: stats.low == null ? null : Math.round(stats.high - stats.low),
      variabilitySemitones: round(stats.spread, 1),
      contour: stats.contour,
      contourDeltaSemitones: round(stats.contourDelta, 1),
      tailDeltaSemitones: round(stats.tailDelta, 1),
      frames: stats.frames,
    },
    loudness: {
      meanDb: round(loudness.rmsDb, 1),
      peakDb: round(loudness.peakDb, 1),
      rangeDb: round(loudness.dynamicRangeDb, 1),
      trend: dynamics.trendLabel || null,
      variabilityDb: round(dynamics.variabilityDb, 1),
    },
    emphasis: emphasis.map((item) => ({ word: item.word, f0DeltaSemitones: item.f0Delta, db: item.db })),
    text,
  };

  return { text: prosodyText(prosody), prosody };
}

/** 给模型看的中文描述：一句话一行，不堆 JSON */
export function prosodyText(prosody) {
  const { speechRate, pauses, pitch, loudness, emphasis } = prosody;
  const pitchLine =
    pitch.medianHz == null
      ? '音高：未检测到清晰音高'
      : `音高：中位 ${pitch.medianNote}（${pitch.medianHz} Hz）· 音域 ${pitch.lowNote}–${pitch.highNote}（${pitch.rangeSemitones} 半音）· 波动 ±${pitch.variabilitySemitones} 半音 · 轮廓${pitch.contour || '未知'} · 句尾 ${pitch.tailDeltaSemitones == null ? '未知' : `${pitch.tailDeltaSemitones} 半音`}`;
  const lines = [
    `${prosody.durationSec} 秒 · ${prosody.characters} 字`,
    `语速：整段 ${speechRate.perSecTotal} 字/秒，发声段内 ${speechRate.perSecSpeaking} 字/秒`,
    `停顿：${pauses.count} 次，共 ${pauses.totalSec} 秒（占 ${Math.round(pauses.ratio * 100)}%），最长 ${pauses.longestSec} 秒；首尾空白 ${pauses.leadingSec}/${pauses.trailingSec} 秒`,
    pitchLine,
    `音量：平均 ${loudness.meanDb} dB · 动态 ${loudness.rangeDb} dB · 趋势${loudness.trend || '未知'}`,
    `重音：${
      emphasis.length
        ? emphasis.map((item) => `${item.word}（${item.f0DeltaSemitones > 0 ? '+' : ''}${item.f0DeltaSemitones} 半音 / ${item.db} dB）`).join('、')
        : '无明显重音'
    }`,
  ];
  return lines.join('\n');
}
