#!/usr/bin/env node
/**
 * 为 WorkBuddy 写入 MCP 配置，让 WorkBuddy 直接调用 ai-hear 分析音频。
 *
 * WorkBuddy 的 MCP 配置文件：
 *   用户级  ~/.workbuddy/mcp.json        （默认，所有项目复用）
 *   项目级  <项目>/.workbuddy/mcp.json   （--project）
 *
 * 用法：
 *   node integrations/workbuddy/setup.mjs
 *   node integrations/workbuddy/setup.mjs --project
 *   node integrations/workbuddy/setup.mjs --print
 *   node integrations/workbuddy/setup.mjs --out C:\path\to\mcp.json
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
const VERSION = '0.6.13';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    if (['print', 'project', 'help'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`ai-hear WorkBuddy MCP 安装器

用法：
  node integrations/workbuddy/setup.mjs [--project] [--out <mcp.json>] [--print]

默认写入用户级配置：${path.join(os.homedir(), '.workbuddy', 'mcp.json')}
--project    写入当前仓库的项目级配置 .workbuddy/mcp.json
--out <path> 写入指定文件
--print      只打印配置，不写文件
`);
  process.exit(0);
}

const endpoint = args.endpoint || 'http://127.0.0.1:8787/analyze';
const asrUrl = args['asr-url'] || 'http://127.0.0.1:8790/transcribe';

const serverConfig = {
  command: 'node',
  args: [SERVER_PATH],
  env: {
    MUSIC_ANALYZER_URL: endpoint,
    ASR_URL: asrUrl,
  },
};
const fullConfig = {
  mcpServers: {
    'ai-hear': serverConfig,
  },
};

if (args.print) {
  printJson(fullConfig);
  process.exit(0);
}

const outPath = args.out
  ? path.resolve(args.out)
  : args.project
    ? path.join(REPO_ROOT, '.workbuddy', 'mcp.json')
    : path.join(os.homedir(), '.workbuddy', 'mcp.json');

let dependenciesInstalled = false;
const marker = path.join(MCP_DIR, 'node_modules', '@modelcontextprotocol', 'sdk');
if (!fs.existsSync(marker)) {
  const result = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['install', '--no-audit', '--no-fund'],
    { cwd: MCP_DIR, stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) {
    printJson({
      ok: false,
      error: '安装 MCP server 依赖失败，请先在 integrations/deepseek-harness 运行 npm install',
      config: fullConfig,
    });
    process.exit(1);
  }
  dependenciesInstalled = true;
}

// 分析服务本身的依赖也一并装好，否则第一次分析还要手动 npm install
let serverDependenciesInstalled = false;
let serverDependencyWarning = null;
const serverMarker = path.join(SERVER_DIR, 'node_modules', 'silk-wasm');
if (!fs.existsSync(serverMarker)) {
  const result = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['install', '--no-audit', '--no-fund'],
    { cwd: SERVER_DIR, stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) {
    serverDependencyWarning = `分析服务依赖安装失败，请手动运行：cd ${SERVER_DIR} && npm install`;
  } else {
    serverDependenciesInstalled = true;
  }
}

let existing = {};
if (fs.existsSync(outPath)) {
  try {
    const raw = fs.readFileSync(outPath, 'utf8').replace(/^\uFEFF/, '').trim();
    existing = raw ? JSON.parse(raw) : {};
  } catch {
    printJson({
      ok: false,
      error: `现有配置不是合法 JSON：${outPath}，请先手动检查`,
      config: fullConfig,
    });
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(outPath, `${outPath}.bak-${stamp}`);
}

const merged = {
  ...existing,
  mcpServers: {
    ...(existing.mcpServers || {}),
    'ai-hear': serverConfig,
  },
};

try {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
} catch (err) {
  printJson({
    ok: false,
    error: `写入失败：${err.message}`,
    config: merged,
    hint: '可在 WorkBuddy 的「连接器 → 自定义连接器 → 配置 MCP」中手动粘贴上面的 config',
  });
  process.exit(1);
}

printJson({
  ok: true,
  version: VERSION,
  out: outPath,
  server: SERVER_PATH,
  endpoint,
  asrUrl,
  dependenciesInstalled,
  serverDependenciesInstalled,
  ...(serverDependencyWarning ? { warning: serverDependencyWarning } : {}),
  nextSteps: [
    '重启 WorkBuddy，或在 MCP 设置里刷新该服务器',
    '直接让它分析音频即可：分析服务没启动时插件会自动拉起（首次约几秒）',
    '对 WorkBuddy 说：分析 D:/music/song.mp3 的调性和情感',
  ],
  notes: [
    '乐器时间线需要 ASR 服务（8790）提供 Demucs 分轨与 AST 分类，否则回退 JS 启发式',
    'WAV / SILK 不需要 ffmpeg；MP3 / OGG / FLAC 等需要本机安装 ffmpeg',
    '分析完全在本地完成，音频不会上传',
  ],
});
