#!/usr/bin/env node
/**
 * 为命令行 AI 工具写入 ai-hear MCP 配置。
 *
 * 支持：
 *   codex   OpenAI Codex CLI      ~/.codex/config.toml（[mcp_servers.ai-hear]）
 *   claude  Claude Code           <仓库>/.mcp.json（项目级）
 *   grok    Grok Build            <仓库>/.cursor/mcp.json（项目级，Grok Build 读取 Cursor 配置）
 *
 * 用法：
 *   node integrations/cli-agents/setup.mjs --target codex
 *   node integrations/cli-agents/setup.mjs --target claude
 *   node integrations/cli-agents/setup.mjs --target grok
 *   node integrations/cli-agents/setup.mjs --target all
 *   node integrations/cli-agents/setup.mjs --target codex --print
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MCP_DIR = path.join(REPO_ROOT, 'integrations', 'deepseek-harness');
const SERVER_DIR = path.join(REPO_ROOT, 'integrations', 'server');
const SERVER_PATH = path.join(MCP_DIR, 'server.mjs').replace(/\\/g, '/');
const VERSION = '0.6.17';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    if (['print', 'help'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`ai-hear CLI 智能体 MCP 安装器

用法：
  node integrations/cli-agents/setup.mjs --target <codex|claude|grok|all> [--print] [--out <path>]

codex   写入 ~/.codex/config.toml 的 [mcp_servers.ai-hear]
claude  写入 <仓库>/.mcp.json（项目级）
grok    写入 <仓库>/.cursor/mcp.json（项目级，Grok Build 读取 Cursor 配置）

--print  只打印配置，不写文件
--out    写入指定文件（覆盖默认位置，codex 也用同一个参数）
`);
  process.exit(0);
}

const target = String(args.target || '').toLowerCase();
if (!['codex', 'claude', 'grok', 'all'].includes(target)) {
  printJson({ ok: false, error: '请用 --target codex|claude|grok|all' });
  process.exit(1);
}

const endpoint = args.endpoint || 'http://127.0.0.1:8787/analyze';
const asrUrl = args['asr-url'] || 'http://127.0.0.1:8790/transcribe';

const serverEntry = {
  command: 'node',
  args: [SERVER_PATH],
  env: {
    MUSIC_ANALYZER_URL: endpoint,
    ASR_URL: asrUrl,
  },
};

const jsonConfig = {
  mcpServers: {
    'ai-hear': serverEntry,
  },
};

const tomlBlock = `[mcp_servers.ai-hear]
command = "node"
args = ["${SERVER_PATH}"]
env = { MUSIC_ANALYZER_URL = "${endpoint}", ASR_URL = "${asrUrl}" }
`;

function defaultPath(name) {
  if (name === 'codex') {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return path.join(home, 'config.toml');
  }
  if (name === 'claude') return path.join(REPO_ROOT, '.mcp.json');
  return path.join(REPO_ROOT, '.cursor', 'mcp.json');
}

function backup(file) {
  if (!fs.existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, `${file}.bak-${stamp}`);
}

function writeJson(file, config, name) {
  let existing = {};
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
      existing = raw ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`现有配置不是合法 JSON：${file}`);
    }
    backup(file);
  }
  const merged = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers || {}),
      'ai-hear': serverEntry,
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return { target: name, file, format: 'json' };
}

function writeToml(file) {
  let existing = '';
  if (fs.existsSync(file)) {
    existing = fs.readFileSync(file, 'utf8');
    backup(file);
  }
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === '[mcp_servers.ai-hear]');
  const block = tomlBlock.trimEnd().split('\n');
  let next;
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !lines[end].trimStart().startsWith('[')) end += 1;
    next = [...lines.slice(0, start), ...block, ...lines.slice(end)].join('\n');
  } else {
    const prefix = existing ? `${existing.replace(/\s*$/, '')}\n\n` : '';
    next = `${prefix}${tomlBlock}`;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next, 'utf8');
  return { target: 'codex', file, format: 'toml' };
}

function ensureDependencies() {
  const installed = {};
  for (const [name, dir, marker] of [
    ['mcp', MCP_DIR, path.join('node_modules', '@modelcontextprotocol', 'sdk')],
    ['server', SERVER_DIR, path.join('node_modules', 'silk-wasm')],
  ]) {
    if (fs.existsSync(path.join(dir, marker))) continue;
    const result = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-audit', '--no-fund'],
      { cwd: dir, stdio: 'inherit' },
    );
    if (result.error || result.status !== 0) {
      throw new Error(`${name} 依赖安装失败，请在 ${dir} 运行 npm install`);
    }
    installed[name] = true;
  }
  return installed;
}

const targets = target === 'all' ? ['codex', 'claude', 'grok'] : [target];

if (args.print) {
  const payload = {};
  for (const name of targets) {
    payload[name] = name === 'codex' ? tomlBlock : jsonConfig;
  }
  printJson(payload);
  process.exit(0);
}

try {
  const dependenciesInstalled = ensureDependencies();
  const written = [];
  for (const name of targets) {
    const file = args.out ? path.resolve(args.out) : defaultPath(name);
    written.push(name === 'codex' ? writeToml(file) : writeJson(file, jsonConfig, name));
  }
  printJson({
    ok: true,
    version: VERSION,
    server: SERVER_PATH,
    endpoint,
    asrUrl,
    dependenciesInstalled,
    written,
    nextSteps: [
      '重启对应的 CLI，或在其中执行 /mcp 查看工具列表',
      '分析服务没启动时会自动拉起 8787；歌词和乐器/人声分析需要 8790',
      '验证：让 CLI 分析 D:/music/song.mp3 的调性和情感',
    ],
  });
} catch (err) {
  printJson({
    ok: false,
    error: err && err.message ? err.message : String(err),
    config: jsonConfig,
    toml: tomlBlock,
  });
  process.exit(1);
}
