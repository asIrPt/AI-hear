#!/usr/bin/env node
/**
 * ai-hear 本机热键语音输入（独立功能，不绑定 Trae）。
 *
 * 全局热键开始/结束录音，结束后调用本地分析内核做语气分析（ASR 8790 用于转写与
 * 字词时间戳），把录音存到 <仓库>/.ai-hear/voice/voice-*.mp3，再把用户勾选的内容
 * （语音转写 / 语气分析 / 录音保存路径）粘贴到当前窗口。
 *
 * 用法：
 *   node voice-input/voice-input.mjs gui                        打开设置窗口
 *   node voice-input/voice-input.mjs start [选项]               后台启动热键宿主
 *   node voice-input/voice-input.mjs stop                       停止热键宿主
 *   node voice-input/voice-input.mjs status [--fast]            查看宿主与 ASR 状态
 *   node voice-input/voice-input.mjs config [--set key=value]   查看或修改配置
 *   node voice-input/voice-input.mjs apply --set key=value ...  保存配置并重启宿主（失败回滚）
 *   node voice-input/voice-input.mjs devices                    列出录音设备
 *   node voice-input/voice-input.mjs toggle                     触发一次开始/结束录音（等同按热键）
 *   node voice-input/voice-input.mjs process <文件> [--json]    分析语音并保存录音
 *   node voice-input/voice-input.mjs run [选项]                 前台运行宿主（调试用）
 *
 * 配置文件：<仓库>/.ai-hear/voice-config.json
 *   hotkey / mic / maxSeconds / autoPaste / includeTranscript / includeProsody / includeSaved
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(REPO_ROOT, '.ai-hear');
const CONFIG_FILE = path.join(STATE_DIR, 'voice-config.json');
const PID_FILE = path.join(STATE_DIR, 'voice-input.pid');
const LOG_FILE = path.join(STATE_DIR, 'voice-input.log');
const TOGGLE_FILE = path.join(STATE_DIR, 'voice-toggle.req');
const HOST_STATE_FILE = path.join(STATE_DIR, 'voice-host-state.txt');
const HOST_PS1 = path.join(HERE, 'host.ps1');
const GUI_PS1 = path.join(HERE, 'gui.ps1');
const ANALYZER_MJS = path.join(REPO_ROOT, 'trae-plugin', 'server', 'analyzer.mjs');
const THIS_SCRIPT = fileURLToPath(import.meta.url);

const DEFAULT_HOTKEY = 'Ctrl+Alt+Space';
const DEFAULT_SAVE_DIR = path.join(STATE_DIR, 'voice');
const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MP3_BITRATE = '64k';
const DEFAULT_MAX_SECONDS = 300;
const MIN_MAX_SECONDS = 10;
const MAX_MAX_SECONDS = 1800;

const DEFAULT_CONFIG = Object.freeze({
  hotkey: DEFAULT_HOTKEY,
  mic: '',
  maxSeconds: DEFAULT_MAX_SECONDS,
  autoPaste: true,
  includeTranscript: true,
  includeProsody: true,
  includeSaved: true,
});

const BOOLEAN_FLAGS = new Set(['json', 'no-paste', 'help', 'fast', 'start']);
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Win'];
const MODIFIER_ALIASES = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  win: 'Win',
  windows: 'Win',
};

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const eq = item.indexOf('=');
    let key;
    let value;
    if (eq > 2) {
      key = item.slice(2, eq);
      value = item.slice(eq + 1);
    } else {
      key = item.slice(2);
    }
    if (BOOLEAN_FLAGS.has(key)) {
      args[key] = true;
      continue;
    }
    if (key === 'set') {
      if (!args.set) args.set = [];
      args.set.push(value !== undefined ? value : argv[++i]);
      continue;
    }
    args[key] = value !== undefined ? value : argv[++i];
  }
  return args;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function saveDir() {
  return path.resolve(process.env.AI_HEAR_VOICE_DIR || DEFAULT_SAVE_DIR);
}

function clampSeconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_SECONDS;
  return Math.max(MIN_MAX_SECONDS, Math.min(MAX_MAX_SECONDS, Math.round(number)));
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

function normalizeHotkey(value, { strict = false } = {}) {
  const text = String(value ?? '').trim();
  if (!text) {
    if (strict) throw new Error('热键不能为空');
    return DEFAULT_CONFIG.hotkey;
  }
  const parts = text.split('+').map((item) => item.trim()).filter(Boolean);
  if (parts.length < 2) {
    if (strict) throw new Error(`热键格式应为 Ctrl+Alt+Space 这样的组合：${text}`);
    return DEFAULT_CONFIG.hotkey;
  }
  const key = parts[parts.length - 1];
  const modifiers = new Set();
  for (let i = 0; i < parts.length - 1; i++) {
    const alias = MODIFIER_ALIASES[parts[i].toLowerCase()];
    if (!alias) {
      if (strict) throw new Error(`不支持的热键修饰键：${parts[i]}（可用 Ctrl / Alt / Shift / Win）`);
      return DEFAULT_CONFIG.hotkey;
    }
    modifiers.add(alias);
  }
  if (!modifiers.size) {
    if (strict) throw new Error('热键至少需要一个修饰键（Ctrl / Alt / Shift / Win）');
    return DEFAULT_CONFIG.hotkey;
  }
  if (!key || MODIFIER_ALIASES[key.toLowerCase()]) {
    if (strict) throw new Error(`热键缺少主键：${text}`);
    return DEFAULT_CONFIG.hotkey;
  }
  const ordered = MODIFIER_ORDER.filter((name) => modifiers.has(name));
  return [...ordered, key].join('+');
}

function normalizeConfig(raw = {}, { strict = false } = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    hotkey: normalizeHotkey(merged.hotkey, { strict }),
    mic: String(merged.mic ?? '').trim(),
    maxSeconds: clampSeconds(merged.maxSeconds),
    autoPaste: toBool(merged.autoPaste, DEFAULT_CONFIG.autoPaste),
    includeTranscript: toBool(merged.includeTranscript, DEFAULT_CONFIG.includeTranscript),
    includeProsody: toBool(merged.includeProsody, DEFAULT_CONFIG.includeProsody),
    includeSaved: toBool(merged.includeSaved, DEFAULT_CONFIG.includeSaved),
  };
}

function assertContentSelection(config) {
  if (!config.includeTranscript && !config.includeProsody && !config.includeSaved) {
    throw new Error('未选择任何插入内容：请在语音输入窗口（node voice-input/voice-input.mjs gui）至少勾选一项');
  }
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return normalizeConfig({});
  }
}

function saveConfig(config) {
  const next = normalizeConfig(config, { strict: true });
  assertContentSelection(next);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function applySetArgs(config, sets = []) {
  const next = { ...config };
  for (const pair of sets) {
    const text = String(pair ?? '');
    const index = text.indexOf('=');
    if (index < 1) throw new Error(`--set 需要 key=value 格式：${text}`);
    const key = text.slice(0, index).trim();
    const value = text.slice(index + 1);
    if (!(key in DEFAULT_CONFIG)) throw new Error(`未知配置项：${key}`);
    if (key === 'hotkey') next.hotkey = value;
    else if (key === 'mic') next.mic = value;
    else if (key === 'maxSeconds') next.maxSeconds = value;
    else next[key] = toBool(value, next[key]);
  }
  return next;
}

function recordingBaseName(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `voice-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const bin = process.env.FFMPEG_PATH || 'ffmpeg';
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString();
    });
    child.on('error', (err) => done(reject, err));
    child.on('close', (code) => {
      if (code === 0) done(resolve);
      else done(reject, new Error(`ffmpeg 退出码 ${code}${stderr ? `：${stderr.trim().split('\n').pop()}` : ''}`));
    });
  });
}

/** 清理旧录音：超过天数或超过数量上限的文件删掉；0 表示不启用该条规则。 */
async function pruneRecordings(dir, maxFiles, maxAgeDays) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 24 * 60 * 60 * 1000 : 0;
  const recordings = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/^voice-.*\.(mp3|wav)$/i.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = await fsp.stat(full);
      recordings.push({ full, mtimeMs: stat.mtimeMs });
    } catch {
      /* 文件可能刚被删，忽略 */
    }
  }
  recordings.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keep = maxFiles > 0 ? maxFiles : recordings.length;
  for (let i = 0; i < recordings.length; i++) {
    if (i >= keep || (cutoff && recordings[i].mtimeMs < cutoff)) {
      await fsp.unlink(recordings[i].full).catch(() => {});
    }
  }
}

/** 把录音落盘并尽量转成 MP3；ffmpeg 不可用时保留 WAV。 */
async function saveRecording(sourcePath, maxFiles, maxAgeDays) {
  const dir = saveDir();
  await fsp.mkdir(dir, { recursive: true });
  const base = recordingBaseName();
  const mp3Path = path.join(dir, `${base}.mp3`);
  const wavPath = path.join(dir, `${base}.wav`);
  try {
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', sourcePath, '-codec:a', 'libmp3lame', '-b:a', DEFAULT_MP3_BITRATE, mp3Path]);
    await pruneRecordings(dir, maxFiles, maxAgeDays).catch(() => {});
    return { path: mp3Path, format: 'mp3' };
  } catch (err) {
    try {
      await runFfmpeg(['-y', '-loglevel', 'error', '-i', sourcePath, '-c:a', 'pcm_s16le', wavPath]);
    } catch {
      await fsp.copyFile(sourcePath, wavPath);
    }
    await pruneRecordings(dir, maxFiles, maxAgeDays).catch(() => {});
    return { path: wavPath, format: 'wav', error: err && err.message ? err.message : String(err) };
  }
}

function buildInsertText({ transcript, prosodyText, prosody, saved, saveError, config }) {
  const blocks = [];
  if (config.includeTranscript) {
    const text = String(transcript || '').trim();
    if (text) {
      blocks.push(`[语音转写] ${text}`);
    } else if (prosody && prosody.asrError) {
      blocks.push(`[语音转写]（ASR 服务不可用：${prosody.asrError}）`);
    } else {
      blocks.push('[语音转写]（未识别到语音内容）');
    }
  }
  if (config.includeProsody) {
    const lines = ['[语气分析]', String(prosodyText || '').trim()];
    if (prosody && prosody.characters === 0) {
      const asrError = prosody.asrError;
      const asrText = String(prosody.asrText || '').trim();
      let note = '备注：未识别到语音内容（可能没说话、声音太轻，或麦克风没有收到声音）';
      if (asrError) note = `备注：ASR 服务不可用（${asrError}），未统计字数和重音词`;
      else if (asrText) note = '备注：未识别到中文语音内容（可能被听成其他语言，或声音不清）';
      lines.push('', note);
    }
    blocks.push(lines.join('\n'));
  }
  if (config.includeSaved) {
    if (saved && saved.path) {
      const note =
        saved.format === 'mp3'
          ? `[录音已保存：${saved.path}]`
          : `[录音已保存：${saved.path}（未转成 MP3：${saved.error || 'ffmpeg 不可用'}）]`;
      blocks.push(note);
    } else if (saveError) {
      blocks.push(`[录音保存失败：${saveError}]`);
    }
  }
  return blocks.join('\n\n');
}

async function loadAnalyzeProsody() {
  const mod = await import(pathToFileURL(ANALYZER_MJS).href);
  return mod.analyzeProsody;
}

/** 分析语音文件 → 保存录音 → 按配置拼装要插入输入框的文本。 */
async function processVoiceFile(filePath) {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少语音文件路径');
  const config = loadConfig();
  assertContentSelection(config);
  const absolute = path.resolve(filePath);
  const stat = await fsp.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`语音文件不存在：${absolute}`);

  const analyzeProsody = await loadAnalyzeProsody();
  const { text, prosody, asr } = await analyzeProsody(absolute, true, undefined, 'zh');

  let saved = null;
  let saveError = '';
  try {
    saved = await saveRecording(absolute, DEFAULT_MAX_FILES, DEFAULT_MAX_AGE_DAYS);
  } catch (err) {
    saveError = err && err.message ? err.message : String(err);
  }

  const asrText = String((asr && asr.text) || (prosody && prosody.text) || '').trim();
  const insertText = buildInsertText({
    transcript: asrText,
    prosodyText: text,
    prosody: {
      characters: prosody && prosody.characters,
      asrError: asr && asr.error,
      asrText: (asr && asr.text) || (prosody && prosody.text),
    },
    saved,
    saveError,
    config,
  });
  if (!insertText.trim()) throw new Error('未选择任何插入内容');
  return {
    ok: true,
    insertText,
    transcript: asrText,
    prosodyText: text,
    saved: saved && saved.path ? saved.path : null,
    saveError: saveError || undefined,
    prosody,
    content: {
      transcript: config.includeTranscript,
      prosody: config.includeProsody,
      saved: config.includeSaved,
    },
  };
}

/** 列出 ffmpeg dshow 能看到的音频输入设备（顺序与自动选择一致）。 */
function listAudioDevices() {
  const bin = process.env.FFMPEG_PATH || 'ffmpeg';
  const result = spawnSync(bin, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/"([^"]+)"\s*\(audio\)/);
    if (match && !devices.includes(match[1])) devices.push(match[1]);
  }
  return devices;
}

function resolveMicArg(value) {
  if (!value) return '';
  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    const devices = listAudioDevices();
    const picked = devices[Number(text)];
    if (!picked) throw new Error(`没有第 ${text} 个录音设备（共 ${devices.length} 个，用 devices 命令查看）`);
    return picked;
  }
  return text;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readState() {
  try {
    const raw = fs.readFileSync(PID_FILE, 'utf8').trim();
    if (/^\d+$/.test(raw)) return { pid: Number(raw) };
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readHostState() {
  try {
    return fs.readFileSync(HOST_STATE_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

/** 请求宿主执行一次「开始/结束录音」，与按热键等价。 */
function requestToggle() {
  const state = readState();
  if (!state || !isAlive(state.pid)) {
    return { ok: false, error: '语音输入宿主未运行，请先启动' };
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TOGGLE_FILE, `${Date.now()}\n`, 'utf8');
  return { ok: true, requested: true, state: readHostState() || 'IDLE' };
}

function logTail(lines = 12) {
  try {
    const raw = fs.readFileSync(LOG_FILE, 'utf8');
    return raw.trim().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function hostArgs({ hotkey, mic, maxSeconds, noPaste }) {
  const args = [
    '-NoProfile',
    '-STA',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    HOST_PS1,
    '-Hotkey',
    hotkey,
    '-Node',
    process.execPath,
    '-Processor',
    THIS_SCRIPT,
    '-MaxSeconds',
    String(maxSeconds),
  ];
  if (mic) args.push('-Mic', mic);
  if (noPaste) args.push('-NoPaste');
  return args;
}

/**
 * 用 Start-Process 拉起宿主：Node 直接 spawn 一个 detached 的 PowerShell 时，
 * WinForms 消息循环会立刻退出（detached 进程没有控制台），所以让一个短命
 * PowerShell 用 Start-Process 创建独立进程，再把 PID 写进 PID 文件。
 */
function launchDetachedHost({ hotkey, mic, maxSeconds, noPaste }) {
  const outLog = `${LOG_FILE}.out`;
  const env = {
    ...process.env,
    AI_HEAR_HOST_PS1: HOST_PS1,
    AI_HEAR_HOST_HOTKEY: hotkey,
    AI_HEAR_HOST_MIC: mic || '',
    AI_HEAR_HOST_NODE: process.execPath,
    AI_HEAR_HOST_PROCESSOR: THIS_SCRIPT,
    AI_HEAR_HOST_MAX_SECONDS: String(maxSeconds),
    AI_HEAR_HOST_NOPASTE: noPaste ? '1' : '0',
    AI_HEAR_HOST_LOG: LOG_FILE,
    AI_HEAR_HOST_OUT: outLog,
    AI_HEAR_HOST_PIDFILE: PID_FILE,
  };
  const launcher = [
    '$raw = @("-NoProfile","-STA","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",$env:AI_HEAR_HOST_PS1,"-Hotkey",$env:AI_HEAR_HOST_HOTKEY,"-Node",$env:AI_HEAR_HOST_NODE,"-Processor",$env:AI_HEAR_HOST_PROCESSOR,"-MaxSeconds",$env:AI_HEAR_HOST_MAX_SECONDS);',
    'if ($env:AI_HEAR_HOST_MIC) { $raw += @("-Mic",$env:AI_HEAR_HOST_MIC) };',
    'if ($env:AI_HEAR_HOST_NOPASTE -eq "1") { $raw += "-NoPaste" };',
    '$quoted = ($raw | ForEach-Object { \'"\' + ($_ -replace \'"\', \'\\"\') + \'"\' }) -join " ";',
    '$p = Start-Process -FilePath "powershell.exe" -ArgumentList $quoted -WindowStyle Hidden -PassThru -RedirectStandardOutput $env:AI_HEAR_HOST_OUT -RedirectStandardError $env:AI_HEAR_HOST_LOG;',
    'Set-Content -LiteralPath $env:AI_HEAR_HOST_PIDFILE -Value $p.Id -Encoding ascii',
  ].join(' ');
  fs.rmSync(PID_FILE, { force: true });
  // 启动器本身很短命（Start-Process 后立刻退出），不要 detached：detached 的
  // PowerShell 在这个环境里会直接退出而不执行脚本。
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launcher], {
    env,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 解析最终生效的启动参数：命令行参数 > 环境变量 > 配置文件。 */
function resolveStartOptions(args = {}) {
  const config = loadConfig();
  const hotkey = normalizeHotkey(args.hotkey || process.env.AI_HEAR_VOICE_HOTKEY || config.hotkey, { strict: true });
  const mic = resolveMicArg(args.mic || process.env.AI_HEAR_MIC || config.mic);
  if (mic) {
    const devices = listAudioDevices();
    if (devices.length && !devices.includes(mic)) {
      throw new Error(`找不到录音设备「${mic}」（可用设备：${devices.join('、')}）`);
    }
  }
  const maxSeconds = args['max-seconds'] !== undefined ? clampSeconds(args['max-seconds']) : config.maxSeconds;
  const noPaste = Boolean(args['no-paste']) || config.autoPaste === false;
  return { hotkey, mic, maxSeconds, noPaste };
}

async function start(args = {}) {
  if (process.platform !== 'win32') throw new Error('本机热键语音输入目前只支持 Windows');
  if (!fs.existsSync(HOST_PS1)) throw new Error(`缺少宿主脚本：${HOST_PS1}`);

  const previous = readState();
  if (previous && isAlive(previous.pid)) {
    return {
      ok: true,
      alreadyRunning: true,
      pid: previous.pid,
      hotkey: previous.hotkey,
      mic: previous.mic || '(自动选择)',
      saveDir: saveDir(),
      log: LOG_FILE,
    };
  }

  const { hotkey, mic, maxSeconds, noPaste } = resolveStartOptions(args);

  fs.mkdirSync(STATE_DIR, { recursive: true });
  launchDetachedHost({ hotkey, mic, maxSeconds, noPaste });

  let pid = null;
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    try {
      const raw = fs.readFileSync(PID_FILE, 'utf8').trim();
      if (/^\d+$/.test(raw)) {
        pid = Number(raw);
        break;
      }
    } catch {
      /* 还没写出来 */
    }
  }
  if (!pid) {
    const tail = logTail();
    throw new Error(`语音输入宿主启动失败${tail ? `：${tail}` : ''}`);
  }
  await sleep(800);
  if (!isAlive(pid)) {
    const tail = logTail();
    throw new Error(`语音输入宿主启动失败${tail ? `：${tail}` : ''}`);
  }

  const state = { pid, hotkey, mic, maxSeconds, noPaste, startedAt: new Date().toISOString() };
  fs.writeFileSync(PID_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return {
    ok: true,
    pid,
    hotkey,
    mic: mic || '(自动选择)',
    noPaste,
    maxSeconds,
    saveDir: saveDir(),
    log: LOG_FILE,
    note: '按热键开始/结束录音；可在 node voice-input/voice-input.mjs gui 里修改热键与插入内容',
  };
}

async function stop() {
  const state = readState();
  if (!state || !state.pid) {
    return { ok: true, stopped: false, reason: '没有正在运行的语音输入宿主' };
  }
  if (!isAlive(state.pid)) {
    fs.rmSync(PID_FILE, { force: true });
    return { ok: true, stopped: false, reason: '宿主已不在运行', pid: state.pid };
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try {
      process.kill(state.pid);
    } catch {
      /* 已退出 */
    }
  }
  fs.rmSync(PID_FILE, { force: true });
  return { ok: true, stopped: true, pid: state.pid };
}

async function health(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function status(args = {}) {
  const config = loadConfig();
  const state = readState();
  const running = Boolean(state && isAlive(state.pid));
  const dir = saveDir();
  let recordings = [];
  try {
    recordings = (await fsp.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^voice-.*\.(mp3|wav)$/i.test(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    /* 目录还没建 */
  }
  const stats = [];
  for (const file of recordings) {
    try {
      const stat = await fsp.stat(file);
      stats.push({ file, mtimeMs: stat.mtimeMs });
    } catch {
      /* 忽略 */
    }
  }
  stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const asr = args.fast ? null : await health(8790);
  const hostState = running ? readHostState() || 'IDLE' : 'STOPPED';
  return {
    ok: true,
    running,
    state: hostState,
    recording: hostState === 'RECORDING',
    pid: running ? state.pid : null,
    hotkey: running ? state.hotkey : config.hotkey,
    mic: running ? state.mic || '(自动选择)' : config.mic || '(自动选择)',
    noPaste: running ? Boolean(state.noPaste) : !config.autoPaste,
    saveDir: dir,
    recordings: stats.length,
    latest: stats.length ? stats[0].file : null,
    asr: asr ? { ok: true, backend: asr.backend || null, loaded: Boolean(asr.loaded) } : args.fast ? null : { ok: false },
    config,
    configFile: CONFIG_FILE,
    log: LOG_FILE,
  };
}

async function run(args = {}) {
  if (process.platform !== 'win32') throw new Error('本机热键语音输入目前只支持 Windows');
  if (!fs.existsSync(HOST_PS1)) throw new Error(`缺少宿主脚本：${HOST_PS1}`);
  const { hotkey, mic, maxSeconds, noPaste } = resolveStartOptions(args);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const child = spawn('powershell.exe', hostArgs({ hotkey, mic, maxSeconds, noPaste }), {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  const state = { pid: child.pid, hotkey, mic, maxSeconds, noPaste, startedAt: new Date().toISOString(), mode: 'run' };
  try {
    fs.writeFileSync(PID_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch {
    /* PID 文件写不了不影响运行 */
  }
  await new Promise((resolve) => child.on('close', resolve));
  const current = readState();
  if (current && current.pid === child.pid) fs.rmSync(PID_FILE, { force: true });
}

function launchGui() {
  if (process.platform !== 'win32') throw new Error('语音输入窗口目前只支持 Windows');
  if (!fs.existsSync(GUI_PS1)) throw new Error(`缺少窗口脚本：${GUI_PS1}`);
  const env = {
    ...process.env,
    AI_HEAR_GUI_PS1: GUI_PS1,
    AI_HEAR_GUI_NODE: process.execPath,
  };
  const launcher = [
    '$q = \'"\' + ($env:AI_HEAR_GUI_PS1 -replace \'"\', \'\\"\') + \'"\';',
    '$n = \'"\' + ($env:AI_HEAR_GUI_NODE -replace \'"\', \'\\"\') + \'"\';',
    'Start-Process -FilePath "powershell.exe" -ArgumentList ("-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File " + $q + " -Node " + $n) -WindowStyle Hidden',
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launcher], {
    env,
    windowsHide: true,
    encoding: 'utf8',
  });
  if (result.error) throw new Error(`无法打开语音输入窗口：${result.error.message}`);
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
    throw new Error(`无法打开语音输入窗口${detail ? `：${detail}` : ''}`);
  }
  return { ok: true, gui: GUI_PS1 };
}

async function applyConfig(args = {}) {
  const previous = loadConfig();
  const state = readState();
  const wasRunning = Boolean(state && isAlive(state.pid));
  const next = normalizeConfig(applySetArgs(previous, args.set || []), { strict: true });
  assertContentSelection(next);
  const shouldRun = wasRunning || Boolean(args.start);
  if (wasRunning) await stop();
  saveConfig(next);
  let started = null;
  if (shouldRun) {
    try {
      started = await start({});
    } catch (err) {
      saveConfig(previous);
      let restored = null;
      try {
        restored = await start({});
      } catch {
        /* 恢复失败时保留错误信息 */
      }
      throw new Error(`应用设置失败：${err && err.message ? err.message : err}（已恢复原设置${restored ? '并重新启动' : ''}）`);
    }
  }
  return { ok: true, config: next, restarted: shouldRun, started };
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || 'status';

if (args.help) {
  console.log(`ai-hear 本机热键语音输入（Windows）

用法：
  node voice-input/voice-input.mjs gui                        打开设置窗口（热键绑定 + 插入内容）
  node voice-input/voice-input.mjs start [选项]               后台启动热键宿主
  node voice-input/voice-input.mjs stop                       停止热键宿主
  node voice-input/voice-input.mjs status [--fast]            查看宿主与 ASR 状态
  node voice-input/voice-input.mjs config [--set k=v ...]     查看或修改配置
  node voice-input/voice-input.mjs apply --set k=v ...        保存配置并重启宿主（失败自动回滚）
  node voice-input/voice-input.mjs devices                    列出录音设备
  node voice-input/voice-input.mjs toggle                     触发一次开始/结束录音（等同按热键）
  node voice-input/voice-input.mjs process <文件> [--json]    分析语音并保存录音（打印要插入的文本）
  node voice-input/voice-input.mjs run [选项]                 前台运行宿主（调试用）

配置项（保存在 .ai-hear/voice-config.json）：
  hotkey            全局热键，默认 Ctrl+Alt+Space
  mic               麦克风设备名或 devices 列表里的序号，留空自动选第一个输入设备
  maxSeconds        最长录音秒数，默认 300
  autoPaste         是否自动粘贴到当前窗口（false 则只写入剪贴板）
  includeTranscript 是否插入 [语音转写]
  includeProsody    是否插入 [语气分析]
  includeSaved      是否插入 [录音已保存：路径]

启动选项（覆盖配置）：
  --hotkey <组合键> --mic <设备名|序号> --max-seconds <秒> --no-paste
`);
  process.exit(0);
}

try {
  if (command === 'start') printJson(await start(args));
  else if (command === 'stop') printJson(await stop());
  else if (command === 'status') printJson(await status(args));
  else if (command === 'config') {
    const current = loadConfig();
    if (args.set && args.set.length) {
      const next = normalizeConfig(applySetArgs(current, args.set), { strict: true });
      saveConfig(next);
      printJson({ ok: true, config: next, configFile: CONFIG_FILE });
    } else {
      printJson({ ok: true, config: current, configFile: CONFIG_FILE });
    }
  } else if (command === 'apply') printJson(await applyConfig(args));
  else if (command === 'gui') printJson(launchGui());
  else if (command === 'devices') {
    const devices = listAudioDevices();
    printJson({ ok: true, devices: devices.map((name, index) => ({ index, name })), note: '用 start --mic <序号或名称> 指定录音设备' });
  } else if (command === 'toggle') printJson(requestToggle());
  else if (command === 'process') {
    const result = await processVoiceFile(args._[1]);
    if (args.json) printJson(result);
    else process.stdout.write(`${result.insertText}\n`);
  } else if (command === 'run') await run(args);
  else {
    printJson({ ok: false, error: `未知命令：${command}（可选 gui / start / stop / status / toggle / config / apply / devices / process / run）` });
    process.exit(1);
  }
} catch (err) {
  const message = err && err.message ? err.message : String(err);
  if (command === 'process') {
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
  printJson({ ok: false, error: message });
  process.exit(1);
}
