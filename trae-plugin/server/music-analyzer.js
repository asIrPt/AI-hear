/**
 * music-analyzer.js — 纯 JavaScript 音乐分析库（零依赖，ES Module）
 *
 * 提供的能力：
 *   1. 音高检测：逐帧基频（自相关 + 抛物线插值）、音名、八度、音分偏差、清晰度
 *   2. 调性分析：12 维音级色谱（chroma）+ Krumhansl-Schmuckler 调性轮廓 → 大小调判定
 *   3. 音色分析：频谱质心、滚降、平坦度、带宽、频谱通量、过零率、谐波能量比、奇偶谐波比
 *   4. 走向分析：旋律轮廓与音程、和弦进行（罗马数字）、速度/起音、力度趋势
 *   5. 情感推断：愉悦度/唤醒度/紧张度/温暖度 + 情感倾向标签与摘要（启发式）
 *   6. 乐器推测：基于频谱分布、谐波结构、瞬态与持续音特征推测主要乐器类别
 *   7. 歌词对齐：解析 LRC 时间轴，逐句对齐旋律走向、音域、和弦与响度
 *   8. 响度统计：RMS、峰值、动态范围
 *   9. 两种入口：
 *      - analyzeChannelData / analyzeAudioBuffer：离线整段分析
 *      - RealtimeAnalyzer：麦克风或播放器节点的实时逐帧分析
 *
 * 使用前提：
 *   - 浏览器：<script type="module"> 直接 import；麦克风需 HTTPS 或 localhost。
 *   - Node.js：仅离线分析可用（不触碰 Web Audio API）。
 *
 * 算法说明与局限：
 *   - 音高使用自相关法，对单声部/主旋律可靠；复音音乐返回“主导基频”，可能存在八度歧义。
 *   - 调性用色度向量与调性轮廓做皮尔逊相关，适合有明确调中心的音乐；无调性或频繁转调时置信度会下降。
 *   - 音色指标是频谱统计量，用于粗粒度比较（明亮/暗淡、噪声感、谐波丰富度），不等同于主观音色标签。
 *   - 乐器推测是启发式分类，复音混音下只能判断“更像哪类乐器”，不能替代专业分轨识别。
 */

/* ============================================================
 * 公开常量与常量表
 * ============================================================ */

/** 十二平均律音名（以 C 为 0，采用升号记法） */
export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** Krumhansl-Kessler 大调调性轮廓 */
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
/** Krumhansl-Kessler 小调调性轮廓 */
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** 离线分析的默认参数（可被调用方覆盖） */
export const DEFAULT_OPTIONS = Object.freeze({
  /** 分析帧长（采样点数），必须是 >= 512 的 2 的幂 */
  frameSize: 4096,
  /** 帧移（采样点数），默认不重叠；越小时间分辨率越高、耗时越大 */
  hopSize: 4096,
  /** 音高搜索下限（Hz），55Hz ≈ A1 */
  minFrequency: 55,
  /** 音高搜索上限（Hz），2093Hz ≈ C7 */
  maxFrequency: 2093,
  /** A4 标准音高（Hz） */
  a4: 440,
  /** 低于该 RMS 的帧视为静音，不参与音高与音色统计 */
  silenceRms: 0.002,
  /** 判定为“有声”所需的归一化自相关清晰度阈值 */
  pitchClarityThreshold: 0.5,
  /** 是否做音高检测 */
  pitchEnabled: true,
  /** 频谱走势曲线的分段时长（秒） */
  curveWindowSec: 5,
  /** 乐器时间线的分段时长（秒） */
  instrumentWindowSec: 10,
  /** 进度回调：(progress: 0~1, index, total) 每 16 帧触发一次 */
  onProgress: null,
});

/**
 * 噪声/非音乐门控阈值：白噪、粉噪这类宽带噪声频谱平坦、几乎没有稳定音高、
 * 调性置信度低；低频底噪/棕噪则表现为无音高、无谐波、调性置信度低。
 */
const NOISE_GATE = Object.freeze({
  flatnessMin: 0.15,
  voicedRatioMax: 0.15,
  keyConfidenceMax: 0.7,
  rumbleVoicedRatioMax: 0.02,
  rumbleHarmonicRatioMax: 0.02,
  rumbleKeyConfidenceMax: 0.6,
  minRms: 1e-4,
});

/* ============================================================
 * 基础工具
 * ============================================================ */

const EPS = 1e-12;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * 频率转 MIDI 音高（可为小数，便于计算音分偏差）
 * @param {number} frequency Hz
 * @param {number} [a4=440]
 * @returns {number}
 */
export function frequencyToMidi(frequency, a4 = 440) {
  return 69 + 12 * Math.log2(frequency / a4);
}

/**
 * MIDI 音高转频率
 * @param {number} midi
 * @param {number} [a4=440]
 * @returns {number}
 */
export function midiToFrequency(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

/** 由小数 MIDI 生成音名信息 */
function describeMidi(midiFloat) {
  const midi = Math.round(midiFloat);
  const pc = ((midi % 12) + 12) % 12;
  return {
    midi,
    name: NOTE_NAMES[pc],
    octave: Math.floor(midi / 12) - 1,
    full: NOTE_NAMES[pc] + (Math.floor(midi / 12) - 1),
    cents: Math.round((midiFloat - midi) * 100),
  };
}

/**
 * 频率转完整音名信息
 * @param {number} frequency Hz
 * @param {number} [a4=440]
 * @returns {{frequency:number, midiFloat:number, midi:number, name:string, octave:number, full:string, cents:number}|null}
 */
export function noteFromFrequency(frequency, a4 = 440) {
  if (!(frequency > 0)) return null;
  const midiFloat = frequencyToMidi(frequency, a4);
  return { frequency, midiFloat, ...describeMidi(midiFloat) };
}

/** 线性插值分位数（输入需已升序） */
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function toDb(v) {
  return 20 * Math.log10(Math.max(v, 1e-10));
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/* ============================================================
 * FFT（迭代基-2 Cooley-Tukey，带计划缓存）
 * ============================================================ */

const fftPlanCache = new Map();

function getFFTPlan(size) {
  let plan = fftPlanCache.get(size);
  if (plan) return plan;

  const levels = Math.round(Math.log2(size));
  const rev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let r = 0;
    let x = i;
    for (let j = 0; j < levels; j++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }

  const halfSize = size >> 1;
  const cosTable = new Float64Array(halfSize);
  const sinTable = new Float64Array(halfSize);
  for (let i = 0; i < halfSize; i++) {
    const angle = (2 * Math.PI * i) / size;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }

  plan = {
    size,
    rev,
    cosTable,
    sinTable,
    re: new Float64Array(size),
    im: new Float64Array(size),
  };
  fftPlanCache.set(size, plan);
  return plan;
}

/**
 * 原地 FFT，结果写入 plan.re / plan.im。
 * 正向不缩放，逆向除以 size。
 */
function fft(plan, inverse) {
  const { size, rev, cosTable, sinTable, re, im } = plan;

  for (let i = 0; i < size; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }

  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1;
    const step = size / len;
    for (let start = 0; start < size; start += len) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const c = cosTable[k];
        const s = inverse ? sinTable[k] : -sinTable[k];
        const a = start + j;
        const b = a + half;
        const tr = re[b] * c - im[b] * s;
        const ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }

  if (inverse) {
    const inv = 1 / size;
    for (let i = 0; i < size; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

/* ============================================================
 * 帧级分析状态（避免逐帧分配内存）
 * ============================================================ */

function createFrameState(options, sampleRate) {
  const N = options.frameSize;
  // 高采样率时降采样一半再做自相关，显著降低计算量（对 f0 <= 2kHz 足够）
  const factor = sampleRate > 30000 ? 2 : 1;
  const pitchRate = sampleRate / factor;
  const pitchSamples = Math.floor(N / factor);
  const maxLag = Math.min(pitchSamples - 1, Math.ceil(pitchRate / options.minFrequency) + 2);
  const bins = (N >> 1) + 1;

  const window = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    // 周期性 Hann 窗
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  }

  /**
   * 色度另用更长的窗：44.1 kHz 下 4096 点只有 10.8 Hz/bin，
   * 低音区的小三度（B 123.5 Hz）与大三度（A# 116.5 Hz）差不到一个 bin，
   * 和弦会被系统性地判成大三和弦，调性随之判成大调。8192 点把分辨率提到 ~5 Hz。
   */
  const chromaSize = Math.max(8192, nextPow2(N * 2));
  const chromaWindow = new Float64Array(chromaSize);
  for (let i = 0; i < chromaSize; i++) {
    chromaWindow[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / chromaSize);
  }

  return {
    fftPlan: getFFTPlan(N),
    pitchPlan: getFFTPlan(nextPow2(pitchSamples * 2)),
    chromaSize,
    chromaPlan: getFFTPlan(chromaSize),
    chromaWindow,
    pitchRate,
    factor,
    pitchSamples,
    maxLag,
    pitchBuffer: new Float64Array(pitchSamples),
    acBuffer: new Float64Array(maxLag + 3),
    window,
    frameBuffer: new Float64Array(N),
    power: new Float32Array(bins),
    magnitude: new Float32Array(bins),
    prevMagnitude: new Float32Array(bins),
    chroma: new Float32Array(12),
    spectrum: new Float32Array(bins),
    hasPrev: false,
  };
}

/* ============================================================
 * 音高检测（自相关峰值 + 抛物线插值）
 * ============================================================ */

/** 取某个频率附近 ±2 个 bin 的最大功率，用来判断半频处是否真有能量 */
function peakPowerNear(power, centerBin) {
  const bin = Math.round(centerBin);
  const lo = Math.max(1, bin - 2);
  const hi = Math.min(power.length - 1, bin + 2);
  let best = 0;
  for (let i = lo; i <= hi; i++) {
    if (power[i] > best) best = power[i];
  }
  return best;
}

/**
 * 子八度（半频）检查，只在人声轨开启。
 * 男声二次谐波很强时，自相关在半个周期处也会出峰，直接采用会让同一个人
 * 在 A 段读成 132 Hz、B 段读成 264 Hz。这里看 f/2 处是否真有能量：有就折回去。
 */
function foldSubOctave(frequency, bestLag, peak, acBuffer, state, options) {
  const half = frequency / 2;
  if (half < Math.max(65, options.minFrequency)) return null;
  const doubleLag = Math.round(bestLag * 2);
  if (doubleLag + 1 >= acBuffer.length) return null;
  // 两倍周期处也得是个峰，否则半频只是噪声
  if (!(acBuffer[doubleLag] >= peak * 0.85)) return null;
  const power = state.power;
  if (!power) return null;
  const frameSize = options.frameSize || 4096;
  const binHz = (state.pitchRate * state.factor) / frameSize;
  // 半频处要有可观的基频能量，避免把真高音硬压下去
  const halfEnergy = peakPowerNear(power, half / binHz);
  const fundEnergy = peakPowerNear(power, frequency / binHz);
  if (!(halfEnergy >= fundEnergy * 0.2)) return null;
  return half;
}

function detectPitch(frame, options, state) {
  const { factor, pitchRate, pitchBuffer, pitchPlan, acBuffer, maxLag } = state;
  const n = pitchBuffer.length;

  // 去均值 + 降采样（成对平均，简单抗混叠）
  let mean = 0;
  for (let i = 0; i < n; i++) {
    const v = factor === 2 ? 0.5 * (frame[2 * i] + frame[2 * i + 1]) : frame[i];
    pitchBuffer[i] = v;
    mean += v;
  }
  mean /= n;

  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = pitchBuffer[i] - mean;
    pitchBuffer[i] = v;
    energy += v * v;
  }
  if (energy < 1e-9) return null;

  // 自相关：IFFT(|FFT(x)|^2)
  const size = pitchPlan.size;
  const re = pitchPlan.re;
  const im = pitchPlan.im;
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < n; i++) re[i] = pitchBuffer[i];
  fft(pitchPlan, false);
  for (let i = 0; i < size; i++) {
    const rr = re[i];
    const ii = im[i];
    re[i] = rr * rr + ii * ii;
    im[i] = 0;
  }
  fft(pitchPlan, true);

  const r0 = re[0];
  if (!(r0 > 0)) return null;

  const minLag = Math.max(2, Math.floor(pitchRate / options.maxFrequency));
  const lastLag = Math.min(maxLag, n - 2);
  if (lastLag <= minLag) return null;

  // 归一化自相关
  for (let lag = minLag; lag <= lastLag + 1 && lag < size; lag++) {
    acBuffer[lag] = re[lag] / r0;
  }

  let peakAc = 0;
  for (let lag = minLag; lag <= lastLag; lag++) {
    if (acBuffer[lag] > peakAc) peakAc = acBuffer[lag];
  }
  if (peakAc < 0.2) return null;

  // 优先取第一个足够高的局部峰，减少“低八度”错误
  const gate = peakAc * 0.85;
  let bestLag = -1;
  for (let lag = minLag + 1; lag < lastLag; lag++) {
    if (acBuffer[lag] >= acBuffer[lag - 1] && acBuffer[lag] > acBuffer[lag + 1] && acBuffer[lag] >= gate) {
      bestLag = lag;
      break;
    }
  }
  if (bestLag < 0) {
    // 兜底：取全局最大值
    for (let lag = minLag; lag <= lastLag; lag++) {
      if (acBuffer[lag] >= peakAc) {
        bestLag = lag;
        break;
      }
    }
  }
  if (bestLag < 0) return null;

  // 抛物线插值细化周期
  const y0 = acBuffer[bestLag - 1];
  const y1 = acBuffer[bestLag];
  const y2 = acBuffer[bestLag + 1];
  const denom = y0 - 2 * y1 + y2;
  const delta = Math.abs(denom) > EPS ? (0.5 * (y0 - y2)) / denom : 0;
  const lag = bestLag + Math.max(-0.5, Math.min(0.5, delta));
  let frequency = pitchRate / lag;

  // 人声轨额外做一次子八度修正（谱证据 + 两倍周期自相关）
  if (options.octaveFold) {
    const folded = foldSubOctave(frequency, bestLag, y1, acBuffer, state, options);
    if (folded) frequency = folded;
  }

  if (frequency < options.minFrequency || frequency > options.maxFrequency) return null;

  const clarity = clamp01(y1);
  const note = describeMidi(frequencyToMidi(frequency, options.a4));
  return {
    frequency,
    clarity,
    voiced: clarity >= options.pitchClarityThreshold,
    midi: note.midi,
    name: note.name,
    octave: note.octave,
    full: note.full,
    cents: note.cents,
  };
}

/* ============================================================
 * 音色评分与文字标签（启发式，用于粗粒度解读）
 * ============================================================ */

function computeTimbreScores(centroid, flatness, harmonicRatio, hasHarmonics) {
  // 亮度：以 100Hz~8kHz 为对数标尺
  const brightness = clamp01(Math.log2(Math.max(centroid, 50) / 100) / Math.log2(8000 / 100)) * 100;
  // 噪声感：频谱平坦度按对数标尺 1e-4~2e-2 映射到 0~100（实测多在 1e-4~1e-3，线性标尺会一直贴近 0）
  const NOISE_FLOOR = 1e-4;
  const NOISE_CEIL = 0.02;
  const noise =
    clamp01(
      (Math.log10(Math.max(flatness, NOISE_FLOOR)) - Math.log10(NOISE_FLOOR)) /
        (Math.log10(NOISE_CEIL) - Math.log10(NOISE_FLOOR)),
    ) * 100;
  // 谐波性：谐波能量占比
  const harmonicity = hasHarmonics ? clamp01(harmonicRatio) * 100 : null;
  return { brightness, noise, harmonicity };
}

function buildTimbreLabels(centroid, flatness, harmonicRatio, hasHarmonics) {
  let brightness;
  if (centroid < 700) brightness = '温暖暗淡';
  else if (centroid < 1600) brightness = '均衡自然';
  else if (centroid < 3200) brightness = '明亮清脆';
  else brightness = '尖锐通透';

  let noise;
  if (flatness < 0.01) noise = '纯净、噪声成分少';
  else if (flatness < 0.05) noise = '略带气声或噪声';
  else noise = '噪声感明显';

  let harmonicity = null;
  if (hasHarmonics) {
    if (harmonicRatio > 0.7) harmonicity = '谐波丰富、乐音感强';
    else if (harmonicRatio > 0.4) harmonicity = '谐波适中';
    else harmonicity = '噪声或打击感较强';
  }

  return { brightness, noise, harmonicity };
}

/* ============================================================
 * 单帧分析
 * ============================================================ */

/**
 * 分析一帧时域采样。
 * @param {Float32Array|Float64Array} frame 长度至少为 options.frameSize
 * @param {number} sampleRate
 * @param {object} options
 * @param {object} state createFrameState 的返回值
 * @param {boolean} doPitch 是否做音高检测
 * @param {boolean} includeSpectrum 是否输出归一化幅度谱（实时可视化用）
 * @returns {object} 帧级结果
 */
function analyzeFrame(frame, sampleRate, options, state, doPitch, includeSpectrum, chromaFrame) {
  const N = options.frameSize;
  const buf = state.frameBuffer;

  let mean = 0;
  let peak = 0;
  for (let i = 0; i < N; i++) {
    const v = frame[i];
    mean += v;
    const av = v < 0 ? -v : v;
    if (av > peak) peak = av;
  }
  mean /= N;

  let sumSq = 0;
  for (let i = 0; i < N; i++) {
    const v = frame[i] - mean;
    buf[i] = v;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / N);

  let zeroCrossings = 0;
  for (let i = 1; i < N; i++) {
    if ((buf[i] >= 0) !== (buf[i - 1] >= 0)) zeroCrossings++;
  }
  const zcr = zeroCrossings / (N - 1);

  // 加窗 + 频谱
  const plan = state.fftPlan;
  const re = plan.re;
  const im = plan.im;
  const win = state.window;
  for (let i = 0; i < N; i++) {
    re[i] = buf[i] * win[i];
    im[i] = 0;
  }
  fft(plan, false);

  const bins = (N >> 1) + 1;
  const binHz = sampleRate / N;
  const power = state.power;
  const magnitude = state.magnitude;
  let maxMag = 0;
  for (let i = 0; i < bins; i++) {
    const rr = re[i];
    const ii = im[i];
    const p = rr * rr + ii * ii;
    power[i] = p;
    const m = Math.sqrt(p);
    magnitude[i] = m;
    if (m > maxMag) maxMag = m;
  }

  // 频谱统计（跳过直流）
  const count = bins - 1;
  let total = 0;
  let weighted = 0;
  let logSum = 0;
  for (let i = 1; i < bins; i++) {
    const p = power[i];
    total += p;
    weighted += i * p;
    logSum += Math.log(p + 1e-20);
  }
  const centroidBin = total > 0 ? weighted / total : 0;
  const centroid = centroidBin * binHz;
  const flatness = total > 0 ? Math.exp(logSum / count) / (total / count + 1e-20) : 0;

  let varianceSum = 0;
  for (let i = 1; i < bins; i++) {
    const d = i - centroidBin;
    varianceSum += power[i] * d * d;
  }
  const bandwidth = total > 0 ? Math.sqrt(varianceSum / total) * binHz : 0;

  let accum = 0;
  let rolloffBin = bins - 1;
  const rolloffTarget = total * 0.85;
  for (let i = 1; i < bins; i++) {
    accum += power[i];
    if (accum >= rolloffTarget) {
      rolloffBin = i;
      break;
    }
  }
  const rolloff = rolloffBin * binHz;

  // 低/中/高频能量占比（用于乐器推测）
  let lowEnergy = 0;
  let midEnergy = 0;
  let highEnergy = 0;
  for (let i = 1; i < bins; i++) {
    const f = i * binHz;
    const p = power[i];
    if (f < 250) lowEnergy += p;
    else if (f < 2000) midEnergy += p;
    else highEnergy += p;
  }
  const bandTotal = lowEnergy + midEnergy + highEnergy;
  const lowRatio = bandTotal > 0 ? lowEnergy / bandTotal : 0;
  const midRatio = bandTotal > 0 ? midEnergy / bandTotal : 0;
  const highRatio = bandTotal > 0 ? highEnergy / bandTotal : 0;

  // 频谱通量
  let flux = 0;
  if (state.hasPrev) {
    for (let i = 0; i < bins; i++) {
      const d = magnitude[i] - state.prevMagnitude[i];
      flux += d * d;
    }
    flux = Math.sqrt(flux) / bins;
  }
  state.prevMagnitude.set(magnitude);
  state.hasPrev = true;

  // 色度向量（chroma）：65Hz~5kHz 的能量按音级归并
  const chroma = state.chroma;
  chroma.fill(0);
  const chromaMaxFreq = Math.min(5000, sampleRate / 2);
  let chromaTotal = 0;
  const longView = chromaFrame && chromaFrame.length >= state.chromaSize ? chromaFrame : null;
  if (longView) {
    // 长窗版本：分辨率够分开低音区的小三度与大三度
    const plan = state.chromaPlan;
    const size = state.chromaSize;
    const win = state.chromaWindow;
    for (let i = 0; i < size; i++) {
      plan.re[i] = longView[i] * win[i];
      plan.im[i] = 0;
    }
    fft(plan, false);
    const longBinHz = sampleRate / size;
    const lastBin = Math.min((size >> 1) - 1, Math.floor(chromaMaxFreq / longBinHz));
    for (let i = Math.max(1, Math.ceil(65 / longBinHz)); i <= lastBin; i++) {
      const p = plan.re[i] * plan.re[i] + plan.im[i] * plan.im[i];
      chromaTotal += p;
      const midi = 69 + 12 * Math.log2((i * longBinHz) / options.a4);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += p;
    }
  } else {
    for (let i = 1; i < bins; i++) {
      const f = i * binHz;
      if (f < 65) continue;
      if (f > chromaMaxFreq) break;
      const p = power[i];
      chromaTotal += p;
      const midi = 69 + 12 * Math.log2(f / options.a4);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += p;
    }
  }
  if (chromaTotal > 0) {
    for (let i = 0; i < 12; i++) chroma[i] /= chromaTotal;
  }

  // 音高
  let pitch = null;
  if (doPitch && rms >= options.silenceRms) {
    pitch = detectPitch(buf, options, state);
  }

  // 谐波结构（依赖音高）
  let harmonicRatio = 0;
  let oddEvenRatio = 1;
  let harmonicCount = 0;
  let hasHarmonics = false;
  if (pitch && pitch.voiced) {
    const f0 = pitch.frequency;
    const nyquist = sampleRate / 2;
    const maxK = Math.min(80, Math.floor(Math.min(10000, nyquist * 0.98) / f0));
    if (maxK >= 1) {
      const energies = new Float64Array(maxK + 1);
      let harmonicEnergy = 0;
      let oddEnergy = 0;
      let evenEnergy = 0;
      for (let k = 1; k <= maxK; k++) {
        const centerBin = (k * f0) / binHz;
        const radius = Math.max(1, Math.round(centerBin * 0.02));
        const lo = Math.max(1, Math.round(centerBin) - radius);
        const hi = Math.min(bins - 1, Math.round(centerBin) + radius);
        let e = 0;
        for (let b = lo; b <= hi; b++) e += power[b];
        energies[k] = e;
        harmonicEnergy += e;
        if (k & 1) oddEnergy += e;
        else evenEnergy += e;
      }

      let bandTotal = 0;
      const hiHz = Math.min(10000, nyquist);
      for (let i = 1; i < bins; i++) {
        const f = i * binHz;
        if (f < 50) continue;
        if (f > hiHz) break;
        bandTotal += power[i];
      }

      if (bandTotal > 0) harmonicRatio = Math.min(1, harmonicEnergy / bandTotal);
      oddEvenRatio = evenEnergy > EPS ? oddEnergy / evenEnergy : oddEnergy > 0 ? 10 : 1;
      oddEvenRatio = Math.min(oddEvenRatio, 10);

      let maxEnergy = 0;
      for (let k = 1; k <= maxK; k++) if (energies[k] > maxEnergy) maxEnergy = energies[k];
      if (maxEnergy > 0) {
        for (let k = 1; k <= maxK; k++) if (energies[k] >= maxEnergy * 0.03) harmonicCount++;
      }
      hasHarmonics = true;
    }
  }

  const timbre = {
    centroid,
    centroidNorm: centroid / (sampleRate / 2),
    rolloff,
    rolloffNorm: rolloff / (sampleRate / 2),
    flatness,
    flux,
    bandwidth,
    zcr,
    lowRatio,
    midRatio,
    highRatio,
    harmonicRatio,
    oddEvenRatio,
    harmonicCount,
    scores: computeTimbreScores(centroid, flatness, harmonicRatio, hasHarmonics),
  };

  const result = {
    rms,
    peak,
    zcr,
    pitch,
    timbre,
    chroma: Float32Array.from(chroma),
    spectrum: null,
  };

  if (includeSpectrum) {
    const scale = maxMag > 0 ? 1 / maxMag : 0;
    for (let i = 0; i < bins; i++) state.spectrum[i] = magnitude[i] * scale;
    result.spectrum = state.spectrum; // 复用缓冲区：请在使用后立即消费
  }

  return result;
}

/* ============================================================
 * 调性估计（Krumhansl-Schmuckler）
 * ============================================================ */

function pearson(x, y) {
  const n = x.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;

  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  return den > EPS ? num / den : 0;
}

/**
 * 由 12 维色度向量估计调性。
 * @param {ArrayLike<number>} chroma 长度 12，顺序为 C, C#, D, ...
 * @returns {{tonic:string, mode:'major'|'minor', name:string, score:number, confidence:number, candidates:Array}|null}
 *   score 为最佳候选的相关系数；confidence 综合拟合度、与次佳的差距和主音突出程度（0~1）。
 */
export function estimateKey(chroma) {
  let total = 0;
  let maxChroma = 0;
  for (let i = 0; i < 12; i++) {
    const value = chroma[i] || 0;
    total += value;
    if (value > maxChroma) maxChroma = value;
  }
  if (!(total > 0)) return null;

  const rotated = new Float64Array(12);
  const candidates = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (let i = 0; i < 12; i++) rotated[i] = chroma[(tonic + i) % 12] || 0;
    candidates.push({ tonic, mode: 'major', score: pearson(rotated, MAJOR_PROFILE) });
    candidates.push({ tonic, mode: 'minor', score: pearson(rotated, MINOR_PROFILE) });
  }
  candidates.sort((a, b) => b.score - a.score);

  const best = candidates[0];
  const second = candidates[1];
  // 只看与次佳的差距会让关系大小调（如 D 小调 / F 大调）的置信度接近 0；
  // 这里同时考虑最佳轮廓的拟合度与主音在色度中的突出程度。
  const fit = clamp01(best.score);
  const margin = clamp01((best.score - second.score) / 0.2);
  const tonicSalience = maxChroma > 0 ? clamp01((chroma[best.tonic] || 0) / maxChroma) : 0;
  const confidence = clamp01(0.5 * fit + 0.3 * margin + 0.2 * tonicSalience);

  const format = (c) => ({
    tonic: NOTE_NAMES[c.tonic],
    mode: c.mode,
    name: `${NOTE_NAMES[c.tonic]} ${c.mode === 'major' ? '大调' : '小调'}`,
    score: c.score,
  });

  return {
    ...format(best),
    confidence,
    candidates: candidates.slice(0, 3).map(format),
  };
}

/* ============================================================
 * 旋律 / 和声 / 节奏 / 力度走向
 * ============================================================ */

const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];
const DEGREE_MAJOR = ['I', 'bII', 'II', 'bIII', 'III', 'IV', '#IV', 'V', 'bVI', 'VI', 'bVII', 'VII'];
const DEGREE_MINOR = ['I', 'bII', 'II', 'III', '#III', 'IV', '#IV', 'V', 'VI', '#VI', 'VII', '#VII'];

function meanOf(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function stdOf(values, mean) {
  if (!values.length) return 0;
  const m = mean === undefined ? meanOf(values) : mean;
  let sum = 0;
  for (const value of values) {
    const diff = value - m;
    sum += diff * diff;
  }
  return Math.sqrt(sum / values.length);
}

/**
 * 从逐帧音高切分音符事件，并统计旋律走向（轮廓、音程、密度）。
 */
function buildMelody(frames, sampleRate, hopSize, duration) {
  const dt = hopSize / sampleRate;
  const events = [];
  let current = null;
  let pendingMidi = null;
  let pendingCount = 0;

  const finishNote = () => {
    if (!current) return;
    const noteDuration = Math.max(dt, current.lastTime - current.start + dt);
    if (noteDuration >= 0.08) {
      events.push({ midi: current.midi, start: current.start, lastTime: current.lastTime, duration: noteDuration });
    }
    current = null;
  };

  for (const frame of frames) {
    const pitch = frame.pitch;
    if (!pitch || !pitch.voiced) {
      finishNote();
      pendingMidi = null;
      pendingCount = 0;
      continue;
    }

    if (!current) {
      current = { midi: pitch.midi, start: frame.time, lastTime: frame.time };
      pendingMidi = null;
      pendingCount = 0;
      continue;
    }

    if (pitch.midi === current.midi) {
      current.lastTime = frame.time;
      pendingMidi = null;
      pendingCount = 0;
      continue;
    }

    // 连续两帧确认音高变化，抑制颤音或单帧毛刺拆音
    if (pendingMidi === pitch.midi) pendingCount++;
    else {
      pendingMidi = pitch.midi;
      pendingCount = 1;
    }

    if (pendingCount >= 2) {
      finishNote();
      current = { midi: pitch.midi, start: frame.time, lastTime: frame.time };
      pendingMidi = null;
      pendingCount = 0;
    } else {
      current.lastTime = frame.time;
    }
  }
  finishNote();

  const notes = events.map((event) => ({
    start: event.start,
    end: event.lastTime + dt,
    duration: event.duration,
    midi: event.midi,
    note: describeMidi(event.midi).full,
  }));

  // 音程（超过 1.2 秒的休止不视为旋律音程）
  const intervalValues = [];
  for (let i = 0; i < notes.length - 1; i++) {
    const gap = notes[i + 1].start - notes[i].end;
    if (gap > 1.2) continue;
    intervalValues.push(notes[i + 1].midi - notes[i].midi);
  }

  let absSum = 0;
  let upward = 0;
  let downward = 0;
  let repeated = 0;
  let stepCount = 0;
  let leapCount = 0;
  const buckets = [
    { label: '同音', count: 0, match: (abs) => abs === 0 },
    { label: '级进 1–2', count: 0, match: (abs) => abs >= 1 && abs <= 2 },
    { label: '小跳 3–4', count: 0, match: (abs) => abs >= 3 && abs <= 4 },
    { label: '大跳 5–7', count: 0, match: (abs) => abs >= 5 && abs <= 7 },
    { label: '远跳 8+', count: 0, match: (abs) => abs >= 8 },
  ];

  for (const interval of intervalValues) {
    const abs = Math.abs(interval);
    absSum += abs;
    if (interval > 0) upward++;
    else if (interval < 0) downward++;
    else repeated++;
    if (abs >= 1 && abs <= 2) stepCount++;
    if (abs >= 5) leapCount++;
    for (const bucket of buckets) {
      if (bucket.match(abs)) {
        bucket.count++;
        break;
      }
    }
  }

  const intervalTotal = intervalValues.length;
  const histogram = buckets.map((bucket) => ({
    label: bucket.label,
    count: bucket.count,
    ratio: intervalTotal ? bucket.count / intervalTotal : 0,
  }));

  // 旋律轮廓：首尾 25% 的平均音高差 + 线性回归斜率
  let direction = '平稳';
  let changeSemitones = 0;
  let slopeSemitonesPerSecond = 0;
  if (notes.length >= 2) {
    const t0 = notes[0].start;
    let n = 0;
    let sumX = 0;
    let sumY = 0;
    let sumXY = 0;
    let sumXX = 0;
    for (const note of notes) {
      const x = note.start - t0;
      n++;
      sumX += x;
      sumY += note.midi;
      sumXY += x * note.midi;
      sumXX += x * x;
    }
    const denom = n * sumXX - sumX * sumX;
    slopeSemitonesPerSecond = denom > EPS ? (n * sumXY - sumX * sumY) / denom : 0;

    const headCount = Math.max(1, Math.round(notes.length * 0.25));
    const headAvg = meanOf(notes.slice(0, headCount).map((note) => note.midi));
    const tailAvg = meanOf(notes.slice(-headCount).map((note) => note.midi));
    changeSemitones = tailAvg - headAvg;
    if (changeSemitones >= 1) direction = '上行';
    else if (changeSemitones <= -1) direction = '下行';
  }

  const midis = notes.map((note) => note.midi);
  const lowest = midis.length ? Math.min(...midis) : null;
  const highest = midis.length ? Math.max(...midis) : null;

  return {
    notes,
    noteCount: notes.length,
    notesPerSecond: duration > 0 ? notes.length / duration : 0,
    averageNoteDuration: notes.length ? meanOf(notes.map((note) => note.duration)) : 0,
    contour: { direction, changeSemitones, slopeSemitonesPerSecond },
    intervals: {
      count: intervalTotal,
      meanAbsSemitones: intervalTotal ? absSum / intervalTotal : 0,
      stepRatio: intervalTotal ? stepCount / intervalTotal : 0,
      leapRatio: intervalTotal ? leapCount / intervalTotal : 0,
      repeatRatio: intervalTotal ? repeated / intervalTotal : 0,
      upwardRatio: intervalTotal ? upward / intervalTotal : 0,
      histogram,
    },
    range:
      lowest !== null
        ? { low: describeMidi(lowest).full, high: describeMidi(highest).full, semitones: highest - lowest }
        : null,
  };
}

/** 用 12 维色度向量匹配大三/小三和弦，返回最佳匹配或 null */
function detectChordFromChroma(chroma) {
  let best = null;
  for (let root = 0; root < 12; root++) {
    const majorScore = chroma[root] + chroma[(root + 4) % 12] + chroma[(root + 7) % 12];
    const minorScore = chroma[root] + chroma[(root + 3) % 12] + chroma[(root + 7) % 12];
    if (!best || majorScore > best.score) best = { root, quality: 'major', score: majorScore };
    if (minorScore > best.score) best = { root, quality: 'minor', score: minorScore };
  }
  if (!best || best.score < 0.5) return null;

  // 要求根音、三音、五音都有实际能量，避免把单音旋律的谐波误判为和弦
  const third = chroma[(best.root + (best.quality === 'major' ? 4 : 3)) % 12];
  const fifth = chroma[(best.root + 7) % 12];
  const rootEnergy = chroma[best.root];
  if (rootEnergy < 0.1 || third < 0.06 || fifth < 0.05) return null;

  return best;
}

/** 根据调性把和弦根音映射为罗马数字 */
function romanForChord(root, quality, key) {
  if (!key) return { roman: null, diatonic: null };
  const tonicPc = NOTE_NAMES.indexOf(key.tonic);
  const offset = (((root - tonicPc) % 12) + 12) % 12;
  const degrees = key.mode === 'major' ? DEGREE_MAJOR : DEGREE_MINOR;
  const scale = key.mode === 'major' ? MAJOR_SCALE : MINOR_SCALE;
  const scalePcs = new Set(scale.map((step) => (step + tonicPc) % 12));
  let roman = degrees[offset];
  if (quality === 'minor') roman = roman.toLowerCase();
  return { roman, diatonic: scalePcs.has(((root % 12) + 12) % 12) };
}

/**
 * 调式自检：色度轮廓给出的调式与和弦层给出的主和弦三音不一致时，以和弦为准。
 *
 * 判据只有一条、没有可调参数：以主音为根的和弦里，大三度时值多还是小三度时值多，
 * 过半的那一侧就是调式。主和弦是“这首歌围绕谁、落在哪”的直接证据，
 * 比 12 维色度轮廓更硬——大小调轮廓在关系调上本来就接近，选错时会与自己的
 * 和声进行打架（例如判成 G# 大调，进行里却写满了 i、bIII、bVI）。
 *
 * 适用范围只有“主音对、调式错”。主音本身判错（例如把 A 小调读成 C 大调）时，
 * 以该主音为根的和弦根本不存在，这里拿不到证据，不会改判——那是另一条判据的事。
 */
function reconcileKeyMode(key, segments) {
  if (!key || !segments || !segments.length) return { key, evidence: null };
  const tonicPc = NOTE_NAMES.indexOf(key.tonic);
  if (tonicPc < 0) return { key, evidence: null };
  let majorSec = 0;
  let minorSec = 0;
  for (const item of segments) {
    if (((item.root % 12) + 12) % 12 !== tonicPc) continue;
    const seconds = item.end - item.start;
    if (item.quality === 'minor') minorSec += seconds;
    else majorSec += seconds;
  }
  const total = majorSec + minorSec;
  if (!(total > 0)) return { key, evidence: null };
  const evidence = {
    tonicMajorSec: Math.round(majorSec * 100) / 100,
    tonicMinorSec: Math.round(minorSec * 100) / 100,
    chromaMode: key.mode,
  };
  const impliedMode = minorSec > majorSec ? 'minor' : 'major';
  if (impliedMode === key.mode) return { key: { ...key, evidence }, evidence };
  return {
    key: {
      ...key,
      mode: impliedMode,
      name: `${key.tonic} ${impliedMode === 'major' ? '大调' : '小调'}`,
      modeAdjusted: true,
      evidence,
    },
    evidence,
  };
}

/**
 * 逐帧估计和弦，平滑后合并为和弦段，并统计常见进行与调内比例。
 */
function buildHarmony(frames, key, options, sampleRate, hopSize, duration) {
  const n = frames.length;
  const dt = hopSize / sampleRate;
  const raw = new Int16Array(n).fill(-1);
  const rawScore = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const frame = frames[i];
    if (frame.rms < options.silenceRms) continue;
    const chord = detectChordFromChroma(frame.chroma);
    if (!chord) continue;
    raw[i] = chord.root * 2 + (chord.quality === 'minor' ? 1 : 0);
    rawScore[i] = chord.score;
  }

  // 5 帧众数平滑，抑制和弦抖动
  const smoothed = new Int16Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const counts = new Map();
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      const value = raw[j];
      if (value < 0) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    let bestValue = -1;
    let bestCount = 0;
    for (const [value, count] of counts) {
      if (count > bestCount) {
        bestCount = count;
        bestValue = value;
      }
    }
    smoothed[i] = bestCount >= 2 ? bestValue : -1;
  }

  // 合并连续相同和弦
  const segments = [];
  let segment = null;
  for (let i = 0; i < n; i++) {
    const value = smoothed[i];
    if (value < 0) {
      if (segment) {
        segments.push(segment);
        segment = null;
      }
      continue;
    }
    const root = value >> 1;
    const quality = value & 1 ? 'minor' : 'major';
    if (segment && segment.root === root && segment.quality === quality) {
      segment.end = frames[i].time + dt;
      segment.frames++;
      segment.scoreSum += rawScore[i];
    } else {
      if (segment) segments.push(segment);
      segment = {
        root,
        quality,
        start: frames[i].time,
        end: frames[i].time + dt,
        frames: 1,
        scoreSum: rawScore[i],
      };
    }
  }
  if (segment) segments.push(segment);

  // 过滤过短片段（少于 2 帧或短于 0.15 秒）
  const kept = segments.filter((item) => item.frames >= 2 && item.end - item.start >= 0.15);

  // 调式以主和弦三音为准，色度轮廓只作参考（见 reconcileKeyMode）
  const reconciled = reconcileKeyMode(key, kept);
  const chordKey = reconciled.key;

  let totalDuration = 0;
  let majorDuration = 0;
  let minorDuration = 0;
  let diatonicDuration = 0;

  const chords = kept.map((item) => {
    const chordDuration = item.end - item.start;
    const { roman, diatonic } = romanForChord(item.root, item.quality, chordKey);
    totalDuration += chordDuration;
    if (item.quality === 'major') majorDuration += chordDuration;
    else minorDuration += chordDuration;
    if (diatonic) diatonicDuration += chordDuration;
    return {
      start: item.start,
      end: item.end,
      duration: chordDuration,
      root: item.root,
      quality: item.quality,
      symbol: NOTE_NAMES[item.root] + (item.quality === 'minor' ? 'm' : ''),
      roman,
      diatonic,
      confidence: item.frames > 0 ? item.scoreSum / item.frames : 0,
    };
  });

  const bySymbol = new Map();
  for (const chord of chords) {
    const entry = bySymbol.get(chord.symbol);
    if (entry) {
      entry.duration += chord.duration;
      entry.count++;
    } else {
      bySymbol.set(chord.symbol, {
        symbol: chord.symbol,
        roman: chord.roman,
        quality: chord.quality,
        duration: chord.duration,
        count: 1,
      });
    }
  }
  const topChords = Array.from(bySymbol.values())
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 8)
    .map((chord) => ({
      ...chord,
      ratio: totalDuration > 0 ? chord.duration / totalDuration : 0,
    }));

  const progression = [];
  for (const chord of chords) {
    const label = chord.roman || chord.symbol;
    if (!progression.length || progression[progression.length - 1] !== label) {
      progression.push(label);
    }
  }

  const transitionMap = new Map();
  for (let i = 0; i < chords.length - 1; i++) {
    const from = chords[i].roman || chords[i].symbol;
    const to = chords[i + 1].roman || chords[i + 1].symbol;
    if (from === to) continue;
    const keyName = `${from}→${to}`;
    const entry = transitionMap.get(keyName);
    if (entry) entry.count++;
    else transitionMap.set(keyName, { from, to, count: 1 });
  }
  const transitions = Array.from(transitionMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  // 调外音能量占比（变化音程度）
  let chromaticRatio = null;
  if (chordKey) {
    const tonicPc = NOTE_NAMES.indexOf(chordKey.tonic);
    const scale = chordKey.mode === 'major' ? MAJOR_SCALE : MINOR_SCALE;
    const scaleSet = new Set(scale.map((step) => (step + tonicPc) % 12));
    let outside = 0;
    let total = 0;
    for (const frame of frames) {
      if (frame.rms < options.silenceRms) continue;
      for (let pc = 0; pc < 12; pc++) {
        const value = frame.chroma[pc];
        total += value;
        if (!scaleSet.has(pc)) outside += value;
      }
    }
    if (total > 0) chromaticRatio = outside / total;
  }

  return {
    chords,
    progression,
    topChords,
    transitions,
    // 和声层自己校准过的调性：调用方要用它替换色度估计，两处不能各说一套
    key: chordKey,
    majorTriadRatio: totalDuration > 0 ? majorDuration / totalDuration : 0,
    minorTriadRatio: totalDuration > 0 ? minorDuration / totalDuration : 0,
    diatonicRatio: totalDuration > 0 ? diatonicDuration / totalDuration : 0,
    chromaticRatio,
    changeRatePerMinute: duration > 0 ? Math.max(0, chords.length - 1) / (duration / 60) : 0,
    averageChordDuration: chords.length ? totalDuration / chords.length : 0,
  };
}

/**
 * 基于频谱通量做起音检测，并用自相关估计速度（BPM）。
 */
function buildRhythm(frames, sampleRate, hopSize, duration) {
  const n = frames.length;
  const fps = sampleRate / hopSize;
  const empty = {
    bpm: null,
    bpmConfidence: 0,
    tempoLabel: '未知',
    onsetRate: 0,
    onsetCount: 0,
    regularity: 0,
  };
  if (n < 8) return empty;

  const flux = new Float32Array(n);
  for (let i = 0; i < n; i++) flux[i] = frames[i].timbre.flux;

  // 去掉局部均值，得到起音强度包络
  const onsetEnv = new Float32Array(n);
  const win = Math.max(2, Math.round(fps * 0.75));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j++) {
      sum += flux[j];
      count++;
    }
    onsetEnv[i] = Math.max(0, flux[i] - sum / count);
  }

  const envMean = meanOf(onsetEnv);
  const envStd = stdOf(onsetEnv, envMean);
  const threshold = envMean + envStd * 0.6;

  const onsets = [];
  let lastOnsetTime = -Infinity;
  for (let i = 1; i < n - 1; i++) {
    if (
      onsetEnv[i] >= threshold &&
      onsetEnv[i] >= onsetEnv[i - 1] &&
      onsetEnv[i] > onsetEnv[i + 1] &&
      frames[i].time - lastOnsetTime >= 0.1
    ) {
      onsets.push(frames[i].time);
      lastOnsetTime = frames[i].time;
    }
  }

  // 起音包络自相关 + 接近 100BPM 的弱先验，估计节拍周期
  const minLag = Math.max(2, Math.round((60 * fps) / 200));
  const maxLag = Math.min(Math.floor(n / 2), Math.round((60 * fps) / 50));
  const lagScores = new Map();
  let bestLag = 0;
  let bestScore = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i + lag < n; i++) {
      sum += onsetEnv[i] * onsetEnv[i + lag];
      count++;
    }
    const rawScore = count > 0 ? sum / count : 0;
    const bpmCandidate = (60 * fps) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpmCandidate / 100) / 0.8) ** 2);
    const weighted = rawScore * (0.45 + 0.55 * prior);
    lagScores.set(lag, weighted);
    if (weighted > bestScore) {
      bestScore = weighted;
      bestLag = lag;
    }
  }

  let bpm = null;
  let bpmConfidence = 0;
  if (bestLag > 0 && onsets.length >= 6) {
    const prev = lagScores.get(bestLag - 1);
    const next = lagScores.get(bestLag + 1);
    const y0 = prev === undefined ? bestScore : prev;
    const y2 = next === undefined ? bestScore : next;
    const denom = y0 - 2 * bestScore + y2;
    const delta = Math.abs(denom) > EPS ? (0.5 * (y0 - y2)) / denom : 0;
    const refinedLag = bestLag + Math.max(-0.5, Math.min(0.5, delta));
    const candidate = (60 * fps) / refinedLag;
    if (candidate >= 40 && candidate <= 220) bpm = candidate;

    let sum = 0;
    for (const score of lagScores.values()) sum += score;
    const avg = sum / Math.max(1, lagScores.size);
    bpmConfidence = bestScore > 0 ? clamp01(((bestScore - avg) / bestScore) * 1.5) : 0;
  }

  // 起音间隔的规整度
  let regularity = 0;
  if (onsets.length >= 3) {
    const iois = [];
    for (let i = 1; i < onsets.length; i++) iois.push(onsets[i] - onsets[i - 1]);
    const sorted = iois.slice().sort((a, b) => a - b);
    const median = percentile(sorted, 0.5);
    let deviation = 0;
    for (const ioi of iois) deviation += Math.abs(ioi - median);
    const mad = deviation / iois.length;
    regularity = median > 0 ? clamp01(1 - mad / median) : 0;
  }

  let tempoLabel = '未知';
  if (bpm) {
    if (bpm < 80) tempoLabel = '慢速';
    else if (bpm < 110) tempoLabel = '中速';
    else if (bpm < 140) tempoLabel = '中快';
    else tempoLabel = '快速';
  }

  return {
    bpm,
    bpmConfidence,
    tempoLabel,
    onsetRate: duration > 0 ? onsets.length / duration : 0,
    onsetCount: onsets.length,
    regularity,
  };
}

/** 力度走向：首尾 20% 的 dB 差与波动幅度 */
function buildDynamics(frames) {
  const values = frames.map((frame) => toDb(frame.rms)).filter((value) => value > -70);
  if (values.length < 4) {
    return { trendDb: 0, trendLabel: '平稳', variabilityDb: 0 };
  }
  const headCount = Math.max(1, Math.round(values.length * 0.2));
  const head = meanOf(values.slice(0, headCount));
  const tail = meanOf(values.slice(-headCount));
  const trendDb = tail - head;
  const mean = meanOf(values);
  return {
    trendDb,
    trendLabel: trendDb > 1.5 ? '渐强' : trendDb < -1.5 ? '渐弱' : '平稳',
    variabilityDb: stdOf(values, mean),
  };
}

/**
 * 织体连贯度：主乐器（总时长占比最高）最长的一次连续演奏 / 全程时长。
 * 换器越少，听感越连贯；纯音乐靠它区分“一贯弦乐”和“每 10 秒换一种音色”。
 */
function estimateTextureCoherence(instrumentTimeline, duration) {
  if (!Array.isArray(instrumentTimeline) || !instrumentTimeline.length || !(duration > 0)) return null;
  const totals = new Map();
  for (const segment of instrumentTimeline) {
    if (!segment || !segment.primary) continue;
    totals.set(segment.primary, (totals.get(segment.primary) || 0) + Math.max(0, segment.end - segment.start));
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const primary = ranked[0][0];
  let longestRun = 0;
  for (const segment of instrumentTimeline) {
    if (!segment || segment.primary !== primary) continue;
    longestRun = Math.max(longestRun, Math.max(0, segment.end - segment.start));
  }
  return clamp01(longestRun / duration);
}

/**
 * 情感推断：把调式、和声、节奏、音色、力度映射为
 * 愉悦度 / 唤醒度 / 紧张度 / 温暖度 四个维度，并给出倾向标签。
 * 属于启发式估计，不代表听者的真实感受。
 */
function buildEmotion({
  key,
  timbre,
  melody,
  harmony,
  rhythm,
  dynamics,
  loudness,
  instrumentTimeline,
  duration,
}) {
  const brightness = timbre.scores.brightness == null ? 45 : timbre.scores.brightness;
  const noise = timbre.scores.noise == null ? 10 : timbre.scores.noise;
  const harmonicity = timbre.scores.harmonicity == null ? 55 : timbre.scores.harmonicity;

  const majorRatio = harmony.majorTriadRatio || 0;
  const minorRatio = harmony.minorTriadRatio || 0;
  const hasChords = harmony.chords.length > 0;
  const chromaticRatio = harmony.chromaticRatio == null ? 0.08 : harmony.chromaticRatio;
  const nonDiatonic = hasChords ? 1 - harmony.diatonicRatio : 0;
  const changeRate = harmony.changeRatePerMinute || 0;

  const bpm = rhythm.bpm || 100;
  const onsetRate = rhythm.onsetRate || 0;
  const rmsDb = loudness.rmsDb;
  const dynamicRange = loudness.dynamicRangeDb;
  const variability = dynamics.variabilityDb;
  const leapRatio = melody.intervals.leapRatio;
  const direction = melody.contour.direction;
  const pitchRange = melody.range ? melody.range.semitones : 0;
  const coherence = estimateTextureCoherence(instrumentTimeline, duration);

  let valence = 50;
  if (key) valence += key.mode === 'major' ? 15 : -13;
  valence += (majorRatio - minorRatio) * 12;
  valence += (brightness - 40) * 0.16;
  valence -= chromaticRatio * 55;
  valence += Math.max(-1, Math.min(1, (bpm - 95) / 45)) * 4;
  // 旋律方向只是弱线索，且“上行/下行”是二值的，权重要小，避免盖过亮度等连续特征
  valence += direction === '上行' ? 1 : direction === '下行' ? -1 : 0;
  // 织体连贯度：主乐器换得少更正向
  if (coherence != null) valence += (coherence - 0.5) * 8;

  let arousal = 25;
  arousal += clamp01((bpm - 65) / 80) * 30;
  arousal += clamp01(onsetRate / 5) * 18;
  arousal += clamp01((rmsDb + 32) / 24) * 12;
  arousal += clamp01(dynamicRange / 18) * 8;
  arousal += clamp01(brightness / 100) * 7;
  arousal += clamp01(pitchRange / 30) * 5;

  let tension = 8;
  tension += clamp01(chromaticRatio / 0.3) * 30;
  tension += clamp01(nonDiatonic) * 18;
  tension += clamp01((changeRate - 3) / 18) * 12;
  tension += clamp01(variability / 12) * 10;
  tension += clamp01(leapRatio / 0.5) * 8;
  tension += clamp01(noise / 60) * 6;
  // 小调占比只在 valence 里计一次，避免同一量在 tension 上反向抵消

  let warmth = 26;
  // 听感义的“暖”偏向明亮、通透、连绵，而不是频谱工程义的高频衰减
  warmth += brightness * 0.3;
  warmth += (100 - noise) * 0.1;
  warmth += harmonicity * 0.16;
  warmth += (100 - clamp01((bpm - 60) / 90) * 100) * 0.07;
  warmth += majorRatio * 6;
  if (coherence != null) warmth += coherence * 6;

  valence = Math.round(clamp01(valence / 100) * 100);
  arousal = Math.round(clamp01(arousal / 100) * 100);
  tension = Math.round(clamp01(tension / 100) * 100);
  warmth = Math.round(clamp01(warmth / 100) * 100);

  const archetypes = [
    { name: '欢快明亮', score: valence * 0.55 + arousal * 0.35 - tension * 0.15 },
    { name: '温柔抒情', score: valence * 0.3 + warmth * 0.42 + (100 - arousal) * 0.28 - tension * 0.08 },
    { name: '忧郁感伤', score: (100 - valence) * 0.7 + (100 - arousal) * 0.22 + tension * 0.08 },
    { name: '紧张激烈', score: tension * 0.5 + arousal * 0.38 + (100 - valence) * 0.12 },
    { name: '平静安宁', score: (100 - arousal) * 0.55 + (100 - tension) * 0.25 + warmth * 0.1 },
    { name: '神秘梦幻', score: tension * 0.32 + (100 - arousal) * 0.28 + (100 - warmth) * 0.22 + (100 - brightness) * 0.18 },
  ];
  const labels = archetypes
    .map((item) => ({ name: item.name, score: Math.round(clamp01(item.score / 100) * 100) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  // 头名与次名的差距太小时给出不确定性，避免只报一个 primary 掩盖摇摆地带
  const margin = labels.length > 1 ? labels[0].score - labels[1].score : 100;
  const ambiguous = margin < 8;

  const parts = [`整体听感偏向「${labels[0].name}」`];
  if (ambiguous && labels[1]) parts.push(`与「${labels[1].name}」难分（相差 ${margin} 分）`);
  if (key) parts.push(key.name);
  if (rhythm.bpm) parts.push(`${rhythm.tempoLabel}，约 ${Math.round(rhythm.bpm)} BPM`);
  if (timbre.labels && timbre.labels.brightness) parts.push(`音色${timbre.labels.brightness}`);
  if (melody.noteCount > 0) {
    parts.push(`旋律${melody.contour.direction}${melody.intervals.leapRatio > 0.35 ? '、跳进较多' : '、以级进为主'}`);
  }
  if (harmony.topChords.length) {
    const top = harmony.topChords[0];
    parts.push(`和声以 ${top.roman || top.symbol} 为常见落点`);
  }
  if (hasChords) {
    parts.push(harmony.diatonicRatio > 0.65 ? '调性感较稳定' : '含较多离调或变化音');
  }

  return {
    dimensions: { valence, arousal, tension, warmth },
    labels,
    primary: labels[0].name,
    runnerUp: labels[1] ? { name: labels[1].name, score: labels[1].score } : null,
    margin,
    ambiguous,
    summary: `${parts.join('，')}。`,
  };
}

/**
 * 用指定的乐器时间线重算情感。
 * analyze-core 拿到 AST 时间线后会覆盖 analysis.instrumentTimeline，
 * 这里让情感里的织体连贯度跟着用最终数据，而不是最初的 JS 启发式结果。
 */
export function rebuildEmotion(analysis, instrumentTimeline = analysis.instrumentTimeline) {
  if (!analysis) return null;
  return buildEmotion({
    key: analysis.key,
    timbre: analysis.timbre,
    melody: analysis.melody,
    harmony: analysis.harmony,
    rhythm: analysis.rhythm,
    dynamics: analysis.dynamics,
    loudness: analysis.loudness,
    instrumentTimeline,
    duration: analysis.duration,
  });
}

/* ============================================================
 * 频谱走势曲线（分段质心 / 高频能量）
 * ============================================================ */

const CURVE_SIGNATURE_POINTS = 16;

/** 曲线趋势标签 */
function curveTrendLabel(deltaPct) {
  if (deltaPct > 0.08) return '整体上升';
  if (deltaPct < -0.08) return '整体下降';
  return '整体平稳';
}

/** 曲线波动标签 */
function curveVariabilityLabel(cv) {
  if (cv > 0.12) return '波动大';
  if (cv > 0.06) return '有起伏';
  return '起伏小';
}

/** 线性回归斜率（单位：值 / 秒） */
function linearSlope(times, values) {
  const n = values.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += times[i];
    sumY += values[i];
    sumXY += times[i] * values[i];
    sumXX += times[i] * times[i];
  }
  const denom = n * sumXX - sumX * sumX;
  return denom > EPS ? (n * sumXY - sumX * sumY) / denom : 0;
}

/** 把序列线性重采样到固定点数，便于比较不同时长的曲线 */
function resampleSeries(values, count) {
  if (!values.length) return [];
  if (values.length === 1) return new Array(count).fill(values[0]);
  const out = [];
  for (let i = 0; i < count; i++) {
    const pos = (i * (values.length - 1)) / (count - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const frac = pos - lo;
    out.push(values[lo] + (values[hi] - values[lo]) * frac);
  }
  return out;
}

/**
 * 描述一条曲线的形状：首尾变化、波动、斜率、峰值位置。
 * 这些统计量对“平均值相同但走势不同”的变奏更敏感。
 */
function describeCurve(values, times) {
  const mean = meanOf(values);
  const std = stdOf(values, mean);
  const edgeCount = Math.max(1, Math.round(values.length * 0.2));
  const start = meanOf(values.slice(0, edgeCount));
  const end = meanOf(values.slice(-edgeCount));
  const delta = end - start;
  const deltaPct = mean > 0 ? delta / mean : 0;

  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }

  const peakTimes = [];
  const threshold = mean + std * 0.3;
  for (let i = 1; i < values.length - 1; i++) {
    if (values[i] >= values[i - 1] && values[i] > values[i + 1] && values[i] > threshold) {
      if (!peakTimes.length || times[i] - peakTimes[peakTimes.length - 1] >= 2) {
        peakTimes.push(times[i]);
      }
    }
  }

  return {
    mean: Number(mean.toFixed(3)),
    std: Number(std.toFixed(3)),
    cv: Number((mean > 0 ? std / mean : 0).toFixed(3)),
    start: Number(start.toFixed(3)),
    end: Number(end.toFixed(3)),
    deltaPct: Number(deltaPct.toFixed(3)),
    slopePerSec: Number(linearSlope(times, values).toFixed(3)),
    min: Number(min.toFixed(3)),
    max: Number(max.toFixed(3)),
    peakCount: peakTimes.length,
    peakTimes: peakTimes.map((time) => Number(time.toFixed(1))),
  };
}

/**
 * 分段统计频谱质心与高频能量，输出走势曲线和形状签名。
 * 签名按自身均值归一化，专门用于比较两段音频“走势”而不是“平均值”。
 *
 * @param {object[]} frames
 * @param {number} sampleRate
 * @param {number} hopSize
 * @param {number} duration
 * @param {object} options
 * @returns {object|null}
 */
function buildSpectralCurve(frames, sampleRate, hopSize, duration, options) {
  const windowSec = Math.max(1, Number(options.curveWindowSec) || 5);
  if (!frames.length || !(duration > 0)) return null;

  const points = [];
  for (let start = 0; start < duration; start += windowSec) {
    const end = Math.min(duration, start + windowSec);
    let weight = 0;
    let centroidSum = 0;
    let highSum = 0;
    let count = 0;

    for (const frame of frames) {
      if (frame.time < start || frame.time >= end) continue;
      if (!(frame.rms >= options.silenceRms)) continue;
      const w = frame.rms * frame.rms;
      const timbre = frame.timbre || {};
      weight += w;
      centroidSum += (timbre.centroid || 0) * w;
      highSum += (timbre.highRatio || 0) * w;
      count++;
    }
    if (!count || !(weight > 0)) continue;

    const meanSq = weight / count;
    const centroid = centroidSum / weight;
    const high = highSum / weight;
    points.push({
      t: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      centroid: Math.round(centroid),
      high: Number(high.toFixed(3)),
      highDb: Number((10 * Math.log10(meanSq * high + 1e-12)).toFixed(1)),
      rmsDb: Number((10 * Math.log10(meanSq + 1e-12)).toFixed(1)),
    });
  }

  if (points.length < 2) return null;

  const times = points.map((point) => point.t + (point.end - point.t) / 2);
  const centroidValues = points.map((point) => point.centroid);
  const highValues = points.map((point) => point.high);

  const centroid = describeCurve(centroidValues, times);
  centroid.label = `${curveTrendLabel(centroid.deltaPct)} · ${curveVariabilityLabel(centroid.cv)}`;
  const high = describeCurve(highValues, times);
  high.label = `${curveTrendLabel(high.deltaPct)} · ${curveVariabilityLabel(high.cv)}`;

  const signatureCount = Math.min(CURVE_SIGNATURE_POINTS, Math.max(4, points.length));
  const normalizeShape = (values) => {
    const mean = meanOf(values);
    return resampleSeries(values, signatureCount).map((value) =>
      mean > 0 ? Number((value / mean).toFixed(3)) : 0,
    );
  };

  return {
    windowSec,
    pointCount: points.length,
    points,
    centroid,
    high,
    correlation: Number(pearson(centroidValues, highValues).toFixed(3)),
    signature: {
      centroid: normalizeShape(centroidValues),
      high: normalizeShape(highValues),
    },
  };
}

/* ============================================================
 * 乐器推测（基于音色、频谱分布与节奏统计的启发式判断）
 * ============================================================ */

/** 高斯隶属度：value 越接近 center，结果越接近 1 */
function gauss(value, center, width) {
  if (!Number.isFinite(value) || !(width > 0)) return 0;
  const z = (value - center) / width;
  return Math.exp(-0.5 * z * z);
}

/** 线性隶属度：value <= lo 为 0，>= hi 为 1 */
function ramp(value, lo, hi) {
  if (!Number.isFinite(value)) return 0;
  if (!(hi > lo)) return value >= hi ? 1 : 0;
  return clamp01((value - lo) / (hi - lo));
}

/**
 * 统计瞬态强度：频谱通量突增与响度快速上升的帧占比。
 * 打击乐、钢琴、吉他等起音明显的乐器会更高，弦乐/持续合成器更低。
 */
function computeTransientRatio(frames) {
  if (!Array.isArray(frames) || frames.length < 4) return 0;
  const active = frames.filter((frame) => frame.rms > 1e-4);
  if (active.length < 4) return 0;

  const flux = active.map((frame) => (frame.timbre && frame.timbre.flux) || 0);
  const fluxMean = meanOf(flux);
  const fluxStd = stdOf(flux, fluxMean);
  const threshold = fluxMean + fluxStd * 0.5;

  let hotFrames = 0;
  let attacks = 0;
  for (let i = 0; i < active.length; i++) {
    if (flux[i] > threshold) hotFrames++;
    if (i > 0) {
      const prev = active[i - 1].rms;
      const current = active[i].rms;
      if (current > prev && current - prev > Math.max(0.01, current * 0.5)) attacks++;
    }
  }

  const hotRatio = hotFrames / active.length;
  const attackRatio = attacks / (active.length - 1);
  return clamp01(hotRatio * 0.6 + attackRatio * 0.4);
}

/**
 * 根据整段统计特征推测主要乐器。
 * 复音混音下只能给出“更像哪一类乐器”的粗略判断，结果带 confidence 供参考。
 *
 * @param {{timbre:object, pitch:object, melody:object, frames:object[]}} analysis
 * @returns {{primary:string, confidence:number, candidates:Array, detected:string[]}|null}
 */
export function estimateInstruments(analysis = {}) {
  const timbre = analysis.timbre || {};
  const pitch = analysis.pitch || {};
  const melody = analysis.melody || {};
  return scoreInstruments({
    centroid: timbre.centroid || 0,
    flatness: timbre.flatness || 0,
    harmonicRatio: timbre.harmonicRatio || 0,
    oddEvenRatio: timbre.oddEvenRatio || 1,
    harmonicCount: timbre.harmonicCount || 0,
    zcr: timbre.zcr || 0,
    lowRatio: timbre.lowRatio || 0,
    highRatio: timbre.highRatio || 0,
    medianHz: pitch.medianFrequency || 0,
    voicedRatio: pitch.voicedRatio || 0,
    pitchRange:
      (pitch.range && pitch.range.semitones) || (melody.range && melody.range.semitones) || 0,
    density: melody.notesPerSecond || 0,
    sustain: melody.averageNoteDuration || 0,
    transient: computeTransientRatio(analysis.frames),
  });
}

/**
 * 根据一组音色/节奏特征给各乐器打分。
 * @param {object} features
 * @returns {{primary:string, confidence:number, candidates:Array, detected:string[]}|null}
 */
function scoreInstruments(features) {
  const {
    centroid = 0,
    flatness = 0,
    harmonicRatio = 0,
    oddEvenRatio = 1,
    harmonicCount = 0,
    zcr = 0,
    lowRatio = 0,
    highRatio = 0,
    medianHz = 0,
    voicedRatio = 0,
    pitchRange = 0,
    density = 0,
    sustain = 0,
    transient = 0,
  } = features || {};

  if (!(centroid > 0) && !(harmonicRatio > 0) && !(density > 0)) return null;

  // 贝斯特征：能量几乎全在 250 Hz 以下、基频清晰、谐波稳定。
  // 贝斯独奏（尤其高把位泛音/和弦）会同时有很宽的旋律音域，所以不能只靠窄音域判断，
  // 这里用它来压低同样低质心但音域宽的钢琴/吉他分。
  const bassLike =
    ramp(lowRatio, 0.8, 0.95) *
    ramp(voicedRatio, 0.3, 0.55) *
    ramp(harmonicRatio, 0.15, 0.4);

  const scores = [
    {
      name: '钢琴',
      score:
        (0.22 * gauss(centroid, 1300, 900) +
          0.18 * (1 - ramp(flatness, 0.03, 0.14)) +
          0.2 * ramp(harmonicRatio, 0.35, 0.85) +
          0.12 * gauss(density, 2.5, 2.5) +
          0.13 * ramp(pitchRange, 12, 36) +
          0.15 * (1 - transient)) *
        (1 - 0.3 * bassLike),
    },
    {
      name: '吉他',
      score:
        (0.2 * gauss(centroid, 1600, 900) +
          0.15 * (1 - ramp(flatness, 0.04, 0.16)) +
          0.18 * ramp(harmonicRatio, 0.3, 0.8) +
          0.15 * gauss(density, 3.5, 3) +
          0.17 * ramp(zcr, 0.03, 0.14) +
          0.15 * ramp(sustain, 0.15, 0.6)) *
        (1 - 0.2 * bassLike),
    },
    {
      name: '弦乐',
      score:
        0.38 * ramp(sustain, 0.45, 1) +
        0.2 * ramp(harmonicRatio, 0.4, 0.9) +
        0.15 * gauss(centroid, 1000, 700) +
        0.15 * (1 - transient) +
        0.07 * ramp(voicedRatio, 0.3, 0.7) +
        0.05 * (1 - ramp(flatness, 0.02, 0.1)),
    },
    {
      name: '贝斯',
      // 低音区不等于贝斯：低音钢琴/大提琴同样满足低质心、高 lowRatio。
      // 贝斯独奏的能量几乎全在 250 Hz 以下，且基频清晰、谐波稳定；
      // 低音钢琴常因复音/衰减导致 voicedRatio 与 harmonicRatio 偏低。
      // 另外质心必须真的低（<240–400 Hz）：人声清唱也常是低质心高谐波，
      // 但质心多在 300–600 Hz，会被这一项挡住。
      score:
        (0.4 * ramp(lowRatio, 0.7, 0.95) +
          0.25 * (1 - ramp(centroid, 350, 900)) +
          0.2 * ramp(voicedRatio, 0.25, 0.55) +
          0.15 * ramp(harmonicRatio, 0.2, 0.55) +
          0.1 * (1 - transient * 0.5)) *
        ramp(voicedRatio, 0.15, 0.3) *
        ramp(harmonicRatio, 0.08, 0.25) *
        (1 - 0.3 * ramp(pitchRange, 24, 60)) *
        (1 - ramp(centroid, 240, 400)) *
        (1 + 0.25 * bassLike),
    },
    {
      name: '管乐',
      score:
        0.24 * gauss(centroid, 1800, 900) +
        0.2 * ramp(harmonicCount, 6, 24) +
        0.15 * gauss(oddEvenRatio, 1.5, 0.9) +
        0.2 * ramp(sustain, 0.4, 1) +
        0.11 * ramp(harmonicRatio, 0.4, 0.9) +
        0.1 * (1 - transient),
    },
    {
      name: '合成器',
      score:
        0.24 * gauss(flatness, 0.08, 0.07) +
        0.2 * gauss(centroid, 2800, 1300) +
        0.18 * ramp(harmonicRatio, 0.3, 0.8) +
        0.18 * (1 - transient) +
        0.1 * gauss(oddEvenRatio, 1, 0.5) +
        0.1 * ramp(highRatio, 0.15, 0.45),
    },
    {
      name: '鼓/打击乐',
      score:
        0.4 * ramp(transient, 0.12, 0.45) +
        0.3 * (1 - ramp(harmonicRatio, 0.05, 0.5)) +
        0.2 * ramp(zcr, 0.05, 0.2) +
        0.1 * ramp(flatness, 0.04, 0.15),
    },
  ];

  scores.sort((a, b) => b.score - a.score);
  const top = scores[0];
  const second = scores[1] || { score: 0 };
  const spread = clamp01((top.score - second.score) / 0.2);
  const confidence = Math.min(0.72, clamp01(0.25 + 0.5 * top.score + 0.25 * spread));

  const names = scores.slice(0, 3).map((item) => item.name);
  const detected = scores
    .filter((item, index) => index === 0 || item.score >= Math.max(0.42, top.score * 0.75))
    .slice(0, 3)
    .map((item) => item.name);

  return {
    primary: top.name,
    confidence: Math.round(confidence * 1000) / 1000,
    candidates: scores.slice(0, 3).map((item) => ({
      name: item.name,
      score: Math.round(item.score * 1000) / 1000,
    })),
    detected: detected.length ? detected : names.slice(0, 1),
  };
}

/** 统计一个时间窗内的乐器特征 */
function windowInstrumentFeatures(frames, notes, start, end, options) {
  let weight = 0;
  let centroid = 0;
  let flatness = 0;
  let harmonicRatio = 0;
  let oddEvenRatio = 0;
  let harmonicCount = 0;
  let zcr = 0;
  let lowRatio = 0;
  let highRatio = 0;
  let active = 0;
  let voiced = 0;
  const frequencies = [];
  const windowFrames = [];

  for (const frame of frames) {
    if (frame.time < start || frame.time >= end) continue;
    windowFrames.push(frame);
    if (!(frame.rms >= options.silenceRms)) continue;
    const w = frame.rms * frame.rms;
    const timbre = frame.timbre || {};
    weight += w;
    centroid += (timbre.centroid || 0) * w;
    flatness += (timbre.flatness || 0) * w;
    harmonicRatio += (timbre.harmonicRatio || 0) * w;
    oddEvenRatio += (timbre.oddEvenRatio || 1) * w;
    harmonicCount += (timbre.harmonicCount || 0) * w;
    zcr += (timbre.zcr || 0) * w;
    lowRatio += (timbre.lowRatio || 0) * w;
    highRatio += (timbre.highRatio || 0) * w;
    active++;
    if (frame.pitch && frame.pitch.voiced) {
      voiced++;
      frequencies.push(frame.pitch.frequency);
    }
  }

  if (!active || !(weight > 0)) return null;

  const notesInWindow = notes.filter((note) => note.start < end && note.end > start);
  const midis = notesInWindow.map((note) => note.midi);
  frequencies.sort((a, b) => a - b);

  return {
    centroid: centroid / weight,
    flatness: flatness / weight,
    harmonicRatio: harmonicRatio / weight,
    oddEvenRatio: oddEvenRatio / weight,
    harmonicCount: harmonicCount / weight,
    zcr: zcr / weight,
    lowRatio: lowRatio / weight,
    highRatio: highRatio / weight,
    medianHz: frequencies.length ? percentile(frequencies, 0.5) : 0,
    voicedRatio: active > 0 ? voiced / active : 0,
    pitchRange: midis.length ? Math.max(...midis) - Math.min(...midis) : 0,
    density: notesInWindow.length / Math.max(0.001, end - start),
    sustain: notesInWindow.length ? meanOf(notesInWindow.map((note) => note.duration)) : 0,
    transient: computeTransientRatio(windowFrames),
  };
}

/**
 * 按 10 秒窗口逐段判断乐器，并合并连续相同的结果。
 * 这样中段短暂出现的笛子/琵琶不会被整曲平均稀释。
 *
 * @param {object} analysis
 * @param {object} [options]
 * @returns {Array|null}
 */
export function buildInstrumentTimeline(analysis = {}, options = {}) {
  const frames = analysis.frames || [];
  const notes = (analysis.melody && analysis.melody.notes) || [];
  const duration = analysis.duration || 0;
  if (!frames.length || !(duration > 0)) return null;

  const step = Math.max(5, Number(options.instrumentWindowSec) || 10);
  const segments = [];

  for (let start = 0; start < duration; start += step) {
    const end = Math.min(duration, start + step);
    const features = windowInstrumentFeatures(frames, notes, start, end, options);
    if (!features) continue;
    const result = scoreInstruments(features);
    if (!result) continue;

    const segment = {
      start: Number(start.toFixed(1)),
      end: Number(end.toFixed(1)),
      primary: result.primary,
      confidence: result.confidence,
      candidates: result.candidates.slice(0, 2),
    };
    const last = segments[segments.length - 1];
    if (last && last.primary === segment.primary && Math.abs(last.end - segment.start) < 0.6) {
      last.end = segment.end;
      last.confidence = Math.max(last.confidence, segment.confidence);
    } else {
      segments.push(segment);
    }
  }

  return segments.length ? segments : null;
}

/* ============================================================
 * LRC 解析与歌词-旋律对齐
 * ============================================================ */

/**
 * 解析 LRC 歌词文本。
 * 支持 [mm:ss.xx] / [mm:ss.xxx] / [mm:ss]、一行多个时间标签、
 * [offset:] 元数据、以及增强型逐字标签 <mm:ss.xx>（会被剥离）。
 *
 * @param {string} source LRC 文本
 * @returns {{meta:object, lines:{time:number, text:string}[], offset:number}}
 */
export function parseLRC(source) {
  const text = String(source == null ? '' : source).replace(/^\uFEFF/, '');
  const meta = {};
  const entries = [];
  const timeTag = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
  const metaTag = /^\[(ti|ar|al|by|offset|length|re|ve):(.*)\]$/i;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const metaMatch = line.match(metaTag);
    if (metaMatch) {
      meta[metaMatch[1].toLowerCase()] = metaMatch[2].trim();
      continue;
    }

    let rest = line;
    const times = [];
    let match;
    while ((match = rest.match(timeTag))) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] || '';
      let frac = 0;
      if (fraction.length === 1) frac = Number(fraction) / 10;
      else if (fraction.length === 2) frac = Number(fraction) / 100;
      else if (fraction.length >= 3) frac = Number(fraction.slice(0, 3)) / 1000;
      times.push(minutes * 60 + seconds + frac);
      rest = rest.slice(match[0].length);
    }
    if (!times.length) continue;

    const lyricText = rest.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
    if (!lyricText) continue;
    for (const time of times) entries.push({ time, text: lyricText });
  }

  const offset = Number(meta.offset) || 0;
  const lines = entries
    .map((entry) => ({ time: Math.max(0, entry.time + offset / 1000), text: entry.text }))
    .sort((a, b) => a.time - b.time);

  const deduped = [];
  for (const line of lines) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.time - line.time) < 0.001 && prev.text === line.text) continue;
    deduped.push(line);
  }

  return { meta, lines: deduped, offset };
}

/**
 * 把 LRC 歌词按时间轴与旋律音符、和弦、响度对齐。
 * 每句歌词的结束时间取下一句的开始时间（最后一句到音频结束）。
 *
 * @param {object} analysis analyzeChannelData / analyzeAudioBuffer 的返回值
 * @param {string|object} lyrics LRC 文本或 parseLRC 的返回值
 * @returns {object} 对齐结果，包含逐句的旋律走向、音域、和弦与响度
 */
export function alignLyrics(analysis, lyrics) {
  if (!analysis || !Array.isArray(analysis.frames)) {
    throw new TypeError('alignLyrics 需要 analyzeChannelData 的分析结果');
  }

  const parsed = typeof lyrics === 'string' ? parseLRC(lyrics) : lyrics || { meta: {}, lines: [] };
  const duration = analysis.duration || 0;
  const sourceLines = Array.isArray(parsed.lines) ? parsed.lines : [];
  const lines = sourceLines
    .filter((line) => line && Number.isFinite(line.time) && line.time <= duration + 0.5)
    .map((line) => ({ time: Math.max(0, Math.min(line.time, duration)), text: String(line.text || '') }))
    .sort((a, b) => a.time - b.time);

  const notes = analysis.melody && Array.isArray(analysis.melody.notes) ? analysis.melody.notes : [];
  const chords = analysis.harmony && Array.isArray(analysis.harmony.chords) ? analysis.harmony.chords : [];
  const frames = analysis.frames;

  const aligned = lines.map((line, index) => {
    const next = lines[index + 1];
    const endTime = Math.max(line.time + 0.05, Math.min(duration, next ? next.time : duration));

    // 与该句时间范围有重叠的旋律音符
    const lineNotes = notes.filter((note) => note.start < endTime && note.end > line.time);
    const midis = lineNotes.map((note) => note.midi);
    const sortedMidis = midis.slice().sort((a, b) => a - b);
    const medianMidi = sortedMidis.length ? percentile(sortedMidis, 0.5) : null;
    const lowMidi = sortedMidis.length ? sortedMidis[0] : null;
    const highMidi = sortedMidis.length ? sortedMidis[sortedMidis.length - 1] : null;

    let direction = '平稳';
    let changeSemitones = 0;
    if (midis.length >= 2) {
      const half = Math.max(1, Math.floor(midis.length / 2));
      const head = meanOf(midis.slice(0, half));
      const tail = meanOf(midis.slice(-half));
      changeSemitones = tail - head;
      if (changeSemitones >= 1) direction = '上行';
      else if (changeSemitones <= -1) direction = '下行';
    }

    // 重叠时长最长的和弦作为该句主和弦
    const lineChords = chords.filter((chord) => chord.start < endTime && chord.end > line.time);
    let primaryChord = null;
    let primaryOverlap = 0;
    const chordLabels = [];
    for (const chord of lineChords) {
      const overlap = Math.min(chord.end, endTime) - Math.max(chord.start, line.time);
      if (overlap > primaryOverlap) {
        primaryOverlap = overlap;
        primaryChord = { symbol: chord.symbol, roman: chord.roman };
      }
      const label = chord.roman || chord.symbol;
      if (!chordLabels.includes(label)) chordLabels.push(label);
    }

    // 该句的平均响度
    let dbSum = 0;
    let dbCount = 0;
    for (const frame of frames) {
      if (frame.time < line.time || frame.time >= endTime) continue;
      if (frame.rms > 1e-5) {
        dbSum += toDb(frame.rms);
        dbCount++;
      }
    }

    return {
      index,
      time: line.time,
      endTime,
      duration: endTime - line.time,
      text: line.text,
      noteCount: lineNotes.length,
      medianMidi,
      medianNote: medianMidi == null ? null : describeMidi(medianMidi).full,
      range:
        lowMidi == null
          ? null
          : { low: describeMidi(lowMidi).full, high: describeMidi(highMidi).full, semitones: highMidi - lowMidi },
      contour: { direction, changeSemitones },
      chords: chordLabels.slice(0, 6),
      primaryChord,
      loudnessDb: dbCount ? dbSum / dbCount : null,
      noteSequence: lineNotes.slice(0, 16).map((note) => note.note),
    };
  });

  const matched = aligned.filter((line) => line.noteCount > 0).length;
  return {
    meta: parsed.meta || {},
    offset: parsed.offset || 0,
    lines: aligned,
    lineCount: aligned.length,
    noteLineRatio: aligned.length ? matched / aligned.length : 0,
  };
}

/* ============================================================
 * 离线整段分析
 * ============================================================ */

const TIMBRE_MEAN_KEYS = [
  'centroid',
  'centroidNorm',
  'rolloff',
  'rolloffNorm',
  'flatness',
  'flux',
  'bandwidth',
  'zcr',
  'lowRatio',
  'midRatio',
  'highRatio',
];

function resolveOptions(userOptions, sampleRate) {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  const frameSize = options.frameSize;
  if (!Number.isInteger(frameSize) || frameSize < 512 || (frameSize & (frameSize - 1)) !== 0) {
    throw new RangeError('frameSize 必须是 >= 512 的 2 的幂，例如 2048 或 4096');
  }
  if (!Number.isFinite(options.hopSize) || options.hopSize <= 0) {
    throw new RangeError('hopSize 必须为正数');
  }
  if (!(options.minFrequency > 0) || !(options.maxFrequency > options.minFrequency)) {
    throw new RangeError('需满足 0 < minFrequency < maxFrequency');
  }
  if (!(options.a4 > 0)) throw new RangeError('a4 必须为正数');

  const nyquist = sampleRate / 2;
  if (options.maxFrequency > nyquist * 0.95) {
    options.maxFrequency = nyquist * 0.95;
  }
  return options;
}

/** 噪声/非音乐门控：返回是否像噪声以及判断依据，避免把噪声硬算成调性/情感 */
function detectNoiseSignal({ key, pitch, timbre, loudness }) {
  const flatness = Number.isFinite(timbre && timbre.flatness) ? timbre.flatness : 0;
  const voicedRatio = Number.isFinite(pitch && pitch.voicedRatio) ? pitch.voicedRatio : 0;
  const harmonicRatio = Number.isFinite(timbre && timbre.harmonicRatio) ? timbre.harmonicRatio : 0;
  const keyConfidence = key && Number.isFinite(key.confidence) ? key.confidence : 0;
  const rms = loudness && Number.isFinite(loudness.rms) ? loudness.rms : 0;
  const round3 = (value) => Number(value.toFixed(3));

  const loudEnough = rms >= NOISE_GATE.minRms;
  const broadband =
    loudEnough &&
    flatness >= NOISE_GATE.flatnessMin &&
    voicedRatio <= NOISE_GATE.voicedRatioMax &&
    keyConfidence <= NOISE_GATE.keyConfidenceMax;
  const rumble =
    loudEnough &&
    voicedRatio <= NOISE_GATE.rumbleVoicedRatioMax &&
    harmonicRatio <= NOISE_GATE.rumbleHarmonicRatioMax &&
    keyConfidence <= NOISE_GATE.rumbleKeyConfidenceMax;
  const detected = broadband || rumble;

  return {
    detected,
    kind: detected ? (broadband ? 'broadband' : 'rumble') : null,
    label: detected ? '非音乐/噪声' : null,
    reason: detected
      ? broadband
        ? '频谱平坦度高、几乎没有稳定音高、调性置信度低'
        : '没有稳定音高与谐波、调性置信度低，像低频噪声或底噪'
      : null,
    metrics: {
      flatness: round3(flatness),
      voicedRatio: round3(voicedRatio),
      keyConfidence: round3(keyConfidence),
      harmonicRatio: round3(harmonicRatio),
    },
  };
}

/**
 * 对单声道 PCM 数据做整段分析（同步执行）。
 *
 * @param {Float32Array|number[]} channelData 单声道采样，建议范围 [-1, 1]
 * @param {number} sampleRate 采样率
 * @param {Partial<typeof DEFAULT_OPTIONS>} [userOptions]
 * @returns {{
 *   duration:number, sampleRate:number, frameCount:number,
 *   key:object|null, chroma:Float32Array,
 *   pitch:object, timbre:object, loudness:object,
 *   melody:object, harmony:object, rhythm:object, dynamics:object, emotion:object,
 *   instruments:object|null, instrumentTimeline:Array|null, spectralCurve:object|null,
 *   noise:object,
 *   frames:object[]
 * }}
 */
export function analyzeChannelData(channelData, sampleRate, userOptions = {}) {
  if (!(sampleRate > 0)) throw new RangeError('sampleRate 必须为正数');
  const options = resolveOptions(userOptions, sampleRate);
  const data = channelData instanceof Float32Array ? channelData : Float32Array.from(channelData);

  const N = options.frameSize;
  const hop = options.hopSize;
  if (data.length < N) {
    throw new RangeError(`音频长度不足一个分析帧（至少需要 ${N} 个采样点）`);
  }

  const frameCount = Math.floor((data.length - N) / hop) + 1;
  const state = createFrameState(options, sampleRate);
  const frames = new Array(frameCount);
  const pitchTimeline = [];
  const chromaSum = new Float64Array(12);
  const timbreSum = Object.create(null);
  for (const k of TIMBRE_MEAN_KEYS) timbreSum[k] = 0;
  let timbreWeight = 0;
  let harmonicRatioSum = 0;
  let oddEvenSum = 0;
  let harmonicCountSum = 0;
  let harmonicWeight = 0;
  let voicedFrameCount = 0;
  const midiHistogram = new Map();
  const dbFrames = [];

  // 整体响度（直接遍历原始数据）
  let globalSq = 0;
  let globalPeak = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    globalSq += v * v;
    const av = v < 0 ? -v : v;
    if (av > globalPeak) globalPeak = av;
  }
  const overallRms = Math.sqrt(globalSq / data.length);

  for (let f = 0; f < frameCount; f++) {
    const start = f * hop;
    const view = data.subarray(start, start + N);
    // 色度用居中的长窗（分辨率够分开低音区半音），其余特征仍用 N 点帧
    let chromaView = null;
    if (data.length >= state.chromaSize) {
      const center = start + N / 2;
      const chromaStart = Math.max(
        0,
        Math.min(Math.round(center - state.chromaSize / 2), data.length - state.chromaSize),
      );
      chromaView = data.subarray(chromaStart, chromaStart + state.chromaSize);
    }
    const res = analyzeFrame(view, sampleRate, options, state, options.pitchEnabled, false, chromaView);
    res.time = (start + N * 0.5) / sampleRate;
    frames[f] = res;

    // 音高时间线
    if (res.pitch) {
      pitchTimeline.push({
        time: res.time,
        frequency: res.pitch.frequency,
        midi: res.pitch.midi,
        note: res.pitch.name,
        octave: res.pitch.octave,
        full: res.pitch.full,
        cents: res.pitch.cents,
        clarity: res.pitch.clarity,
        voiced: res.pitch.voiced,
      });
      if (res.pitch.voiced) {
        voicedFrameCount++;
        const entry = midiHistogram.get(res.pitch.midi);
        if (entry) entry.count++;
        else midiHistogram.set(res.pitch.midi, { midi: res.pitch.midi, note: res.pitch.full, count: 1 });
      }
    }

    // 色度按 RMS 加权累积
    const weight = res.rms;
    if (weight > 0) {
      for (let i = 0; i < 12; i++) chromaSum[i] += res.chroma[i] * weight;
    }

    // 音色按能量加权累积（忽略静音帧）
    if (res.rms >= options.silenceRms) {
      const w = res.rms * res.rms;
      for (const k of TIMBRE_MEAN_KEYS) timbreSum[k] += res.timbre[k] * w;
      timbreWeight += w;
      if (res.pitch && res.pitch.voiced) {
        harmonicRatioSum += res.timbre.harmonicRatio * w;
        oddEvenSum += res.timbre.oddEvenRatio * w;
        harmonicCountSum += res.timbre.harmonicCount * w;
        harmonicWeight += w;
      }
    }

    if (res.rms > 1e-5) dbFrames.push(toDb(res.rms));

    if (options.onProgress && (f % 16 === 0 || f === frameCount - 1)) {
      options.onProgress((f + 1) / frameCount, f + 1, frameCount);
    }
  }

  /* ---------- 音色汇总 ---------- */
  const meanTimbre = {};
  for (const k of TIMBRE_MEAN_KEYS) {
    meanTimbre[k] = timbreWeight > 0 ? timbreSum[k] / timbreWeight : 0;
  }
  const hasHarmonics = harmonicWeight > 0;
  meanTimbre.harmonicRatio = hasHarmonics ? harmonicRatioSum / harmonicWeight : 0;
  meanTimbre.oddEvenRatio = hasHarmonics ? oddEvenSum / harmonicWeight : 1;
  meanTimbre.harmonicCount = hasHarmonics ? harmonicCountSum / harmonicWeight : 0;

  const timbre = {
    ...meanTimbre,
    hasHarmonics,
    scores: computeTimbreScores(
      meanTimbre.centroid,
      meanTimbre.flatness,
      meanTimbre.harmonicRatio,
      hasHarmonics,
    ),
    labels: buildTimbreLabels(
      meanTimbre.centroid,
      meanTimbre.flatness,
      meanTimbre.harmonicRatio,
      hasHarmonics,
    ),
  };

  /* ---------- 音高汇总 ---------- */
  const voiced = pitchTimeline.filter((p) => p.voiced);
  const sortedFrequencies = voiced.map((p) => p.frequency).sort((a, b) => a - b);
  const medianFrequency = sortedFrequencies.length ? percentile(sortedFrequencies, 0.5) : null;
  const meanFrequency = sortedFrequencies.length
    ? sortedFrequencies.reduce((a, b) => a + b, 0) / sortedFrequencies.length
    : null;
  const lowestFrequency = sortedFrequencies.length ? sortedFrequencies[0] : null;
  const highestFrequency = sortedFrequencies.length
    ? sortedFrequencies[sortedFrequencies.length - 1]
    : null;

  const frameInterval = hop / sampleRate;
  const notes = Array.from(midiHistogram.values())
    .map((n) => ({
      ...n,
      ratio: voicedFrameCount > 0 ? n.count / voicedFrameCount : 0,
      duration: n.count * frameInterval,
    }))
    .sort((a, b) => b.count - a.count);

  const pitch = {
    timeline: pitchTimeline,
    voicedFrameCount,
    voicedRatio: frameCount > 0 ? voicedFrameCount / frameCount : 0,
    medianFrequency,
    meanFrequency,
    range: {
      lowest: noteFromFrequency(lowestFrequency, options.a4),
      highest: noteFromFrequency(highestFrequency, options.a4),
      semitones:
        lowestFrequency && highestFrequency
          ? Math.round(frequencyToMidi(highestFrequency, options.a4) - frequencyToMidi(lowestFrequency, options.a4))
          : 0,
    },
    notes,
  };

  /* ---------- 色度与调性 ---------- */
  const key = estimateKey(chromaSum);
  const chroma = new Float32Array(12);
  let chromaMax = 0;
  for (let i = 0; i < 12; i++) if (chromaSum[i] > chromaMax) chromaMax = chromaSum[i];
  if (chromaMax > 0) {
    for (let i = 0; i < 12; i++) chroma[i] = chromaSum[i] / chromaMax;
  }

  /* ---------- 响度 ---------- */
  dbFrames.sort((a, b) => a - b);
  const dynamicRangeDb = dbFrames.length
    ? Math.max(0, percentile(dbFrames, 0.95) - percentile(dbFrames, 0.1))
    : 0;

  const loudness = {
    rms: overallRms,
    rmsDb: toDb(overallRms),
    peak: globalPeak,
    peakDb: toDb(globalPeak),
    dynamicRangeDb,
  };

  /* ---------- 旋律、和声、节奏、力度与情感 ---------- */
  const duration = data.length / sampleRate;
  const melody = buildMelody(frames, sampleRate, hop, duration);
  const harmony = buildHarmony(frames, key, options, sampleRate, hop, duration);
  // 和声层可能按主和弦改判过调式；以它为准，避免“调性说大调、进行里写满 i”这种自相矛盾
  const resolvedKey = harmony.key || key;
  delete harmony.key;
  const rhythm = buildRhythm(frames, sampleRate, hop, duration);
  const dynamics = buildDynamics(frames);
  const instruments = estimateInstruments({ timbre, pitch, melody, frames });
  const instrumentTimeline = buildInstrumentTimeline({ frames, melody, duration }, options);
  const emotion = buildEmotion({
    key: resolvedKey,
    timbre,
    melody,
    harmony,
    rhythm,
    dynamics,
    loudness,
    instrumentTimeline,
    duration,
  });
  const spectralCurve = buildSpectralCurve(frames, sampleRate, hop, duration, options);
  const noise = detectNoiseSignal({ key: resolvedKey, pitch, timbre, loudness });

  return {
    duration,
    sampleRate,
    frameCount,
    key: resolvedKey,
    chroma,
    pitch,
    timbre,
    instruments,
    instrumentTimeline,
    spectralCurve,
    loudness,
    melody,
    harmony,
    rhythm,
    dynamics,
    emotion,
    noise,
    frames,
  };
}

/**
 * 对 Web Audio 的 AudioBuffer 做整段分析（多声道自动混合为单声道）。
 * @param {AudioBuffer} audioBuffer
 * @param {Partial<typeof DEFAULT_OPTIONS>} [userOptions]
 * @returns {ReturnType<typeof analyzeChannelData>}
 */
export function analyzeAudioBuffer(audioBuffer, userOptions = {}) {
  const channelCount = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  let data;

  if (channelCount === 1) {
    data = audioBuffer.getChannelData(0);
  } else {
    data = new Float32Array(length);
    for (let c = 0; c < channelCount; c++) {
      const ch = audioBuffer.getChannelData(c);
      for (let i = 0; i < length; i++) data[i] += ch[i];
    }
    const inv = 1 / channelCount;
    for (let i = 0; i < length; i++) data[i] *= inv;
  }

  return analyzeChannelData(data, audioBuffer.sampleRate, userOptions);
}

/* ============================================================
 * 实时分析（麦克风 / 播放器节点）
 * ============================================================ */

const DEFAULT_REALTIME_OPTIONS = Object.freeze({
  /** AnalyserNode 的 fftSize，同时也是分析帧长 */
  frameSize: 4096,
  /** 每秒分析帧数 */
  fps: 30,
  minFrequency: 55,
  maxFrequency: 2093,
  a4: 440,
  silenceRms: 0.004,
  pitchClarityThreshold: 0.5,
  includeSpectrum: true,
  /** 色度累积衰减系数（每帧），越小越“跟随当前” */
  chromaDecay: 0.995,
  /** 重新估计实时调性的间隔（毫秒） */
  keyUpdateInterval: 600,
  /** 已存在的 AudioContext，可复用以免重复创建 */
  audioContext: null,
  /** 每帧回调 */
  onFrame: null,
});

/**
 * 实时分析器：将麦克风或任意 AudioNode（如播放器的 MediaElementAudioSourceNode）
 * 接入内部 AnalyserNode，按 fps 逐帧输出音高、音色、色度、频谱与实时调性。
 *
 * 用法（麦克风）：
 *   const rt = new RealtimeAnalyzer({ onFrame: (f) => console.log(f.pitch) });
 *   await rt.startMicrophone();
 *   // ...
 *   rt.stop();
 *
 * 用法（播放器 / 任意节点）：
 *   const rt = new RealtimeAnalyzer({ onFrame });
 *   rt.connectSource(sourceNode); // sourceNode 已连接到 destination 时可同时出声
 */
export class RealtimeAnalyzer {
  constructor(options = {}) {
    this.options = { ...DEFAULT_REALTIME_OPTIONS, ...options };
    const size = this.options.frameSize;
    if (!Number.isInteger(size) || size < 512 || size > 32768 || (size & (size - 1)) !== 0) {
      throw new RangeError('frameSize 必须是 512~32768 之间的 2 的幂');
    }
    if (!(this.options.fps > 0)) throw new RangeError('fps 必须为正数');

    this.liveKey = null;
    this._ctx = null;
    this._analyser = null;
    this._source = null;
    this._stream = null;
    this._state = null;
    this._timeBuffer = null;
    this._chromaAccum = null;
    this._rafId = null;
    this._timerId = null;
    this._running = false;
    this._ownsContext = false;
    this._lastTickAt = -Infinity;
    this._lastKeyAt = 0;
  }

  /** 是否正在分析 */
  get isRunning() {
    return this._running;
  }

  /**
   * 请求麦克风并开始分析。
   * @param {MediaTrackConstraints} [constraints] 追加的音频约束
   * @returns {Promise<this>}
   */
  async startMicrophone(constraints = {}) {
    if (this._running) throw new Error('分析已在运行，请先调用 stop()');

    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!nav || !nav.mediaDevices || typeof nav.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前环境不支持麦克风采集（需要 HTTPS 或 localhost 下的 navigator.mediaDevices）');
    }

    let ctx = this.options.audioContext;
    let ownsContext = false;
    if (!ctx) {
      const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Ctor) throw new Error('当前环境不支持 Web Audio API');
      ctx = new Ctor();
      ownsContext = true;
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await ctx.resume();
    }

    const stream = await nav.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        ...constraints,
      },
    });

    this._stream = stream;
    this._ctx = ctx;
    this._ownsContext = ownsContext;

    const source = ctx.createMediaStreamSource(stream);
    this.connectSource(source);
    return this;
  }

  /**
   * 接入任意 AudioNode（如 createMediaElementSource 的输出）并开始分析。
   * @param {AudioNode} sourceNode
   * @returns {this}
   */
  connectSource(sourceNode) {
    if (!sourceNode || !sourceNode.context) {
      throw new TypeError('connectSource 需要一个有效的 AudioNode');
    }
    if (this._running) this.stop();

    this._ctx = sourceNode.context;
    this._analyser = this._ctx.createAnalyser();
    this._analyser.fftSize = this.options.frameSize;
    this._analyser.smoothingTimeConstant = 0;

    sourceNode.connect(this._analyser);
    this._source = sourceNode;

    this._state = createFrameState(this.options, this._ctx.sampleRate);
    this._timeBuffer = new Float32Array(this._analyser.fftSize);
    this._chromaAccum = new Float64Array(12);
    this.liveKey = null;
    this._lastKeyAt = 0;
    this._lastTickAt = -Infinity;
    this._running = true;

    const interval = 1000 / this.options.fps;
    if (typeof requestAnimationFrame === 'function') {
      const tick = (now) => {
        if (!this._running) return;
        if (now - this._lastTickAt >= interval) {
          this._lastTickAt = now;
          this._processFrame();
        }
        this._rafId = requestAnimationFrame(tick);
      };
      this._rafId = requestAnimationFrame(tick);
    } else {
      this._timerId = setInterval(() => this._processFrame(), interval);
    }

    return this;
  }

  /** 处理一帧实时数据 */
  _processFrame() {
    if (!this._analyser || !this._ctx) return;

    this._analyser.getFloatTimeDomainData(this._timeBuffer);
    const res = analyzeFrame(
      this._timeBuffer,
      this._ctx.sampleRate,
      this.options,
      this._state,
      true,
      this.options.includeSpectrum,
    );
    res.time = this._ctx.currentTime;

    // 累积色度用于实时调性（静音帧不计入）
    const decay = this.options.chromaDecay;
    const active = res.rms >= this.options.silenceRms ? 1 : 0;
    for (let i = 0; i < 12; i++) {
      this._chromaAccum[i] = this._chromaAccum[i] * decay + res.chroma[i] * active;
    }

    const now =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    if (now - this._lastKeyAt >= this.options.keyUpdateInterval) {
      this._lastKeyAt = now;
      const key = estimateKey(this._chromaAccum);
      if (key) {
        this.liveKey = key;
        res.key = key;
      }
    }

    if (typeof this.options.onFrame === 'function') {
      this.options.onFrame(res);
    }
  }

  /** 清空实时调性累积与通量历史 */
  reset() {
    if (this._chromaAccum) this._chromaAccum.fill(0);
    if (this._state) this._state.hasPrev = false;
    this.liveKey = null;
  }

  /** 停止分析并释放麦克风/音频节点 */
  stop() {
    this._running = false;

    if (this._rafId != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
    }
    this._rafId = null;

    if (this._timerId != null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }

    if (this._source && this._analyser) {
      try {
        this._source.disconnect(this._analyser);
      } catch {
        // 节点可能已被断开，忽略
      }
    }
    this._source = null;
    this._analyser = null;

    if (this._stream) {
      for (const track of this._stream.getTracks()) track.stop();
      this._stream = null;
    }

    if (this._ownsContext && this._ctx && typeof this._ctx.close === 'function') {
      this._ctx.close().catch(() => {});
      this._ctx = null;
    }
    this._ownsContext = false;
    this._state = null;
    this._timeBuffer = null;
    this._chromaAccum = null;
  }
}

/* ============================================================
 * 原始 PCM 流式分析（服务端 / 实时流式入口复用）
 * ============================================================ */

const STREAM_DEFAULTS = Object.freeze({
  sampleRate: 16000,
  frameSize: 2048,
  hopSize: 512,
  minFrequency: 55,
  maxFrequency: 2093,
  a4: 440,
  silenceRms: 0.004,
  pitchClarityThreshold: 0.5,
  bands: 32,
  chromaDecay: 0.995,
  keyUpdateSec: 0.6,
  tempoUpdateSec: 0.8,
});

const roundStream = (value, digits = 3) =>
  Number.isFinite(value) ? Number(value.toFixed(digits)) : null;

function computeStreamBands(spectrum, sampleRate, bandCount) {
  if (!spectrum || !spectrum.length || !(bandCount > 0)) return null;
  const bins = spectrum.length;
  const nyquist = sampleRate / 2;
  const minHz = 40;
  const out = new Array(bandCount);
  for (let i = 0; i < bandCount; i++) {
    const f0 = minHz * Math.pow(nyquist / minHz, i / bandCount);
    const f1 = minHz * Math.pow(nyquist / minHz, (i + 1) / bandCount);
    let b0 = Math.max(1, Math.floor((f0 / nyquist) * (bins - 1)));
    let b1 = Math.max(b0 + 1, Math.ceil((f1 / nyquist) * (bins - 1)));
    if (b1 > bins) b1 = bins;
    let peak = 0;
    for (let bin = b0; bin < b1; bin++) {
      if (spectrum[bin] > peak) peak = spectrum[bin];
    }
    out[i] = roundStream(peak, 3);
  }
  return out;
}

/**
 * 接受原始单声道 Float32 PCM 分片的流式分析器：push 一段采样，返回已凑满帧的分析结果。
 * 与 RealtimeAnalyzer 的区别是不依赖 Web Audio，可在 Node 服务端按客户端分片持续消费；
 * 每次返回的帧对象只带紧凑字段（pitch/loudness/chroma/timbre/bands，偶尔带 key/tempo）。
 */
export class StreamAnalyzer {
  constructor(options = {}) {
    const opts = { ...STREAM_DEFAULTS, ...options };
    const sampleRate = Number(opts.sampleRate);
    const frameSize = Number(opts.frameSize);
    const hopSize = Number(opts.hopSize);
    if (!(sampleRate > 0)) throw new RangeError('sampleRate 必须为正数');
    if (
      !Number.isInteger(frameSize) ||
      frameSize < 512 ||
      frameSize > 32768 ||
      (frameSize & (frameSize - 1)) !== 0
    ) {
      throw new RangeError('frameSize 必须是 512~32768 之间的 2 的幂');
    }
    if (!Number.isFinite(hopSize) || hopSize <= 0 || hopSize > frameSize) {
      throw new RangeError('hopSize 必须在 (0, frameSize] 范围内');
    }
    const bandCount = Number(opts.bands);
    this.options = {
      ...opts,
      sampleRate,
      frameSize,
      hopSize: Math.round(hopSize),
      bands: Math.max(0, Math.min(128, Number.isFinite(bandCount) ? Math.round(bandCount) : 32)),
    };
    this.sampleRate = sampleRate;
    this.frameSize = frameSize;
    this.hopSize = this.options.hopSize;
    this.bands = this.options.bands;
    this._frameOptions = {
      ...DEFAULT_OPTIONS,
      frameSize,
      hopSize: this.hopSize,
      minFrequency: opts.minFrequency,
      maxFrequency: opts.maxFrequency,
      a4: opts.a4,
      silenceRms: opts.silenceRms,
      pitchClarityThreshold: opts.pitchClarityThreshold,
      pitchEnabled: true,
    };
    this.reset();
  }

  reset() {
    this._state = createFrameState(this._frameOptions, this.sampleRate);
    this._buffer = new Float32Array(this.frameSize);
    this._buffered = 0;
    this._frameStartSample = 0;
    this._frameCount = 0;
    this._chromaAccum = new Float64Array(12);
    this._lastKeyTime = -Infinity;
    this.liveKey = null;
    this._fluxHistory = [];
    this._onsetTimes = [];
    this._lastOnsetTime = -Infinity;
    this._prevFlux = 0;
    this._tempo = null;
    this._lastTempoTime = -Infinity;
  }

  /** 喂入一段 Float32 PCM（任意长度），返回这次新产生的帧摘要数组 */
  push(input) {
    if (!input || !input.length) return [];
    const samples = input instanceof Float32Array ? input : Float32Array.from(input);
    const frames = [];
    let offset = 0;
    while (offset < samples.length || this._buffered >= this.frameSize) {
      if (this._buffered < this.frameSize) {
        const take = Math.min(this.frameSize - this._buffered, samples.length - offset);
        this._buffer.set(samples.subarray(offset, offset + take), this._buffered);
        this._buffered += take;
        offset += take;
      }
      if (this._buffered < this.frameSize) break;
      frames.push(this._processFrame());
      if (this.hopSize >= this.frameSize) {
        this._buffered = 0;
      } else {
        this._buffer.copyWithin(0, this.hopSize, this._buffered);
        this._buffered -= this.hopSize;
      }
      this._frameStartSample += this.hopSize;
    }
    return frames;
  }

  _processFrame() {
    const res = analyzeFrame(this._buffer, this.sampleRate, this._frameOptions, this._state, true, true);
    const time = roundStream((this._frameStartSample + this.frameSize) / this.sampleRate, 3);
    const active = res.rms >= this._frameOptions.silenceRms;
    const decay = this.options.chromaDecay;
    for (let i = 0; i < 12; i++) {
      this._chromaAccum[i] = this._chromaAccum[i] * decay + res.chroma[i] * (active ? 1 : 0);
    }
    this._frameCount++;
    const pitch = res.pitch
      ? {
          voiced: Boolean(res.pitch.voiced),
          midi: res.pitch.midi,
          note: res.pitch.full,
          frequency: roundStream(res.pitch.frequency, 1),
          cents: Math.round(res.pitch.cents),
          clarity: roundStream(res.pitch.clarity, 3),
        }
      : null;
    const frame = {
      type: 'frame',
      seq: this._frameCount,
      time,
      rms: roundStream(res.rms, 4),
      db: res.rms > 1e-8 ? roundStream(20 * Math.log10(res.rms), 1) : null,
      peak: roundStream(res.peak, 4),
      pitch,
      chroma: Array.from(res.chroma, (value) => roundStream(value, 3)),
      timbre: {
        centroidHz: Math.round(res.timbre.centroid),
        rolloffHz: Math.round(res.timbre.rolloff),
        flatness: roundStream(res.timbre.flatness, 4),
        flux: roundStream(res.timbre.flux, 4),
      },
    };
    if (this.bands > 0 && res.spectrum) {
      frame.bands = computeStreamBands(res.spectrum, this.sampleRate, this.bands);
    }

    // 实时调性：按时间间隔更新，避免每帧都跑 24 个候选
    if (time - this._lastKeyTime >= this.options.keyUpdateSec) {
      this._lastKeyTime = time;
      const key = estimateKey(this._chromaAccum);
      if (key) {
        this.liveKey = key;
        frame.key = {
          name: key.name,
          tonic: key.tonic,
          mode: key.mode,
          confidence: roundStream(key.confidence, 2),
        };
      }
    }

    // 实时粗略 BPM：flux 自适应阈值找起音，取近 12 秒起音间隔中位数
    const flux = res.timbre.flux;
    if (active) {
      this._fluxHistory.push(flux);
      const historyWindow = Math.max(4, Math.round((this.sampleRate / this.hopSize) * 1.5));
      if (this._fluxHistory.length > historyWindow) this._fluxHistory.shift();
      let sum = 0;
      let sumSq = 0;
      for (const value of this._fluxHistory) {
        sum += value;
        sumSq += value * value;
      }
      const mean = sum / this._fluxHistory.length;
      const std = Math.sqrt(Math.max(0, sumSq / this._fluxHistory.length - mean * mean));
      if (flux >= mean + std * 0.6 && flux > this._prevFlux && time - this._lastOnsetTime >= 0.12) {
        this._onsetTimes.push(time);
        this._lastOnsetTime = time;
        if (this._onsetTimes.length > 32) this._onsetTimes.shift();
      }
    }
    this._prevFlux = flux;
    if (time - this._lastTempoTime >= this.options.tempoUpdateSec) {
      this._lastTempoTime = time;
      const intervals = [];
      for (let i = 1; i < this._onsetTimes.length; i++) {
        const diff = this._onsetTimes[i] - this._onsetTimes[i - 1];
        if (diff >= 0.25 && diff <= 1.5) intervals.push(diff);
      }
      if (intervals.length >= 3) {
        const sorted = intervals.slice().sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        let bpm = 60 / median;
        while (bpm < 60) bpm *= 2;
        while (bpm > 180) bpm /= 2;
        let deviation = 0;
        for (const value of intervals) deviation += Math.abs(value - median);
        const mad = deviation / intervals.length / median;
        const confidence = clamp01(1 - mad * 2) * clamp01(intervals.length / 8);
        this._tempo = { bpm: roundStream(bpm, 1), confidence: roundStream(confidence, 2) };
        frame.tempo = this._tempo;
      }
    }
    return frame;
  }
}
