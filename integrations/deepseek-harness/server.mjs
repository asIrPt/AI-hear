/**
 * DeepSeek Harness (dsh) MCP server for ai-hear.
 *
 * 通过 DeepSeek Harness 0.2.2-rc.5 内置的 @deepseek-ai/dsh-mcp-manager 以 stdio 方式接入。
 * 工具：
 *   analyze_music          分析本地音频/视频文件（可带 LRC）
 *   music_analyzer_health  检查分析服务
 *   music_analyzer_start   在本机启动分析服务
 *
 * 注意：stdout 是 MCP 协议通道，日志只能写 stderr。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SERVER_DIR = path.join(REPO_ROOT, 'integrations', 'server');
const DEFAULT_ENDPOINT = process.env.MUSIC_ANALYZER_URL || 'http://127.0.0.1:8787/analyze';
const MAX_FILE_BYTES = Number(process.env.AI_HEAR_FILE_LIMIT_MB || 40) * 1024 * 1024;
const VERSION = '0.4.2';

function healthUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/health`
    : `${value}/health`;
}

/** 只有本机地址才自动拉起服务，远程/容器地址不动 */
function localPortOf(endpoint) {
  try {
    const parsed = new URL(endpoint || DEFAULT_ENDPOINT);
    if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) return null;
    return Number(parsed.port) || 8787;
  } catch {
    return null;
  }
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function fetchHealth(endpoint, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(healthUrl(endpoint), { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function analyzeFile(filePath, lrcPath, endpoint, asr = true, asrUrl, title = '', artist = '', detail = 'compact', vocal = false, vocalSource = 'auto') {
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）：${absolute}`);
  }

  const buffer = await fs.readFile(absolute);
  let lrc = '';
  if (lrcPath) {
    const absoluteLrc = path.resolve(lrcPath);
    lrc = await fs.readFile(absoluteLrc, 'utf8').catch(() => {
      throw new Error(`LRC 文件不存在：${absoluteLrc}`);
    });
  }

  const url = endpoint || DEFAULT_ENDPOINT;
  let health = await fetchHealth(url);
  if (!health) {
    const port = localPortOf(url);
    if (port) {
      try {
        const started = await startServer(port);
        health = started.health;
      } catch (err) {
        throw new Error(
          `分析服务不可用：${url}，自动启动失败：${err && err.message ? err.message : err}`,
        );
      }
    }
  }
  if (!health) {
    throw new Error(
      `分析服务不可用：${url}。请先调用 music_analyzer_start，或运行 docker compose up -d / node integrations/server/server.mjs`,
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename: path.basename(absolute),
        lrc,
        asr: asr !== false,
        asrUrl,
        vocal: vocal === true,
        vocalSource,
        title,
        artist,
        detail,
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '分析服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('分析超时（300 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startServer(port) {
  const endpoint = `http://127.0.0.1:${port || 8787}/analyze`;
  const existing = await fetchHealth(endpoint);
  if (existing) return { started: false, health: existing, endpoint };

  try {
    await fs.access(path.join(SERVER_DIR, 'node_modules', 'silk-wasm'));
  } catch {
    throw new Error('分析服务依赖未安装：请先运行 cd integrations/server && npm install');
  }

  const logDir = path.join(REPO_ROOT, '.ai-hear');
  await fs.mkdir(logDir, { recursive: true });
  const logPath = path.join(logDir, 'server.log');
  const logFd = await fs.open(logPath, 'a');

  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: SERVER_DIR,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port || 8787) },
    detached: true,
    stdio: ['ignore', logFd.fd, logFd.fd],
  });
  child.unref();
  await logFd.close();
  await fs.writeFile(path.join(logDir, 'server.pid'), String(child.pid), 'utf8');

  for (let i = 0; i < 30; i++) {
    await delay(500);
    const health = await fetchHealth(endpoint);
    if (health) return { started: true, health, endpoint };
  }
  throw new Error(`分析服务启动超时，查看日志：${logPath}`);
}

const server = new McpServer({ name: 'ai-hear', version: VERSION });

server.registerTool(
  'music_analyzer_health',
  {
    title: '音乐分析服务状态',
    description: '检查本机 ai-hear 分析服务是否可用，返回版本与 ffmpeg 状态。',
    inputSchema: {
      endpoint: z.string().optional().describe('分析服务地址，默认读取 MUSIC_ANALYZER_URL'),
    },
  },
  async ({ endpoint }) => {
    const url = endpoint || DEFAULT_ENDPOINT;
    const health = await fetchHealth(url);
    if (!health) return errorResult(`分析服务不可用：${healthUrl(url)}`);
    return textResult(JSON.stringify(health, null, 2));
  },
);

server.registerTool(
  'music_analyzer_start',
  {
    title: '启动音乐分析服务',
    description:
      '在本机后台启动 ai-hear 分析服务（需要已安装 integrations/server 的依赖）。返回启动后的健康状态。',
    inputSchema: {
      port: z.number().int().min(1).max(65535).optional().describe('端口，默认 8787'),
    },
  },
  async ({ port }) => {
    try {
      const result = await startServer(port);
      return textResult(JSON.stringify(result, null, 2));
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'analyze_music',
  {
    title: '分析音乐',
    description:
      '分析本地音频/视频文件的调性、旋律、和声、节奏、音色与情感；没有 LRC 时先尝试在线歌词库，找不到再用本地 ASR 识别歌词并对齐。低置信度歌词句末会标（?）。默认用 Demucs 分离人声并单独分析音域、颤音、气声与演唱情感。支持 WAV、SILK、MP3、OGG 以及 MP4/MOV/MKV/WEBM 等视频容器（自动抽音轨）。',
    inputSchema: {
      file_path: z.string().describe('音频/视频文件的绝对路径，例如 D:/music/song.mp3 或 D:/video/clip.mp4'),
      lrc_path: z.string().optional().describe('可选，LRC 歌词文件的绝对路径'),
      endpoint: z.string().optional().describe('可选，分析服务地址'),
      asr: z.boolean().optional().describe('没有 LRC 时是否调用 ASR 识别歌词，默认 true'),
      asr_url: z.string().optional().describe('可选，ASR 服务地址，默认 http://127.0.0.1:8790/transcribe'),
      vocal: z
        .boolean()
        .optional()
        .describe('是否分离人声并单独分析音域/颤音/气声，默认 false（开启会多花几十秒）'),
      vocal_source: z
        .enum(['auto', 'mix', 'original'])
        .optional()
        .describe('人声来源：auto（清唱自动用原音频，默认）/ mix（强制 Demucs 分离）/ original（直接用原音频）'),
      title: z.string().optional().describe('可选，歌名；用于在线歌词库匹配，不填则从文件名解析'),
      artist: z.string().optional().describe('可选，歌手；用于在线歌词库匹配，不填则从文件名解析'),
      detail: z
        .enum(['compact', 'full'])
        .optional()
        .describe('返回详细程度：compact（默认，省 token）或 full'),
    },
  },
  async ({ file_path, lrc_path, endpoint, asr, asr_url, title, artist, detail, vocal, vocal_source }) => {
    try {
      const data = await analyzeFile(file_path, lrc_path, endpoint, asr, asr_url, title, artist, detail, vocal, vocal_source);
      return textResult(`${data.text}\n\n${JSON.stringify(data.result)}`);
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`ai-hear MCP server ready (v${VERSION})`);
