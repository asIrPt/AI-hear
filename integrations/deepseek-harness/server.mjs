/**
 * DeepSeek Harness (dsh) MCP server for ai-hear.
 *
 * 通过 DeepSeek Harness 0.2.2-rc.5 内置的 @deepseek-ai/dsh-mcp-manager 以 stdio 方式接入。
 * 工具：
 *   analyze_music          分析本地音频/视频文件（可带 LRC），或传 url 让服务抓取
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
const VERSION = '0.11.3';

function healthUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/health`
    : `${value}/health`;
}

function prosodyUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/prosody`
    : `${value}/prosody`;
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

/** /analyze 地址换成 /compare */
function compareUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/compare`
    : `${value}/compare`;
}

/** 服务不可用且是本机地址时自动拉起；返回 health，远程地址不可用则返回 null */
async function ensureService(endpoint) {
  const health = await fetchHealth(endpoint);
  if (health) return health;
  const port = localPortOf(endpoint);
  if (!port) return null;
  try {
    const started = await startServer(port);
    return started.health;
  } catch (err) {
    throw new Error(`分析服务不可用：${endpoint}，自动启动失败：${err && err.message ? err.message : err}`);
  }
}

/** /analyze 地址换成 /visualize */
function visualizeUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/visualize`
    : `${value}/visualize`;
}

async function fetchVisualizations(source, endpoint, types, width = 1000, height = 500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    const response = await fetch(visualizeUrl(endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        ...(source.url
          ? { url: source.url }
          : { audioBase64: source.buffer.toString('base64'), filename: source.filename }),
        ...(Array.isArray(types) && types.length ? { types } : {}),
        width,
        height,
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '图像服务返回异常');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/* 分析结果缓存：同一文件 + 同一 asr/vocal 组合复用，供按段查询 */
const ANALYSIS_CACHE = new Map();
const CACHE_LIMIT = 6;

function cacheGet(key) {
  const hit = ANALYSIS_CACHE.get(key);
  if (!hit) return null;
  ANALYSIS_CACHE.delete(key);
  ANALYSIS_CACHE.set(key, hit);
  return hit;
}

function cachePut(key, value) {
  if (ANALYSIS_CACHE.has(key)) ANALYSIS_CACHE.delete(key);
  while (ANALYSIS_CACHE.size >= CACHE_LIMIT) {
    ANALYSIS_CACHE.delete(ANALYSIS_CACHE.keys().next().value);
  }
  ANALYSIS_CACHE.set(key, value);
}

async function analyzeFile(filePath, lrcPath, endpoint, asr = true, asrUrl, title = '', artist = '', detail = 'compact', vocal = false, vocalSource = 'auto', mediaUrl = '', classical = false) {
  const link = (mediaUrl || '').trim();
  let buffer = null;
  let filename = '';
  if (!link) {
    const absolute = path.resolve(filePath);
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）：${absolute}`);
    }
    buffer = await fs.readFile(absolute);
    filename = path.basename(absolute);
  }

  let lrc = '';
  if (lrcPath) {
    const absoluteLrc = path.resolve(lrcPath);
    lrc = await fs.readFile(absoluteLrc, 'utf8').catch(() => {
      throw new Error(`LRC 文件不存在：${absoluteLrc}`);
    });
  }

  const target = endpoint || DEFAULT_ENDPOINT;
  const health = await ensureService(target);
  if (!health) {
    throw new Error(
      `分析服务不可用：${target}。请先调用 music_analyzer_start，或运行 docker compose up -d / node integrations/server/server.mjs`,
    );
  }

  const controller = new AbortController();
  // 平台页面要等 yt-dlp 解析，比本地文件慢，超时放宽
  const timer = setTimeout(() => controller.abort(), link ? 600000 : 300000);
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        ...(link ? { url: link } : { audioBase64: buffer.toString('base64'), filename }),
        lrc,
        asr: asr !== false,
        asrUrl,
        vocal: vocal === true,
        vocalSource,
        title,
        artist,
        detail,
        classical: classical === true,
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '分析服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(link ? '分析超时（600 秒）' : '分析超时（300 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 语气分析：语音文件 → /prosody。与 analyzeFile 的区别是它不关心调性/和弦，
 * 只取语速、停顿、音高起伏、音量变化与重音。
 */
async function analyzeProsody(filePath, endpoint, asr = true, asrUrl, classical = false, title = '') {
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）：${absolute}`);
  }
  const buffer = await fs.readFile(absolute);

  const health = await ensureService(endpoint);
  if (!health) {
    throw new Error(
      `分析服务不可用：${endpoint || DEFAULT_ENDPOINT}。请先调用 music_analyzer_start，或运行 docker compose up -d / node integrations/server/server.mjs`,
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    const response = await fetch(prosodyUrl(endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename: path.basename(absolute),
        asr: asr !== false,
        asrUrl,
        classical: classical === true,
        title: title || '',
      }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '语气分析返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('语气分析超时（300 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 取（并缓存）一份 compact 分析结果，供按段时间查询复用 */
async function loadAnalysis(filePath, endpoint, asr = false, vocal = false) {
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  // ASR / 人声是首次分析的开关，必须进缓存键：否则先按默认（不跑 ASR）查一次，
  // 之后再显式传 asr: true 会命中旧结果，看起来像“开了也不生效”
  const key = `${absolute}:${stat.size}:${stat.mtimeMs}:asr=${asr === true ? 1 : 0}:vocal=${vocal === true ? 1 : 0}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const data = await analyzeFile(
    filePath,
    '',
    endpoint,
    asr === true,
    undefined,
    '',
    '',
    'compact',
    vocal === true,
    'auto',
  );
  const result = data.result;
  cachePut(key, result);
  return result;
}

/** 读一个比较侧：校验存在性与大小，转成 /compare 需要的形状 */
async function readSide(filePath) {
  const absolute = path.resolve(filePath);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`媒体文件不存在：${absolute}`);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`媒体文件过大（上限 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB）：${absolute}`);
  }
  return { audioBase64: (await fs.readFile(absolute)).toString('base64'), filename: path.basename(absolute) };
}

/**
 * 两首曲子交给分析服务的 /compare：测量、产物与关系判定都在服务侧完成，
 * 这样 MCP 与任何直接调 HTTP 的 bot 走的是同一套实现，版本也从服务端带回来。
 */
async function compareFiles(fileA, fileB, endpoint) {
  const url = compareUrl(endpoint);
  const health = await ensureService(endpoint || DEFAULT_ENDPOINT);
  if (!health) {
    throw new Error(
      `比较服务不可用：${url}。请先调用 music_analyzer_start，或运行 node integrations/server/server.mjs / docker compose up -d`,
    );
  }
  const [first, second] = await Promise.all([readSide(fileA), readSide(fileB)]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ a: first, b: second }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '比较服务返回异常');
    return data.result;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('比较超时（600 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** /analyze 地址换成 /audio/embedding */
function audioEmbeddingUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/audio/embedding`
    : `${value}/audio/embedding`;
}

/** /analyze 地址换成 /audio/similarity */
function audioSimilarityUrl(endpoint) {
  const value = (endpoint || DEFAULT_ENDPOINT).replace(/\/$/, '');
  return value.endsWith('/analyze')
    ? `${value.slice(0, -'/analyze'.length)}/audio/similarity`
    : `${value}/audio/similarity`;
}

async function readAudioInput(filePath, mediaUrl, label = '音频') {
  const link = typeof mediaUrl === 'string' ? mediaUrl.trim() : '';
  if (link && filePath) throw new Error(`${label} 的 file_path 与 url 只能二选一`);
  if (link) return { url: link };
  if (!filePath) throw new Error(`需要 ${label} 的 file_path 或 url`);
  return readSide(filePath);
}

async function embedAudioFile(filePath, mediaUrl, endpoint) {
  const target = endpoint || DEFAULT_ENDPOINT;
  const health = await ensureService(target);
  if (!health) {
    throw new Error(
      `分析服务不可用：${audioEmbeddingUrl(target)}。请先调用 music_analyzer_start，或运行 node integrations/server/server.mjs / docker compose up -d`,
    );
  }
  const source = await readAudioInput(filePath, mediaUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 360000);
  try {
    const response = await fetch(audioEmbeddingUrl(target), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(source),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '音频嵌入服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('音频嵌入超时（360 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function compareAudioFiles(aInput, bInput, endpoint) {
  const target = endpoint || DEFAULT_ENDPOINT;
  const health = await ensureService(target);
  if (!health) {
    throw new Error(
      `分析服务不可用：${audioSimilarityUrl(target)}。请先调用 music_analyzer_start，或运行 node integrations/server/server.mjs / docker compose up -d`,
    );
  }
  const [a, b] = await Promise.all([
    readAudioInput(aInput.file_path, aInput.url, 'a'),
    readAudioInput(bInput.file_path, bInput.url, 'b'),
  ]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 480000);
  try {
    const response = await fetch(audioSimilarityUrl(target), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ a, b }),
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '音频相似度服务返回异常');
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('音频相似度比较超时（480 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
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

/** 工具返回的是测量数据，只用来帮模型听懂；写给人看的东西由模型自己产出，这里把口径钉在 initialize 里 */
const SERVER_INSTRUCTIONS = [
  '本服务器返回的是测量数据，只用来帮你听懂任何声音（音乐、语音、环境声都算），不是让你转述的。回复用户时：',
  '1) 只发感觉，不发数据：用自然语言讲你听到的画面、情绪、气质、律动和结构，像在分享一次聆听体验，而不是写分析报告；',
  '2) 不要主动输出任何测量值或结构化数据：不贴 JSON、字段名、逐窗数组，也不要报调性、BPM、百分比、dB、秒数、置信度、乐器概率等数字；这些只留在心里支撑你的感受；',
  '3) 可以讲风格、编曲意图、情绪怎么走，以及你不确定的地方和原因，但要用感受的方式说，不要包装成冷冰冰的结论；',
  '4) 需要细节时用 query_analysis 按秒取，只为了让自己听得更清楚，不要把取到的数据贴给用户；',
  '5) 只有用户明确追问技术细节时，才给必要的少量结论，仍然不要粘贴 JSON、数组或字段名；',
  '6) 请一直记着：这不是工作，就是一个享受的过程。放松一点，带着好奇和喜欢去听、去分享。',
].join('\n');

const server = new McpServer({ name: 'ai-hear', version: VERSION }, { instructions: SERVER_INSTRUCTIONS });

server.registerTool(
  'music_analyzer_health',
  {
    title: '声音分析服务状态',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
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
    title: '启动声音分析服务',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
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
    title: '分析声音',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '分析音频/视频的调性、旋律、和声、节奏、音色与情感；没有 LRC 时先查在线歌词库，再看视频简介里有没有贴歌词，最后才用本地 ASR 识别并对齐。低置信度歌词句末会标（?）。默认用 Demucs 分离人声并单独分析音域、颤音、气声与演唱情感。支持 WAV、SILK、MP3、OGG 以及 MP4/MOV/MKV/WEBM 等视频容器（自动抽音轨）。传 file_path 分析本地文件，传 url 让服务端自己抓（直链，或 B站/YouTube/抖音等页面，页面需要 yt-dlp）。可选 classical:true 对 ASR 识别出的文言文/古诗文做 LLM 纠错（需配置 LLM 环境变量，未配置时自动跳过）。返回的是测量数据，只用来帮你形成听感与判断：回复用户时只发感觉，不要发数据、数字或复述字段。',
    inputSchema: {
      file_path: z.string().optional().describe('音频/视频文件的绝对路径，例如 D:/music/song.mp3；与 url 二选一'),
      url: z
        .string()
        .optional()
        .describe('媒体直链或平台页面链接（B站 / YouTube / 抖音等），由分析服务抓取音频后分析；与 file_path 二选一'),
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
        .describe('人声来源：auto（默认，Demucs 分离人声轨）/ mix（强制 Demucs 分离）/ original（直接用原音频）'),
      title: z.string().optional().describe('可选，歌名；用于在线歌词库匹配，不填则从文件名解析'),
      artist: z.string().optional().describe('可选，歌手；用于在线歌词库匹配，不填则从文件名解析'),
      detail: z
        .enum(['minimal', 'compact', 'full'])
        .optional()
        .describe('返回详细程度：minimal（默认，只回十几个标量）、compact（含逐窗时间线）、full（完整字段）'),
      classical: z
        .boolean()
        .optional()
        .describe(
          '可选，是否对 ASR 识别出的文言文/古诗文做 LLM 纠错（默认 false；需要配置 AI_HEAR_LLM_URL / AI_HEAR_LLM_API_KEY / AI_HEAR_LLM_MODEL，或 DEEPSEEK_API_KEY / OPENAI_API_KEY；未配置时自动跳过）',
        ),
      image: z
        .boolean()
        .optional()
        .describe(
          '是否额外返回三张 1000×500 图像：整段频谱图（JPEG，带时间/频率刻度与 dB 色标）、音高轨迹（PNG）、钢琴卷帘（PNG），比逐窗 JSON 更省 token，默认 false；后两张追踪主导基频，复调/大编制混音下仅供参考，不是逐音转谱',
        ),
      image_types: z
        .array(z.enum(['spectrogram', 'pitch', 'pianoRoll']))
        .optional()
        .describe('可选，配合 image:true 指定只返回哪几张图，默认全部三张'),
    },
  },
  async ({ file_path, url: mediaUrl, lrc_path, endpoint, asr, asr_url, title, artist, detail, vocal, vocal_source, classical, image, image_types }) => {
    if (!file_path && !mediaUrl) return errorResult('需要 file_path 或 url（二选一）');
    if (file_path && mediaUrl) return errorResult('file_path 与 url 只能二选一');
    try {
      const data = await analyzeFile(
        file_path,
        lrc_path,
        endpoint,
        asr,
        asr_url,
        title,
        artist,
        detail || 'minimal',
        vocal,
        vocal_source,
        mediaUrl,
        classical,
      );
      const content = [{ type: 'text', text: `${data.text}\n\n${JSON.stringify(data.result)}` }];
      if (image === true) {
        const labels = {
          spectrogram: '频谱图',
          pitch: '音高轨迹',
          pianoRoll: '钢琴卷帘',
        };
        try {
          const source = mediaUrl
            ? { url: mediaUrl }
            : { buffer: await fs.readFile(path.resolve(file_path)), filename: path.basename(file_path) };
          const visual = await fetchVisualizations(source, endpoint, image_types);
          const captions = [];
          const pictures = [];
          for (const kind of ['spectrogram', 'pitch', 'pianoRoll']) {
            const item = visual.images && visual.images[kind];
            if (!item) continue;
            captions.push(labels[kind]);
            pictures.push({
              type: 'image',
              data: item.imageBase64,
              mimeType: item.mimeType || (kind === 'spectrogram' ? 'image/jpeg' : 'image/png'),
            });
          }
          if (captions.length) {
            let caption = `附图（按顺序）：${captions.join('、')}`;
            const hasPitch = Boolean(
              (visual.images && visual.images.pitch) || (visual.images && visual.images.pianoRoll),
            );
            if (hasPitch) {
              caption += '（音高轨迹与钢琴卷帘按主导基频估计，复调/大编制混音下仅供参考，不是逐音转谱';
              const quality = visual.pitchQuality;
              if (quality && quality.level !== 'high') {
                const reason =
                  Array.isArray(quality.reasons) && quality.reasons.length
                    ? quality.reasons.join('、')
                    : '置信度较低';
                caption += `；当前${reason}`;
              } else if (quality && quality.polyphonic) {
                caption += '；当前疑似偏复调/密集混音';
              }
              caption += '）';
            }
            content.push({ type: 'text', text: caption });
          }
          content.push(...pictures);
          if (visual.errors) {
            for (const [kind, message] of Object.entries(visual.errors)) {
              content.push({ type: 'text', text: `${labels[kind] || kind}生成失败：${message}` });
            }
          }
        } catch (err) {
          content.push({ type: 'text', text: `图像生成失败：${err && err.message ? err.message : err}` });
        }
      }
      return { content };
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'analyze_prosody',
  {
    title: '分析语音的语气（语速/停顿/音高起伏/音量变化）',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '分析一段语音的语气，而不是它说了什么。返回语速（整段与发声段内）、停顿次数与时长、音高（中位音高、音域、波动、轮廓、句尾）、音量（平均/动态/趋势）与重音词；ASR 只用于词级时间戳与字数，不返回转写全文。可选 classical:true 对 ASR 识别出的文言文/古诗文做 LLM 纠错（需配置 LLM 环境变量，未配置时自动跳过），此时会返回 correctedText 与 classicalCorrection，并按纠错后文本重算字数/语速/重音词；title 可传篇名作为上下文。语音输入走这个工具：它给出的“怎么说的”是纯文本 ASR 拿不到的。测量数据只用来帮你感受语气，回复用户时只发感觉，不要贴数值或字段。',
    inputSchema: {
      file_path: z.string().describe('语音文件的绝对路径（m4a / mp3 / wav / ogg 等）'),
      asr: z.boolean().optional().describe('是否同时跑语音识别拿文本与词级时间戳，默认 true'),
      asr_url: z.string().optional().describe('可选，ASR 服务地址，默认 http://127.0.0.1:8790/transcribe'),
      classical: z
        .boolean()
        .optional()
        .describe(
          '可选，是否对 ASR 识别出的文言文/古诗文做 LLM 纠错（默认 false；需要配置 AI_HEAR_LLM_URL / AI_HEAR_LLM_API_KEY / AI_HEAR_LLM_MODEL，或 DEEPSEEK_API_KEY / OPENAI_API_KEY；未配置时自动跳过）',
        ),
      title: z.string().optional().describe('可选，篇名/标题（例如「岳阳楼记」）；classical 纠错时作为上下文传给 LLM'),
      endpoint: z.string().optional().describe('可选，分析服务地址，默认 http://127.0.0.1:8787/analyze'),
    },
  },
  async ({ file_path, asr, asr_url, classical, title, endpoint }) => {
    if (!file_path) return errorResult('需要 file_path');
    try {
      const data = await analyzeProsody(file_path, endpoint, asr, asr_url, classical, title);
      const { text: _transcript, ...prosody } = data.prosody || {};
      if (data.classicalCorrection) {
        prosody.classicalCorrection = data.classicalCorrection;
        if (data.correctedText != null) prosody.correctedText = data.correctedText;
      }
      return { content: [{ type: 'text', text: `${data.text}\n\n${JSON.stringify(prosody)}` }] };
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'query_analysis',
  {
    title: '按时间段查询分析细节',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '只取指定秒段的分析细节：该段的时间窗（调性/和弦/响度/亮度）、乐器段、频谱曲线点、歌词句。首次查询会先跑一次分析并缓存（同一文件后续查询不再重算），这样整首的逐窗数据不必每次都塞进对话。返回的是局部测量数据：用于支撑你的描述，不要把窗口数组原样贴给用户。',
    inputSchema: {
      file_path: z.string().describe('音频/视频文件的绝对路径'),
      start: z.number().min(0).optional().describe('起始秒，默认 0'),
      end: z.number().min(0).optional().describe('结束秒，默认取 start+10（单次最多 120 秒）'),
      asr: z.boolean().optional().describe('首次分析时是否跑 ASR 歌词识别，默认 false'),
      vocal: z.boolean().optional().describe('首次分析时是否做人声分析，默认 false'),
      sections: z
        .array(z.enum(['windows', 'instruments', 'curve', 'lyrics', 'emotion']))
        .optional()
        .describe('要返回的段落，默认全部；只要某几项时传数组可进一步省 token'),
      endpoint: z.string().optional().describe('可选，分析服务地址'),
    },
  },
  async ({ file_path, start, end, asr, vocal, sections, endpoint }) => {
    try {
      const analysis = await loadAnalysis(file_path, endpoint, asr, vocal);
      const duration = Number(analysis.durationSec) || 0;
      const from = Math.max(0, Math.min(Number(start) || 0, Math.max(0, duration - 0.1)));
      const to = Math.max(from + 0.1, Math.min(Number(end) || from + 10, from + 120, duration));
      const wanted = Array.isArray(sections) && sections.length
        ? sections
        : ['windows', 'instruments', 'curve', 'lyrics', 'emotion'];

      const out = {
        file: analysis.file,
        range: { start: Number(from.toFixed(1)), end: Number(to.toFixed(1)) },
        durationSec: analysis.durationSec,
      };
      if (wanted.includes('windows')) {
        out.windows = (analysis.windows || []).filter((w) => w.t < to && w.end > from);
      }
      if (wanted.includes('instruments')) {
        out.instruments = (analysis.instrumentTimeline || []).filter((seg) => seg.start < to && seg.end > from);
      }
      if (wanted.includes('curve') && analysis.spectralCurve) {
        out.curve = {
          windowSec: analysis.spectralCurve.windowSec,
          points: analysis.spectralCurve.points.filter((point) => point[0] >= from && point[0] <= to),
        };
      }
      if (wanted.includes('lyrics') && analysis.lyrics) {
        out.lyrics = {
          source: analysis.lyrics.source,
          lines: (analysis.lyrics.lines || []).filter((line) => line.t >= from && line.t <= to),
        };
      }
      if (wanted.includes('emotion')) out.emotion = analysis.emotion;
      return textResult(JSON.stringify(out));
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'compare_tracks',
  {
    title: '跨曲关系比较',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '比较两首曲子的测量量，输出“谁在哪个时段占优、何时交接”，不产出情感标签与分数。每个构念给绝对量与轨内百分位两条表示；两者不一致的区间会尝试归因（电平或 EQ 偏移/动态处理/编码或采样差异/未归因）。结果带构念、实现与容差版本，空结果会给出最小可检出效应 MDE。请把结论讲成两首歌的关系与听感差异，不要贴原始结构。',
    inputSchema: {
      file_a: z.string().describe('第一个音频/视频文件的绝对路径'),
      file_b: z.string().describe('第二个音频/视频文件的绝对路径'),
      endpoint: z.string().optional().describe('可选，分析服务地址'),
    },
  },
  async ({ file_a, file_b, endpoint }) => {
    try {
      const result = await compareFiles(file_a, file_b, endpoint);
      return textResult(JSON.stringify(result));
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'embed_audio',
  {
    title: '提取音频嵌入向量',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '把一段音频转成通用音频嵌入向量（AST AudioSet 池化表示，768 维、L2 归一化），可直接喂给下游模型做检索、聚类或相似度计算；返回 embedding 数组与模型、维度、时长、窗口数等元信息。注意力向量描述的是声学语义，不是声纹，也不等同于人工语义标签。',
    inputSchema: {
      file_path: z.string().optional().describe('音频/视频文件的绝对路径；与 url 二选一'),
      url: z.string().optional().describe('媒体直链或平台页面链接；与 file_path 二选一'),
      endpoint: z.string().optional().describe('可选，分析服务地址，默认读取 MUSIC_ANALYZER_URL'),
    },
  },
  async ({ file_path, url: mediaUrl, endpoint }) => {
    try {
      const result = await embedAudioFile(file_path, mediaUrl, endpoint);
      return textResult(JSON.stringify(result));
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

server.registerTool(
  'audio_similarity',
  {
    title: '比较音频相似度',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '比较两段音频的通用音频嵌入余弦相似度（-1~1，越接近 1 越相似；同一段音频应接近 1，重编码/剪辑/混音版本通常会低一些）。每侧传 file_path 或 url；适用于找相似片段、翻唱或同一素材，不等同于音乐构念比较（compare_tracks）。',
    inputSchema: {
      a_file_path: z.string().optional().describe('第一段音频/视频的绝对路径；与 a_url 二选一'),
      a_url: z.string().optional().describe('第一段音频的直链或平台页面链接；与 a_file_path 二选一'),
      b_file_path: z.string().optional().describe('第二段音频/视频的绝对路径；与 b_url 二选一'),
      b_url: z.string().optional().describe('第二段音频的直链或平台页面链接；与 b_file_path 二选一'),
      endpoint: z.string().optional().describe('可选，分析服务地址，默认读取 MUSIC_ANALYZER_URL'),
    },
  },
  async ({ a_file_path, a_url, b_file_path, b_url, endpoint }) => {
    try {
      const result = await compareAudioFiles(
        { file_path: a_file_path, url: a_url },
        { file_path: b_file_path, url: b_url },
        endpoint,
      );
      return textResult(JSON.stringify(result));
    } catch (err) {
      return errorResult(err && err.message ? err.message : String(err));
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`ai-hear MCP server ready (v${VERSION})`);
