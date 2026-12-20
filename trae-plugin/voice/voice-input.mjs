#!/usr/bin/env node
/**
 * 本机热键语音输入（替代 Trae 内置的云端 RTC 语音输入）。
 *
 * Trae 自带语音输入是云端 RTC 转写，打包在应用 JS 里，插件层无法接管，也不会把录音
 * 落到本地。这个工具在系统层做一个替代品：全局热键开始/结束录音，结束后用 Trae 插件
 * 同一套本地分析内核做语气分析（ASR 8790 只用于词级时间戳与字数），把录音存到
 * <仓库>/.ai-hear/voice/voice-*.mp3，再把「[语气分析] + [录音已保存：路径]」粘贴到
 * 当前窗口（也就是 Trae 的输入框）。
 *
 * 用法：
 *   node trae-plugin/voice/voice-input.mjs start [--hotkey Ctrl+Alt+Space] [--mic "麦克风名称"] [--no-paste] [--max-seconds 300]
 *   node trae-plugin/voice/voice-input.mjs stop
 *   node trae-plugin/voice/voice-input.mjs status
 *   node trae-plugin/voice/voice-input.mjs process <音频文件> [--json]
 *   node trae-plugin/voice/voice-input.mjs run [--hotkey ...] [--mic ...] [--no-paste]
 *
 * 注意：Trae 自带语音输入的默认快捷键在 Windows 上是 Alt+V；默认热键 Ctrl+Alt+Space
 * 与它不冲突，也可在 Trae 设置里关闭自带语音转写快捷键。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeProsody } from '../server/analyzer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const STATE_DIR = path.join(REPO_ROOT, '.ai-hear');
const PID_FILE = path.join(STATE_DIR, 'voice-input.pid');
const LOG_FILE = path.join(STATE_DIR, 'voice-input.log');
const HOST_PS1 = path.join(HERE, 'host.ps1');
const THIS_SCRIPT = fileURLToPath(import.meta.url);

const DEFAULT_HOTKEY = 'Ctrl+Alt+Space';
const DEFAULT_SAVE_DIR = path.join(STATE_DIR, 'voice');
const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MP3_BITRATE = '64k';
const DEFAULT_MAX_SECONDS = 300;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    if (['json', 'no-paste', 'help'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function saveDir() {
  return path.resolve(process.env.AI_HEAR_VOICE_DIR || DEFAULT_SAVE_DIR);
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

function buildInsertText(prosodyText, prosody, saved, saveError) {
  const lines = ['[语气分析]', String(prosodyText || '').trim()];
  if (prosody && prosody.characters === 0) {
    const asrError = prosody.asrError;
    const asrText = String(prosody.asrText || '').trim();
    let note = '备注：未识别到语音内容（可能没说话、声音太轻，或麦克风没有收到声音）';
    if (asrError) note = `备注：ASR 服务不可用（${asrError}），未统计字数和重音词`;
    else if (asrText) note = '备注：未识别到中文语音内容（可能被听成其他语言，或声音不清）';
    lines.push('', note);
  }
  if (saved && saved.path) {
    const note =
      saved.format === 'mp3'
        ? `[录音已保存：${saved.path}]`
        : `[录音已保存：${saved.path}（未转成 MP3：${saved.error || 'ffmpeg 不可用'}）]`;
    lines.push('', note);
  } else if (saveError) {
    lines.push('', `[录音保存失败：${saveError}]`);
  }
  return lines.join('\n');
}

/** 分析语音文件 → 保存录音 → 返回要插入输入框的文本。 */
async function processVoiceFile(filePath) {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少语音文件路径');
  const absolute = path.resolve(filePath);
  const stat = await fsp.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`语音文件不存在：${absolute}`);

  const { text, prosody, asr } = await analyzeProsody(absolute, true, undefined, 'zh');

  let saved = null;
  let saveError = '';
  try {
    saved = await saveRecording(absolute, DEFAULT_MAX_FILES, DEFAULT_MAX_AGE_DAYS);
  } catch (err) {
    saveError = err && err.message ? err.message : String(err);
  }

  const insertText = buildInsertText(
    text,
    { characters: prosody && prosody.characters, asrError: asr && asr.error, asrText: asr && asr.text },
    saved,
    saveError,
  );
  return { ok: true, insertText, prosodyText: text, saved: saved && saved.path ? saved.path : null, saveError: saveError || undefined, prosody };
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
    const raw = fs.readFileSync(PID_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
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

async function start(args) {
  if (process.platform !== 'win32') throw new Error('本机热键语音输入目前只支持 Windows');
  if (!fs.existsSync(HOST_PS1)) throw new Error(`缺少宿主脚本：${HOST_PS1}`);

  const previous = readState();
  if (previous && isAlive(previous.pid)) {
    return { ok: true, alreadyRunning: true, pid: previous.pid, hotkey: previous.hotkey, mic: previous.mic || '(自动选择)', saveDir: saveDir(), log: LOG_FILE };
  }

  const hotkey = String(args.hotkey || process.env.AI_HEAR_VOICE_HOTKEY || DEFAULT_HOTKEY).trim();
  const mic = resolveMicArg(args.mic || process.env.AI_HEAR_MIC || '');
  const maxSeconds = Math.max(10, Number(args['max-seconds']) || DEFAULT_MAX_SECONDS);
  const noPaste = Boolean(args['no-paste']);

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
    note: '按热键开始/结束录音；Trae 自带语音输入默认快捷键是 Alt+V，不冲突，也可在 Trae 设置里关闭自带快捷键',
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

async function status() {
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
  const asr = await health(8790);
  return {
    ok: true,
    running,
    pid: running ? state.pid : null,
    hotkey: running ? state.hotkey : null,
    mic: running ? state.mic || '(自动选择)' : null,
    noPaste: running ? Boolean(state.noPaste) : null,
    saveDir: dir,
    recordings: stats.length,
    latest: stats.length ? stats[0].file : null,
    asr: asr ? { ok: true, backend: asr.backend || null, loaded: Boolean(asr.loaded) } : { ok: false },
    log: LOG_FILE,
  };
}

async function run(args) {
  if (process.platform !== 'win32') throw new Error('本机热键语音输入目前只支持 Windows');
  const hotkey = String(args.hotkey || process.env.AI_HEAR_VOICE_HOTKEY || DEFAULT_HOTKEY).trim();
  const mic = resolveMicArg(args.mic || process.env.AI_HEAR_MIC || '');
  const maxSeconds = Math.max(10, Number(args['max-seconds']) || DEFAULT_MAX_SECONDS);
  const noPaste = Boolean(args['no-paste']);
  const child = spawn('powershell.exe', hostArgs({ hotkey, mic, maxSeconds, noPaste }), {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  await new Promise((resolve) => child.on('close', resolve));
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || 'status';

if (args.help) {
  console.log(`本机热键语音输入（Windows）

用法：
  node trae-plugin/voice/voice-input.mjs start [选项]   后台启动热键宿主
  node trae-plugin/voice/voice-input.mjs stop           停止热键宿主
  node trae-plugin/voice/voice-input.mjs status         查看宿主与 ASR 状态
  node trae-plugin/voice/voice-input.mjs devices        列出录音设备（--mic 可用序号）
  node trae-plugin/voice/voice-input.mjs process <文件> 分析语音并保存录音（打印要插入的文本）
  node trae-plugin/voice/voice-input.mjs run [选项]     前台运行宿主（调试用）

选项：
  --hotkey <组合键>    默认 Ctrl+Alt+Space（也可用环境变量 AI_HEAR_VOICE_HOTKEY）
  --mic <设备名|序号>  麦克风设备名或 devices 列表里的序号，默认自动取第一个输入设备（也可用 AI_HEAR_MIC）
  --max-seconds <秒>   最长录音秒数，默认 300
  --no-paste           只放进剪贴板，不自动粘贴
`);
  process.exit(0);
}

try {
  if (command === 'start') printJson(await start(args));
  else if (command === 'stop') printJson(await stop());
  else if (command === 'status') printJson(await status());
  else if (command === 'devices') {
    const devices = listAudioDevices();
    printJson({ ok: true, devices: devices.map((name, index) => ({ index, name })), note: '用 start --mic <序号或名称> 指定录音设备' });
  } else if (command === 'process') {
    const result = await processVoiceFile(args._[1]);
    if (args.json) printJson(result);
    else process.stdout.write(`${result.insertText}\n`);
  } else if (command === 'run') await run(args);
  else {
    printJson({ ok: false, error: `未知命令：${command}（可选 start / stop / status / process / run）` });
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
