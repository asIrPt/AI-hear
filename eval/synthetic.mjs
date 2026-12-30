/**
 * 内置确定性合成评测集：不依赖外部下载，覆盖调性、BPM、噪声门控、音高、复调判定与音色启发式。
 * 它是回归基准（自测），数值不能当作真实录音上的公开准确率；真实数据集通过 eval/run.mjs --manifest 接入。
 */
import { analyzeChannelData, NOTE_NAMES } from '../music-analyzer.js';
import { assessPitchQuality } from '../integrations/server/visualize-core.mjs';
import {
  binaryClassification,
  multiClassAccuracy,
  round,
  sortedQuantile,
  tempoMatches,
} from './core.mjs';

const SAMPLE_RATE = 16000;
const ANALYSIS_OPTIONS = { frameSize: 2048, hopSize: 512 };

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function midiToHz(midi) {
  return 440 * 2 ** ((midi - 69) / 12);
}

function addTone(target, startSample, samples, frequency, amplitude, harmonics, envelope) {
  const phases = harmonics.map((h, index) => (index * 0.37) % (Math.PI * 2));
  for (let i = 0; i < samples; i++) {
    const index = startSample + i;
    if (index < 0 || index >= target.length) continue;
    const t = i / SAMPLE_RATE;
    const duration = samples / SAMPLE_RATE;
    let env = 1;
    if (envelope === 'decay') env = Math.exp(-t * 2.2) * Math.min(1, t / 0.005);
    else if (envelope === 'piano') env = Math.exp(-t * 3.8) * Math.min(1, t / 0.004) * Math.min(1, (duration - t) / 0.03);
    else if (envelope === 'sustain') env = Math.min(1, t / 0.12) * Math.min(1, Math.max(0, (duration - t) / 0.12));
    else if (typeof envelope === 'number') env = Math.exp(-t * envelope) * Math.min(1, t / 0.004);
    let value = 0;
    for (let k = 0; k < harmonics.length; k++) {
      const partial = k + 1;
      if (frequency * partial >= SAMPLE_RATE / 2) break;
      value += harmonics[k] * Math.sin(2 * Math.PI * frequency * partial * t + phases[k]);
    }
    target[index] += amplitude * env * value;
  }
}

function synthKeyClip(tonicIndex, mode) {
  const durationSec = 6;
  const pcm = new Float32Array(Math.round(durationSec * SAMPLE_RATE));
  const triad = mode === 'major' ? [0, 4, 7] : [0, 3, 7];
  const progression = [0, 5, 7, 0];
  const chordSec = durationSec / progression.length;
  progression.forEach((degree, chordIndex) => {
    const start = Math.round(chordIndex * chordSec * SAMPLE_RATE);
    const length = Math.round(chordSec * SAMPLE_RATE);
    const rootMidi = 48 + tonicIndex + degree;
    addTone(pcm, start, length, midiToHz(rootMidi - 12), 0.28, [1, 0.25], 'sustain');
    for (const offset of triad) {
      addTone(pcm, start, length, midiToHz(rootMidi + offset), 0.22, [1, 0.45, 0.22, 0.1], 'sustain');
    }
  });
  return pcm;
}

function synthClickTrack(bpm, durationSec = 8) {
  const pcm = new Float32Array(Math.round(durationSec * SAMPLE_RATE));
  const beatSec = 60 / bpm;
  for (let beat = 0; beat * beatSec < durationSec; beat++) {
    const start = Math.round(beat * beatSec * SAMPLE_RATE);
    const kickLength = Math.round(0.16 * SAMPLE_RATE);
    for (let i = 0; i < kickLength && start + i < pcm.length; i++) {
      const t = i / SAMPLE_RATE;
      const freq = 130 * Math.exp(-t * 22) + 45;
      pcm[start + i] += 0.85 * Math.exp(-t * 24) * Math.sin(2 * Math.PI * freq * t);
    }
    const hatStart = Math.round((beat + 0.5) * beatSec * SAMPLE_RATE);
    const rand = lcg(1000 + beat);
    for (let i = 0; i < Math.round(0.04 * SAMPLE_RATE) && hatStart + i < pcm.length; i++) {
      pcm[hatStart + i] += 0.12 * (rand() * 2 - 1) * Math.exp(-(i / SAMPLE_RATE) * 80);
    }
  }
  return pcm;
}

function synthWhiteNoise(seconds = 3, seed = 42) {
  const pcm = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  const rand = lcg(seed);
  for (let i = 0; i < pcm.length; i++) pcm[i] = (rand() * 2 - 1) * 0.2;
  return pcm;
}

function synthPureTone(freq = 440, seconds = 3) {
  const pcm = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = 0.4 * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE);
  }
  return pcm;
}

function synthMelody(notes) {
  const totalSec = notes.reduce((sum, note) => sum + note.seconds, 0);
  const pcm = new Float32Array(Math.round(totalSec * SAMPLE_RATE));
  let cursor = 0;
  for (const note of notes) {
    const samples = Math.round(note.seconds * SAMPLE_RATE);
    addTone(pcm, Math.round(cursor * SAMPLE_RATE), samples, midiToHz(note.midi), 0.35, [1, 0.4, 0.2, 0.1], 'sustain');
    cursor += note.seconds;
  }
  return { pcm, segments: notes.map((note, index) => ({ ...note, index })) };
}

function synthVocalLikeSolo() {
  const pcm = new Float32Array(6 * SAMPLE_RATE);
  const phrases = [
    [220, 220, 233, 220],
    [247, 233, 220, 0],
    [196, 220, 233, 247],
    [233, 220, 220, 0],
  ];
  let cursor = 0;
  for (const phrase of phrases) {
    for (const midi of phrase) {
      if (midi === 0) {
        cursor += 0.25;
        continue;
      }
      const duration = 0.32;
      const start = Math.round(cursor * SAMPLE_RATE);
      const length = Math.round(duration * SAMPLE_RATE);
      const base = midiToHz(midi);
      for (let i = 0; i < length && start + i < pcm.length; i++) {
        const t = i / SAMPLE_RATE;
        const vibrato = 1 + 0.012 * Math.sin(2 * Math.PI * 5.2 * t);
        const env = Math.min(1, t / 0.02) * Math.min(1, Math.max(0, (duration - t) / 0.04));
        let value = 0;
        for (let k = 0; k < 5; k++) {
          value += Math.exp(-k * 0.55) * Math.sin(2 * Math.PI * base * (k + 1) * vibrato * t);
        }
        pcm[start + i] += 0.16 * env * value;
      }
      cursor += duration + 0.04;
    }
  }
  return pcm;
}

function synthPolyMix() {
  const pcm = new Float32Array(8 * SAMPLE_RATE);
  const rand = lcg(777);
  const chordRoots = [48, 53, 55, 48];
  chordRoots.forEach((root, index) => {
    const start = Math.round(index * 2 * SAMPLE_RATE);
    const length = 2 * SAMPLE_RATE;
    for (const offset of [0, 4, 7]) {
      addTone(pcm, start, length, midiToHz(root + offset), 0.14, [1, 0.5, 0.3, 0.15], 'sustain');
    }
    // 上层快速旋律：每 0.25 秒换音，制造主导基频竞争与碎片音
    for (let step = 0; step < 8; step++) {
      const midi = 60 + [0, 4, 7, 12, 7, 4, 9, 2][(index + step) % 8];
      const noteStart = start + Math.round(step * 0.25 * SAMPLE_RATE);
      addTone(pcm, noteStart, Math.round(0.2 * SAMPLE_RATE), midiToHz(midi), 0.18, [1, 0.5, 0.25], 'decay');
    }
    // 低音与鼓点
    addTone(pcm, start, length, midiToHz(root - 12), 0.2, [1, 0.3], 'sustain');
    for (let beat = 0; beat < 4; beat++) {
      const hit = start + Math.round(beat * 0.5 * SAMPLE_RATE);
      for (let i = 0; i < Math.round(0.04 * SAMPLE_RATE) && hit + i < pcm.length; i++) {
        pcm[hit + i] += 0.1 * (rand() * 2 - 1) * Math.exp(-(i / SAMPLE_RATE) * 70);
      }
    }
  });
  return pcm;
}

function synthTimbreClip(kind) {
  const duration = 4;
  const pcm = new Float32Array(duration * SAMPLE_RATE);
  if (kind === '钢琴') {
    const notes = [60, 64, 67, 72, 67, 64, 60, 67];
    notes.forEach((midi, index) => {
      addTone(
        pcm,
        Math.round(index * 0.5 * SAMPLE_RATE),
        Math.round(0.48 * SAMPLE_RATE),
        midiToHz(midi),
        0.32,
        [1, 0.45, 0.28, 0.16, 0.09, 0.05],
        'piano',
      );
    });
  } else if (kind === '弦乐') {
    const notes = [60, 64, 67, 64];
    notes.forEach((midi, index) => {
      addTone(
        pcm,
        Math.round(index * 1 * SAMPLE_RATE),
        Math.round(0.95 * SAMPLE_RATE),
        midiToHz(midi),
        0.28,
        [1, 0.5, 0.35, 0.22, 0.12, 0.06],
        'sustain',
      );
    });
  } else if (kind === '贝斯') {
    const notes = [33, 33, 40, 38];
    notes.forEach((midi, index) => {
      addTone(
        pcm,
        Math.round(index * 1 * SAMPLE_RATE),
        Math.round(0.9 * SAMPLE_RATE),
        midiToHz(midi),
        0.45,
        [1, 0.25, 0.08],
        'sustain',
      );
    });
  } else if (kind === '鼓/打击乐') {
    const rand = lcg(99);
    for (let beat = 0; beat < 16; beat++) {
      const start = Math.round(beat * 0.25 * SAMPLE_RATE);
      if (beat % 4 === 0) {
        for (let i = 0; i < Math.round(0.18 * SAMPLE_RATE) && start + i < pcm.length; i++) {
          const t = i / SAMPLE_RATE;
          pcm[start + i] += 0.8 * Math.exp(-t * 22) * Math.sin(2 * Math.PI * (120 * Math.exp(-t * 18) + 50) * t);
        }
      } else {
        const len = Math.round(0.07 * SAMPLE_RATE);
        for (let i = 0; i < len && start + i < pcm.length; i++) {
          pcm[start + i] += 0.35 * (rand() * 2 - 1) * Math.exp(-(i / SAMPLE_RATE) * 45);
        }
      }
    }
  } else if (kind === '管乐') {
    const notes = [62, 66, 69, 74];
    notes.forEach((midi, index) => {
      addTone(
        pcm,
        Math.round(index * 1 * SAMPLE_RATE),
        Math.round(0.95 * SAMPLE_RATE),
        midiToHz(midi),
        0.26,
        [1, 0.1, 0.55, 0.08, 0.3, 0.05, 0.16],
        'sustain',
      );
    });
  } else if (kind === '合成器') {
    const notes = [60, 64, 67, 72];
    notes.forEach((midi, index) => {
      addTone(
        pcm,
        Math.round(index * 1 * SAMPLE_RATE),
        Math.round(0.95 * SAMPLE_RATE),
        midiToHz(midi),
        0.24,
        [1, 0.7, 0.55, 0.42, 0.34, 0.28, 0.22, 0.18, 0.14, 0.11],
        'sustain',
      );
    });
  }
  return pcm;
}

function analyzePcm(pcm, options = ANALYSIS_OPTIONS) {
  return analyzeChannelData(pcm, SAMPLE_RATE, options);
}

export function runKeySuite() {
  const cases = [];
  for (const mode of ['major', 'minor']) {
    for (let tonic = 0; tonic < 12; tonic++) {
      const truth = `${NOTE_NAMES[tonic]} ${mode === 'major' ? '大调' : '小调'}`;
      const pcm = synthKeyClip(tonic, mode);
      const analysis = analyzePcm(pcm);
      const pred = analysis.key ? analysis.key.name : null;
      cases.push({ id: `key-${NOTE_NAMES[tonic]}-${mode}`, truth, pred });
    }
  }
  const result = multiClassAccuracy(cases, 2);
  return {
    suite: 'key',
    description: '24 段合成 I–IV–V–I 大小调进行，主调命中率（合成基准）',
    total: result.total,
    top1Accuracy: result.top1Accuracy,
    failures: result.failures,
  };
}

export function runTempoSuite() {
  const bpms = [60, 75, 90, 100, 120, 140, 160];
  const cases = bpms.map((bpm) => {
    const analysis = analyzePcm(synthClickTrack(bpm), { frameSize: 2048, hopSize: 512 });
    const estimated = analysis.rhythm ? analysis.rhythm.bpm : null;
    const match = tempoMatches(estimated, bpm, 0.04);
    return { bpm, estimated: estimated == null ? null : round(estimated, 1), ...match };
  });
  const hits = cases.filter((item) => item.match).length;
  const octaveHits = cases.filter((item) => item.match || item.octaveMatch).length;
  return {
    suite: 'tempo',
    description: '7 档 60–160 BPM 合成鼓点，BPM 估计误差 ≤4%（及允许半/倍速的八度容差命中率）',
    total: cases.length,
    hitRate: round(hits / cases.length),
    octaveToleranceHitRate: round(octaveHits / cases.length),
    cases,
  };
}

export function runNoiseSuite() {
  const samples = [
    { id: 'white-noise-1', truth: true, pcm: synthWhiteNoise(3, 11) },
    { id: 'white-noise-2', truth: true, pcm: synthWhiteNoise(3, 29) },
    { id: 'silence', truth: false, pcm: new Float32Array(3 * SAMPLE_RATE) },
    { id: 'pure-tone', truth: false, pcm: synthPureTone(440, 3) },
    { id: 'music-chords', truth: false, pcm: synthKeyClip(0, 'major') },
  ].map((item) => {
    const analysis = analyzePcm(item.pcm);
    return {
      id: item.id,
      truth: item.truth,
      pred: Boolean(analysis.noise && analysis.noise.detected),
    };
  });
  const metrics = binaryClassification(
    samples.map((item) => item.truth),
    samples.map((item) => item.pred),
  );
  return {
    suite: 'noise',
    description: '白噪声 vs 静音/纯音/和弦音乐，噪声门控二分类',
    ...metrics,
    cases: samples,
  };
}

export function runPitchSuite() {
  const melodies = [
    [
      { midi: 60, seconds: 1 },
      { midi: 64, seconds: 1 },
      { midi: 67, seconds: 1 },
      { midi: 72, seconds: 1 },
    ],
    [
      { midi: 48, seconds: 1 },
      { midi: 52, seconds: 1 },
      { midi: 55, seconds: 1 },
      { midi: 60, seconds: 1 },
    ],
    [
      { midi: 69, seconds: 0.75 },
      { midi: 71, seconds: 0.75 },
      { midi: 72, seconds: 0.75 },
      { midi: 74, seconds: 0.75 },
      { midi: 76, seconds: 0.75 },
    ],
  ];
  const errors = [];
  let frames = 0;
  for (const notes of melodies) {
    const { pcm, segments } = synthMelody(notes);
    const analysis = analyzePcm(pcm);
    const timeline = analysis.pitch && Array.isArray(analysis.pitch.timeline) ? analysis.pitch.timeline : [];
    let cursor = 0;
    const bounds = segments.map((segment) => {
      const start = cursor;
      cursor += segment.seconds;
      return { start, end: cursor, midi: segment.midi };
    });
    for (const point of timeline) {
      if (!point || !point.voiced || !(point.frequency > 0)) continue;
      const segment = bounds.find((item) => point.time >= item.start + 0.08 && point.time <= item.end - 0.08);
      if (!segment) continue;
      const target = midiToHz(segment.midi);
      errors.push(Math.abs(1200 * Math.log2(point.frequency / target)));
      frames++;
    }
  }
  const within50 = errors.filter((error) => error <= 50).length;
  return {
    suite: 'pitch',
    description: '3 段纯音旋律（C3–E5），逐帧音高误差（音分）；合成基准只验证单声部准确性',
    total: frames,
    medianAbsCents: errors.length ? round(sortedQuantile(errors, 0.5), 1) : null,
    p90AbsCents: errors.length ? round(sortedQuantile(errors, 0.9), 1) : null,
    within50Cents: errors.length ? round(within50 / errors.length) : null,
  };
}

export function runPolyphonySuite() {
  const samples = [
    { id: 'solo-pure-melody', truth: false, pcm: synthMelody([{ midi: 60, seconds: 1 }, { midi: 64, seconds: 1 }, { midi: 67, seconds: 1 }, { midi: 72, seconds: 1 }]).pcm },
    { id: 'solo-vocal-like', truth: false, pcm: synthVocalLikeSolo() },
    { id: 'solo-sustained', truth: false, pcm: synthTimbreClip('弦乐') },
    { id: 'poly-chords-and-fast-melody', truth: true, pcm: synthPolyMix() },
    { id: 'poly-key-chords', truth: true, pcm: synthKeyClip(0, 'major') },
  ].map((item) => {
    const analysis = analyzePcm(item.pcm);
    const quality = assessPitchQuality(analysis);
    return {
      id: item.id,
      truth: item.truth,
      pred: Boolean(quality.polyphonic),
      quality,
    };
  });
  const metrics = binaryClassification(
    samples.map((item) => item.truth),
    samples.map((item) => item.pred),
  );
  return {
    suite: 'polyphony',
    description: '单人旋律/拟人声/独奏弦乐 vs 复调和弦混音，音高可靠度的复调标记二分类（含单人语音不误报）',
    ...metrics,
    cases: samples.map((item) => ({
      id: item.id,
      truth: item.truth,
      pred: item.pred,
      level: item.quality.level,
      reasons: item.quality.reasons,
    })),
  };
}

export function runTimbreSuite() {
  const kinds = ['钢琴', '弦乐', '贝斯', '鼓/打击乐', '管乐', '合成器'];
  const pairs = kinds.map((kind) => {
    const analysis = analyzePcm(synthTimbreClip(kind));
    const instruments = analysis.instruments || {};
    const pred = instruments.primary || '不确定';
    const candidates = (instruments.candidates || []).map((item) => item.name);
    return { id: `timbre-${kind}`, truth: kind, pred, candidates };
  });
  const result = multiClassAccuracy(pairs, 3);
  return {
    suite: 'timbre',
    description: '6 类合成音色片段（钢琴/弦乐/贝斯/鼓/管乐/合成器），启发式乐器分类 top-1/top-3；合成基准，不代表真实录音准确率',
    total: result.total,
    top1Accuracy: result.top1Accuracy,
    top3Accuracy: result.topKAccuracy,
    failures: result.failures,
  };
}

export function runSyntheticBenchmark({ suites = null } = {}) {
  const names = suites && suites.length
    ? suites
    : ['key', 'tempo', 'noise', 'pitch', 'polyphony', 'timbre'];
  const runners = {
    key: runKeySuite,
    tempo: runTempoSuite,
    noise: runNoiseSuite,
    pitch: runPitchSuite,
    polyphony: runPolyphonySuite,
    timbre: runTimbreSuite,
  };
  const results = {};
  const startedAt = Date.now();
  for (const name of names) {
    const runner = runners[name];
    if (!runner) continue;
    const t0 = Date.now();
    const result = runner();
    result.elapsedMs = Date.now() - t0;
    results[name] = result;
  }
  return {
    name: 'synthetic-baseline',
    description: '确定性合成回归基准（非公开真实录音准确率）',
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    suites: results,
  };
}

export { SAMPLE_RATE as SYNTHETIC_SAMPLE_RATE };
