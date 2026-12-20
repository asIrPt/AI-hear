#!/usr/bin/env node
/**
 * 命令行入口：不经过 HTTP，直接把分析结果输出为 JSON。
 *
 * 用法：
 *   node analyze.mjs <音频/视频文件> [--lrc 歌词.lrc] [--asr] [--classical]
 *
 * --asr       没有 LRC 时调用本地 ASR 服务（默认 http://127.0.0.1:8790/transcribe）
 * --classical 对 ASR 识别出的文言文/古诗文做 LLM 纠错（需要配置 LLM 环境变量）
 */
import { readFile } from 'node:fs/promises';
import { analyzeBuffer, buildSummary } from './analyze-core.mjs';

const args = process.argv.slice(2);
let input = null;
let lrcPath = null;
let asr = false;
let classical = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--lrc') {
    lrcPath = args[++i];
  } else if (args[i] === '--asr') {
    asr = true;
  } else if (args[i] === '--classical') {
    classical = true;
  } else if (!args[i].startsWith('--')) {
    input = args[i];
  }
}

if (!input) {
  console.error('用法: node analyze.mjs <音频/视频文件> [--lrc 歌词.lrc] [--asr] [--classical]');
  process.exit(1);
}

try {
  const buffer = await readFile(input);
  const lrc = lrcPath ? await readFile(lrcPath, 'utf8') : '';
  const { analysis, alignment, asr: asrResult } = await analyzeBuffer({
    buffer,
    filename: input,
    lrc,
    asr,
    classical,
  });
  const filename = input.split(/[\\/]/).pop() || 'audio';
  const summary = buildSummary(analysis, alignment, filename, asrResult);
  console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
  process.exit(1);
}
