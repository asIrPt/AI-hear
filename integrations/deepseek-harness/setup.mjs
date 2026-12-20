#!/usr/bin/env node
/**
 * 为 DeepSeek Harness 0.2.2-rc.5 生成 MCP 管理器配置。
 *
 * 这个版本内置 @deepseek-ai/dsh-mcp-manager，MCP 服务器通过
 * Settings → MCP 管理 的 config.servers 配置，不修改 cordis.patch.yml。
 *
 * 用法：
 *   node setup.mjs
 *   node setup.mjs --out mcp-ai-hear.json
 *   node setup.mjs --endpoint http://127.0.0.1:8787/analyze
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(HERE, 'server.mjs').replace(/\\/g, '/');
const VERSION = '0.6.15';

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
  console.log(`DeepSeek Harness MCP 管理器配置生成器

目标：dsh 0.2.2-rc.5（内置 @deepseek-ai/dsh-mcp-manager）

用法：
  node setup.mjs [--out <json>] [--endpoint <url>] [--asr-url <url>]

默认只打印配置；--out 会把 servers.ai-hear 条目写入 JSON 文件，便于导入。
不要修改 cordis.patch.yml。
`);
  process.exit(0);
}

const endpoint = args.endpoint || 'http://127.0.0.1:8787/analyze';
const asrUrl = args['asr-url'] || 'http://127.0.0.1:8790/transcribe';

const entry = {
  transport: 'stdio',
  command: 'node',
  args: [SERVER_PATH],
  env: {
    MUSIC_ANALYZER_URL: endpoint,
    ASR_URL: asrUrl,
  },
  enabled: true,
};

const yaml = `mcp:
  servers:
    ai-hear:
      transport: stdio
      command: node
      args:
        - "${SERVER_PATH}"
      env:
        MUSIC_ANALYZER_URL: "${endpoint}"
        ASR_URL: "${asrUrl}"
      enabled: true
`;

const config = { 'ai-hear': entry };

try {
  const marker = path.join(HERE, 'node_modules', '@modelcontextprotocol', 'sdk');
  let depsInstalled = false;
  if (!fs.existsSync(marker)) {
    const result = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-audit', '--no-fund'],
      { cwd: HERE, stdio: 'inherit' },
    );
    if (result.error || result.status !== 0) {
      throw new Error('安装 MCP server 依赖失败，请在 integrations/deepseek-harness 运行 npm install');
    }
    depsInstalled = true;
  }

  // 分析服务的依赖同样装好，配合 analyze_music 自动拉起
  const serverDir = path.join(HERE, '..', 'server');
  let serverDepsInstalled = false;
  if (!fs.existsSync(path.join(serverDir, 'node_modules', 'silk-wasm'))) {
    const result = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-audit', '--no-fund'],
      { cwd: serverDir, stdio: 'inherit' },
    );
    if (result.error || result.status !== 0) {
      throw new Error('安装分析服务依赖失败，请在 integrations/server 运行 npm install');
    }
    serverDepsInstalled = true;
  }

  if (args.out) {
    fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  printJson({
    ok: true,
    version: VERSION,
    target: 'DeepSeek Harness 应用 0.2.2-rc.5',
    manager: '@deepseek-ai/dsh-mcp-manager',
    server: SERVER_PATH,
    endpoint,
    asrUrl,
    dependenciesInstalled: depsInstalled,
    serverDependenciesInstalled: serverDepsInstalled,
    out: args.out ? path.resolve(args.out) : null,
    config,
    yaml,
    instructions: [
      '在 DeepSeek Harness 中打开 Settings → MCP 管理',
      '添加服务器，名称填 ai-hear，传输方式选 stdio',
      '按上面的 yaml 填写 command/args/env（或导入 --out 生成的 JSON）',
      '不要修改 cordis.patch.yml',
      '保存后新开对话，工具名形如 mcp__ai-hear__analyze_music',
    ],
    toolNames: [
      'mcp__ai-hear__analyze_music',
      'mcp__ai-hear__music_analyzer_health',
      'mcp__ai-hear__music_analyzer_start',
      'mcp__ai-hear__query_analysis',
      'mcp__ai-hear__compare_tracks',
    ],
  });
} catch (err) {
  printJson({ ok: false, error: err && err.message ? err.message : String(err) });
  process.exit(1);
}
