#!/usr/bin/env node
/**
 * 评测集入口：
 *   node eval/run.mjs                         运行内置确定性合成基准
 *   node eval/run.mjs --suite key,tempo       只跑指定合成子集
 *   node eval/run.mjs --manifest <json>       跑外部标注数据集（真实录音/歌词参考文本）
 *   node eval/run.mjs --json eval/results/synthetic-baseline.json
 *
 * 自定义清单格式（JSON）：
 * {
 *   "name": "my-eval",
 *   "items": [
 *     { "type": "key", "id": "song-1", "audio": "audio/song1.mp3", "key": "C 大调" },
 *     { "type": "tempo", "id": "song-1", "audio": "audio/song1.mp3", "bpm": 120 },
 *     { "type": "noise", "id": "noise-1", "audio": "audio/noise1.wav", "noise": true },
 *     { "type": "polyphony", "id": "mix-1", "audio": "audio/mix1.mp3", "polyphonic": true },
 *     { "type": "instrument", "id": "piano-1", "audio": "audio/piano.mp3", "instrument": "钢琴" },
 *     { "type": "pitch", "id": "melody-1", "audio": "audio/melody.wav",
 *       "notes": [{ "start": 0, "end": 1, "midi": 60 }] },
 *     { "type": "lyrics", "id": "song-1", "audio": "audio/song1.mp3",
 *       "reference": "人工校对后的歌词文本" }
 *   ]
 * }
 * audio 路径相对清单文件所在目录；lyrics 需要 ASR 服务（默认 http://127.0.0.1:8790/transcribe，可用 --asr-url 改）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSyntheticBenchmark } from './synthetic.mjs';
import {
  aggregateErrorRates,
  average,
  binaryClassification,
  characterErrorRate,
  multiClassAccuracy,
  round,
  sortedQuantile,
  tempoMatches,
  wordErrorRate,
} from './core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = { suites: null, manifest: null, json: null, asrUrl: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (item === '--help' || item === '-h') args.help = true;
    else if (item === '--quiet') args.quiet = true;
    else if (item === '--suite') args.suites = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (item === '--manifest') args.manifest = argv[++i];
    else if (item === '--json') args.json = argv[++i];
    else if (item === '--asr-url') args.asrUrl = argv[++i];
  }
  return args;
}

async function currentVersion() {
  try {
    return (await fs.readFile(path.join(ROOT, 'VERSION'), 'utf8')).trim();
  } catch {
    return null;
  }
}

async function requestTranscription(buffer, filename, item, asrUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(process.env.EVAL_ASR_TIMEOUT_MS) || 600000);
  try {
    const response = await fetch(asrUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename,
        ...(item.language ? { language: item.language } : {}),
        ...(item.speech === true ? { speech: true } : {}),
        ...(item.demucs === false ? { demucs: false } : {}),
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || `ASR 服务返回 ${response.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function keyLabelOf(item) {
  if (item.key) return String(item.key);
  if (item.tonic && item.mode) {
    return `${item.tonic} ${item.mode === 'major' ? '大调' : item.mode === 'minor' ? '小调' : item.mode}`;
  }
  return null;
}

function pitchErrorsFor(analysis, notes) {
  const timeline = analysis && analysis.pitch && Array.isArray(analysis.pitch.timeline)
    ? analysis.pitch.timeline
    : [];
  const segments = (Array.isArray(notes) ? notes : [])
    .filter((note) => note && Number.isFinite(note.midi) && Number.isFinite(note.start) && Number.isFinite(note.end))
    .map((note) => ({ ...note, midi: Number(note.midi) }));
  const errors = [];
  for (const point of timeline) {
    if (!point || !point.voiced || !(point.frequency > 0)) continue;
    const segment = segments.find((item) => point.time >= item.start + 0.05 && point.time <= item.end - 0.05);
    if (!segment) continue;
    const target = 440 * 2 ** ((segment.midi - 69) / 12);
    errors.push(Math.abs(1200 * Math.log2(point.frequency / target)));
  }
  return errors;
}

async function runExternalBenchmark(manifestPath, { asrUrl, suites = null }) {
  const main = await import('../integrations/server/analyze-core.mjs');
  const { assessPitchQuality } = await import('../integrations/server/visualize-core.mjs');
  const absoluteManifest = path.resolve(manifestPath);
  const manifestDir = path.dirname(absoluteManifest);
  const manifest = JSON.parse((await fs.readFile(absoluteManifest, 'utf8')).replace(/^\uFEFF/, ''));
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  const wanted = suites && suites.length ? new Set(suites) : null;
  const groups = new Map();
  for (const item of items) {
    if (!item || !item.type) continue;
    const type = String(item.type).toLowerCase();
    if (wanted && !wanted.has(type)) continue;
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(item);
  }

  const results = {};
  const startedAt = Date.now();
  const audioCache = new Map();
  const loadAnalysis = async (item) => {
    const audioPath = path.resolve(manifestDir, item.audio);
    if (audioCache.has(audioPath)) return audioCache.get(audioPath);
    const buffer = await fs.readFile(audioPath);
    const { analysis } = await main.analyzeBuffer({
      buffer,
      filename: path.basename(audioPath),
      lrc: '',
      asr: false,
      instruments: false,
      vocal: false,
    });
    audioCache.set(audioPath, analysis);
    return analysis;
  };
  const loadBuffer = async (item) => {
    const audioPath = path.resolve(manifestDir, item.audio);
    return { buffer: await fs.readFile(audioPath), filename: path.basename(audioPath) };
  };

  for (const [type, entries] of groups.entries()) {
    const t0 = Date.now();
    if (type === 'key') {
      const pairs = [];
      for (const item of entries) {
        const truth = keyLabelOf(item);
        if (!truth) continue;
        const analysis = await loadAnalysis(item);
        pairs.push({ id: item.id, truth, pred: analysis.key ? analysis.key.name : null });
      }
      const acc = multiClassAccuracy(pairs, 1);
      results.key = {
        suite: 'key',
        description: '外部数据集：调性命中率（top-1）',
        total: acc.total,
        top1Accuracy: acc.top1Accuracy,
        failures: acc.failures,
      };
    } else if (type === 'tempo') {
      const cases = [];
      for (const item of entries) {
        if (!Number.isFinite(Number(item.bpm))) continue;
        const analysis = await loadAnalysis(item);
        const estimated = analysis.rhythm ? analysis.rhythm.bpm : null;
        cases.push({ id: item.id, bpm: Number(item.bpm), estimated: estimated == null ? null : round(estimated, 1), ...tempoMatches(estimated, Number(item.bpm), 0.04) });
      }
      results.tempo = {
        suite: 'tempo',
        description: '外部数据集：BPM ±4% 与八度容差命中率',
        total: cases.length,
        hitRate: cases.length ? round(cases.filter((c) => c.match).length / cases.length) : null,
        octaveToleranceHitRate: cases.length ? round(cases.filter((c) => c.match || c.octaveMatch).length / cases.length) : null,
        cases,
      };
    } else if (type === 'noise' || type === 'polyphony') {
      const cases = [];
      for (const item of entries) {
        const analysis = await loadAnalysis(item);
        const truth = type === 'noise' ? Boolean(item.noise) : Boolean(item.polyphonic);
        const pred = type === 'noise'
          ? Boolean(analysis.noise && analysis.noise.detected)
          : Boolean(assessPitchQuality(analysis).polyphonic);
        cases.push({ id: item.id, truth, pred });
      }
      const metrics = binaryClassification(cases.map((c) => c.truth), cases.map((c) => c.pred));
      results[type] = {
        suite: type,
        description: type === 'noise' ? '外部数据集：噪声门控二分类' : '外部数据集：音高复调标记二分类',
        ...metrics,
        cases,
      };
    } else if (type === 'instrument') {
      const pairs = [];
      for (const item of entries) {
        const truth = item.instrument || item.label;
        if (!truth) continue;
        const analysis = await loadAnalysis(item);
        const instruments = analysis.instruments || {};
        pairs.push({
          id: item.id,
          truth,
          pred: instruments.primary || '不确定',
          candidates: (instruments.candidates || []).map((candidate) => candidate.name),
        });
      }
      const acc = multiClassAccuracy(pairs, 3);
      results.instrument = {
        suite: 'instrument',
        description: '外部数据集：启发式乐器分类 top-1 / top-3',
        total: acc.total,
        top1Accuracy: acc.top1Accuracy,
        top3Accuracy: acc.topKAccuracy,
        failures: acc.failures,
      };
    } else if (type === 'pitch') {
      const allErrors = [];
      let frames = 0;
      for (const item of entries) {
        const analysis = await loadAnalysis(item);
        const errors = pitchErrorsFor(analysis, item.notes);
        allErrors.push(...errors);
        frames += errors.length;
      }
      results.pitch = {
        suite: 'pitch',
        description: '外部数据集：按参考音符片段统计逐帧音高音分误差',
        total: frames,
        medianAbsCents: allErrors.length ? round(sortedQuantile(allErrors, 0.5), 1) : null,
        p90AbsCents: allErrors.length ? round(sortedQuantile(allErrors, 0.9), 1) : null,
        within50Cents: allErrors.length ? round(allErrors.filter((v) => v <= 50).length / allErrors.length) : null,
      };
    } else if (type === 'lyrics') {
      const serviceUrl = asrUrl || manifest.asrUrl || process.env.EVAL_ASR_URL || 'http://127.0.0.1:8790/transcribe';
      const rows = [];
      const failures = [];
      for (const item of entries) {
        const reference = item.reference || item.referenceText || '';
        if (!reference) continue;
        try {
          const { buffer, filename } = await loadBuffer(item);
          const data = await requestTranscription(buffer, filename, item, serviceUrl);
          const hypothesis = data.text || '';
          const cer = characterErrorRate(reference, hypothesis);
          const wer = wordErrorRate(reference, hypothesis);
          const row = {
            id: item.id,
            cer: cer.cer,
            edits: cer.edits,
            referenceLength: cer.referenceLength,
            wer: wer.wer,
            hypothesis: hypothesis.slice(0, 200),
          };
          rows.push(row);
          if ((cer.cer || 0) > 0.3) failures.push(row);
        } catch (err) {
          failures.push({ id: item.id, error: err && err.message ? err.message : String(err) });
        }
      }
      const aggregate = aggregateErrorRates(rows.filter((row) => row.cer != null));
      results.lyrics = {
        suite: 'lyrics',
        description: '外部数据集：ASR 歌词字符错误率 CER / 词错误率 WER（需 ASR 服务）',
        ...aggregate,
        macroWer: rows.length ? round(average(rows.map((row) => row.wer)) ?? 0) : null,
        items: rows,
        failures,
      };
    } else {
      results[type] = { suite: type, skipped: true, reason: `不支持的评测类型：${type}` };
    }
    if (results[type] && !results[type].skipped) results[type].elapsedMs = Date.now() - t0;
  }
  return {
    name: manifest.name || path.basename(absoluteManifest),
    description: manifest.description || '外部标注数据集评测',
    version: await currentVersion(),
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    suites: results,
  };
}

function printSummary(report) {
  console.log(`\n${report.name}${report.version ? ` v${report.version}` : ''} — ${report.description}`);
  for (const [name, result] of Object.entries(report.suites)) {
    if (result.skipped) {
      console.log(`- ${name}: skipped (${result.reason})`);
      continue;
    }
    const parts = [];
    for (const key of [
      'total',
      'top1Accuracy',
      'top3Accuracy',
      'hitRate',
      'octaveToleranceHitRate',
      'accuracy',
      'precision',
      'recall',
      'f1',
      'medianAbsCents',
      'p90AbsCents',
      'within50Cents',
      'cer',
      'macroCer',
      'microCer',
      'macroWer',
      'count',
      'edits',
      'referenceLength',
    ]) {
      if (result[key] !== undefined) parts.push(`${key}=${result[key]}`);
    }
    if (result.failures && result.failures.length) parts.push(`failures=${result.failures.length}`);
    console.log(`- ${name}: ${parts.join(' ')}`);
  }
  console.log(`耗时 ${report.elapsedMs} ms\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法：
  node eval/run.mjs [--suite key,tempo,noise,pitch,polyphony,timbre]
  node eval/run.mjs --manifest <manifest.json> [--suite key,tempo,lyrics,...] [--asr-url http://127.0.0.1:8790/transcribe]
  node eval/run.mjs --json eval/results/synthetic-baseline.json --quiet

说明：
  不带 --manifest 时运行内置确定性合成基准（回归自测，不代表真实录音准确率）。
  带 --manifest 时运行外部标注数据集；清单里 audio 路径相对清单文件所在目录。`);
    return;
  }
  const report = args.manifest
    ? await runExternalBenchmark(args.manifest, { asrUrl: args.asrUrl, suites: args.suites })
    : runSyntheticBenchmark({ suites: args.suites });
  if (!report.version) report.version = await currentVersion();
  if (args.json) {
    const outPath = path.resolve(args.json);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    if (!args.quiet) console.log(`JSON 写入 ${outPath}`);
  }
  if (!args.quiet) printSummary(report);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
