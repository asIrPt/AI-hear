#!/usr/bin/env node
/**
 * 兼容旧路径：本机热键语音输入已独立为仓库根目录的 voice-input/ 功能。
 * 这里只把参数转发给 voice-input/voice-input.mjs。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.resolve(HERE, '..', '..', 'voice-input', 'voice-input.mjs');
const child = spawn(process.execPath, [TARGET, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
});
child.on('error', (err) => {
  process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
});
child.on('close', (code) => {
  process.exit(typeof code === 'number' ? code : 1);
});
