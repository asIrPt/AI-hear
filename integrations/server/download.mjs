/**
 * 把 URL 变成能送进分析内核的音频字节。
 *
 * 两条路：
 *   1. 直链（.mp3/.mp4/.m4a/... 或 content-type 是 audio/video）直接抓字节，不依赖外部程序；
 *   2. 其余链接当页面处理，交给 yt-dlp 解析（B站 / YouTube / 抖音等），产出音频文件再读回来。
 *
 * 环境变量：
 *   AI_HEAR_URL_LIMIT_MB   下载上限，默认 40（与 /analyze 的媒体上限一致）
 *   AI_HEAR_URL_TIMEOUT    下载超时秒数，默认 180
 *   YT_DLP                 yt-dlp 可执行文件路径（默认找 PATH，再找 ASR 的 venv）
 *   AI_HEAR_PROXY          代理地址，如 http://127.0.0.1:7890；不设时读 HTTPS_PROXY / HTTP_PROXY，
 *                          Windows 上再退回系统代理设置（Node 的 fetch 不走系统代理，YouTube 这类站点必须靠它）
 *   AI_HEAR_ALLOW_PRIVATE_URL=1  允许抓本机/内网地址（默认拒绝，防 SSRF）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UA = 'ai-hear (+https://github.com/asIrPt/ai-hear)';
const DEFAULT_LIMIT_MB = Number(process.env.AI_HEAR_URL_LIMIT_MB || 40);
const DEFAULT_TIMEOUT_SEC = Number(process.env.AI_HEAR_URL_TIMEOUT || 180);

/** 能直接当文件抓的扩展名；m3u8 / mpd 是播放列表，必须交给 yt-dlp 拼 */
const MEDIA_EXT = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|weba|mp4|m4v|mov|mkv|webm|avi|flv|ts)(\?|#|$)/i;
const PLAYLIST_EXT = /\.(m3u8|mpd)(\?|#|$)/i;

/** 本模块会被复制到 trae-plugin/server，所以仓库根要往上找，不能按固定层级算 */
function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function looksLikeUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === '::1' || host === '::' || /^(fe80|fc|fd)/i.test(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 只放行 http(s) 公网地址；本机/内网要显式开 AI_HEAR_ALLOW_PRIVATE_URL */
export function assertFetchableUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw).trim());
  } catch {
    throw new Error(`链接格式不对：${raw}`);
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('只支持 http / https 链接');
  if (process.env.AI_HEAR_ALLOW_PRIVATE_URL !== '1' && isPrivateHost(parsed.hostname)) {
    throw new Error(
      `拒绝抓取本机/内网地址：${parsed.hostname}（如确实需要，设 AI_HEAR_ALLOW_PRIVATE_URL=1）`,
    );
  }
  return parsed;
}

function nameFromUrl(parsed) {
  const base = decodeURIComponent(parsed.pathname.split('/').pop() || '');
  return base && /\.[a-z0-9]{2,5}$/i.test(base) ? base : 'download';
}

function normalizeProxy(value) {
  let raw = String(value || '').trim();
  if (!raw) return null;
  // 系统代理可能是 "http=127.0.0.1:7890;https=127.0.0.1:7890" 这种按协议分列
  const match = raw.match(/(?:^|;)(?:https?|socks\d?)=([^;]+)/i);
  if (match) raw = match[1].trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  return raw.replace(/\/$/, '');
}

let proxyResolved;
/**
 * 找代理：AI_HEAR_PROXY → HTTPS_PROXY / HTTP_PROXY / ALL_PROXY → Windows 系统代理。
 * Node 的 fetch 不读系统代理，YouTube 这类站点只能靠 yt-dlp 带着 --proxy 去抓。
 */
export function resolveProxy() {
  if (proxyResolved !== undefined) return proxyResolved;
  proxyResolved = null;
  const fromEnv =
    process.env.AI_HEAR_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  if (fromEnv) {
    proxyResolved = normalizeProxy(fromEnv);
    return proxyResolved;
  }
  if (process.platform === 'win32') {
    const query = spawnSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    const text = query.status === 0 ? query.stdout || '' : '';
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(text);
    const server = text.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
    if (enabled && server) proxyResolved = normalizeProxy(server[1]);
  }
  return proxyResolved;
}

function limitMessage(bytes, limit) {
  return `下载内容过大：${(bytes / 1024 / 1024).toFixed(1)}MB（上限 ${Math.round(limit / 1024 / 1024)}MB，可用 AI_HEAR_URL_LIMIT_MB 调整）`;
}

/** 直链抓字节；不是媒体（例如 HTML 页面）时返回 null，让调用方转去 yt-dlp */
async function fetchDirect(parsed, limitBytes, timeoutSec) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    const response = await fetch(parsed.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': UA, accept: 'audio/*,video/*,application/octet-stream,*/*;q=0.8' },
    });
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}（${parsed.hostname}）`);

    const type = (response.headers.get('content-type') || '').toLowerCase();
    const looksMedia =
      /^(audio\/|video\/|application\/(ogg|octet-stream|x-mpegurl|vnd\.apple\.mpegurl))/.test(type) ||
      MEDIA_EXT.test(parsed.pathname);
    if (!looksMedia) {
      // 是网页，不是媒体文件，交给 yt-dlp
      await response.body?.cancel?.().catch(() => {});
      return null;
    }

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && declared > limitBytes) throw new Error(limitMessage(declared, limitBytes));

    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limitBytes) throw new Error(limitMessage(size, limitBytes));
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('直链返回了空内容');
    return { buffer, filename: nameFromUrl(parsed), via: 'direct', contentType: type || null };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`下载超时（${timeoutSec} 秒）：${parsed.hostname}`);
    // 连不上（DNS / RST / 需要代理）不是"链接内容有问题"，标出来让调用方换 yt-dlp 再试
    if (err && (err.name === 'TypeError' || err.cause)) {
      const reason = (err.cause && err.cause.message) || err.message;
      const network = new Error(`直连 ${parsed.hostname} 失败：${reason}`);
      network.network = true;
      throw network;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function ytDlpCandidates() {
  const list = [];
  if (process.env.YT_DLP) list.push({ command: process.env.YT_DLP, args: [], label: process.env.YT_DLP });
  list.push({ command: 'yt-dlp', args: [], label: 'yt-dlp' });
  const root = findRepoRoot(HERE);
  if (root) {
    const python = process.platform === 'win32'
      ? path.join(root, 'integrations', 'asr', '.venv', 'Scripts', 'python.exe')
      : path.join(root, 'integrations', 'asr', '.venv', 'bin', 'python');
    if (fs.existsSync(python)) list.push({ command: python, args: ['-m', 'yt_dlp'], label: `${python} -m yt_dlp` });
  }
  return list;
}

let ytDlpResolved;
/** 找可用的 yt-dlp：PATH → YT_DLP → ASR venv 里的 python -m yt_dlp，结果缓存 */
export function resolveYtDlp() {
  if (ytDlpResolved !== undefined) return ytDlpResolved;
  ytDlpResolved = null;
  for (const candidate of ytDlpCandidates()) {
    const probe = spawnSync(candidate.command, [...candidate.args, '--version'], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });
    if (probe.status === 0 && /\d{4}\.\d{1,2}\.\d{1,2}/.test(probe.stdout || '')) {
      ytDlpResolved = { ...candidate, version: (probe.stdout || '').trim() };
      break;
    }
  }
  return ytDlpResolved;
}

function runProcess(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`yt-dlp 超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 200000) stdout = stdout.slice(-200000);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`无法运行 yt-dlp：${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ stdout, stderr });
      const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const reason = lines.length ? lines[lines.length - 1] : `退出码 ${code}`;
      return reject(new Error(`yt-dlp 解析失败：${reason.replace(/^ERROR:\s*/i, '')}`));
    });
  });
}

const NO_YTDLP =
  '这个链接不是直链，需要用 yt-dlp 解析：请安装 yt-dlp（pip install yt-dlp 或 winget install yt-dlp），' +
  '或者用环境变量 YT_DLP 指定它的路径';

/** 用 yt-dlp 下载最佳音频轨到临时目录，读完即删；proxy 只在直连失败时才会传 */
async function fetchWithYtDlp(parsed, limitBytes, timeoutSec, proxy = null) {
  const ytdlp = resolveYtDlp();
  if (!ytdlp) throw new Error(NO_YTDLP);

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-hear-url-'));
  try {
    const args = [
      ...ytdlp.args,
      '-f', 'bestaudio/best',
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--no-part',
      '--socket-timeout', '20',
      '--retries', '3',
      '--max-filesize', String(limitBytes),
    ];
    if (proxy) args.push('--proxy', proxy);
    // 顺手把元数据与人工字幕落盘：简介里常贴歌词，字幕轨则是带时间轴的准确文本，都比 ASR 可靠
    args.push('--write-info-json');
    args.push('--write-subs', '--sub-langs', 'zh.*,en.*', '--sub-format', 'vtt/srt/best');
    args.push('-o', path.join(dir, '%(title).80s.%(ext)s'), parsed.toString());
    if (process.env.DEBUG_URL_DOWNLOAD) {
      console.error(`[download] ${ytdlp.command} ${args.join(' ')}`);
    }
    await runProcess(ytdlp.command, args, timeoutSec * 1000);

    const files = (await fsp.readdir(dir)).filter(
      (name) =>
        !name.startsWith('.') &&
        !name.endsWith('.part') &&
        !name.endsWith('.info.json') &&
        !/\.(srt|vtt)$/i.test(name),
    );
    if (!files.length) throw new Error('yt-dlp 没有产出音频文件（可能被站点限制或需要登录）');
    const file = path.join(dir, files[0]);
    const stat = await fsp.stat(file);
    if (stat.size > limitBytes) throw new Error(limitMessage(stat.size, limitBytes));
    const buffer = await fsp.readFile(file);
    const meta = await readInfoJson(dir);
    const subs = await readSubtitles(dir);
    return {
      buffer,
      filename: files[0],
      via: `yt-dlp ${ytdlp.version}${proxy ? `（代理 ${proxy}）` : ''}`,
      contentType: null,
      ...meta,
      ...subs,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 读 yt-dlp 写下的 .info.json，只取对分析有用的几项 */
async function readInfoJson(dir) {
  try {
    const names = (await fsp.readdir(dir)).filter((name) => name.endsWith('.info.json'));
    if (!names.length) return {};
    const raw = await fsp.readFile(path.join(dir, names[0]), 'utf8');
    const info = JSON.parse(raw);
    return {
      description: typeof info.description === 'string' ? info.description : '',
      title: typeof info.title === 'string' ? info.title : '',
      uploader: typeof info.uploader === 'string' ? info.uploader : '',
    };
  } catch {
    return {};
  }
}

/** 解析 SRT / VTT 的时间戳，返回秒；解析不出来返回 null */
function parseTimestamp(value) {
  const match = String(value).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/);
  if (!match) return null;
  const [, hours, minutes, seconds, fraction] = match;
  return Number(hours || 0) * 3600 + Number(minutes) * 60 + Number(seconds) + Number(fraction.padEnd(3, '0')) / 1000;
}

/**
 * 字幕轨 → [{time, text}]。
 * 只取人工字幕（yt-dlp 不加 --write-auto-subs），并去掉滚动字幕的逐帧重复。
 */
export function parseSubtitleText(raw) {
  const blocks = String(raw || '').replace(/\r/g, '').split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim());
    if (!lines.length) continue;
    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex < 0) continue;
    const start = parseTimestamp(lines[timeIndex].split('-->')[0]);
    if (start == null) continue;
    const text = lines
      .slice(timeIndex + 1)
      .map((line) => line.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim())
      .filter(Boolean)
      .join(' ');
    if (!text) continue;
    if (cues.length && cues[cues.length - 1].text === text) continue;
    cues.push({ time: start, text });
  }
  return cues;
}

function cuesToLRC(cues) {
  return cues
    .map(({ time, text }) => {
      const minutes = Math.floor(time / 60);
      const seconds = (time % 60).toFixed(2).padStart(5, '0');
      return `[${String(minutes).padStart(2, '0')}:${seconds}]${text}`;
    })
    .join('\n');
}

/** 挑一份字幕：中文优先，其次英文；少于 4 句当没有 */
async function readSubtitles(dir) {
  let names = [];
  try {
    names = (await fsp.readdir(dir)).filter((name) => /\.(srt|vtt)$/i.test(name));
  } catch {
    return {};
  }
  const rank = (name) => {
    const lower = name.toLowerCase();
    if (/[._-]zh\b|[._-]zh[._-]|chinese/i.test(lower)) return 0;
    if (/[._-]en\b|[._-]en[._-]|english/i.test(lower)) return 1;
    return 2;
  };
  for (const name of names.slice().sort((a, b) => rank(a) - rank(b))) {
    const raw = await fsp.readFile(path.join(dir, name), 'utf8').catch(() => '');
    const cues = parseSubtitleText(raw);
    if (cues.length >= 4) return { subtitleLrc: cuesToLRC(cues), subtitleLang: name };
  }
  return {};
}

/**
 * 主入口：URL → { buffer, filename, via }
 * 先按直链试一次；页面（HTML）或播放列表转 yt-dlp；
 * 直连被拒（例如 YouTube 要代理，而 Node 的 fetch 不读系统代理）也转 yt-dlp，并带上代理。
 */
export async function fetchMedia(rawUrl, options = {}) {
  const limitBytes = (options.limitMB || DEFAULT_LIMIT_MB) * 1024 * 1024;
  const timeoutSec = options.timeoutSec || DEFAULT_TIMEOUT_SEC;
  const parsed = assertFetchableUrl(rawUrl);
  let proxy = null;

  if (!PLAYLIST_EXT.test(parsed.pathname)) {
    try {
      const direct = await fetchDirect(parsed, limitBytes, timeoutSec);
      if (direct) return direct;
    } catch (err) {
      if (!err || !err.network) throw err;
      proxy = resolveProxy();
      if (!proxy && !resolveYtDlp()) throw err;
    }
  }
  return fetchWithYtDlp(parsed, limitBytes, timeoutSec, proxy);
}
