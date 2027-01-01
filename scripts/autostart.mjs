#!/usr/bin/env node
/**
 * 开机自启：Windows 登录后自动把分析服务（8787）与本地 ASR（8790）拉起来。
 *
 * 用法：
 *   node scripts/autostart.mjs install     # 写入启动目录（隐藏窗口，不需要管理员）
 *   node scripts/autostart.mjs uninstall
 *   node scripts/autostart.mjs status
 *   node scripts/autostart.mjs run         # 启动器本体，登录时由上面的 .vbs 调用
 *
 * 设计：登录时只跑一次健康检查，缺哪个补哪个；已经在跑的不动，
 * 所以它和「MCP 自动拉起 8787」「手动 setup.mjs --start」可以共存，不会起重复实例。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'integrations', 'server');
const ASR_DIR = path.join(REPO_ROOT, 'integrations', 'asr');
const NODE = process.execPath;
const IS_WIN = process.platform === 'win32';
const ASR_PYTHON = path.join(ASR_DIR, '.venv', IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
const LOG_DIR = path.join(REPO_ROOT, '.ai-hear');
const AUTOSTART_LOG = path.join(LOG_DIR, 'autostart.log');
const VBS_NAME = 'ai-hear-autostart.vbs';

const ANALYSIS_PORT = Number(process.env.PORT || 8787);
const ASR_PORT = Number(process.env.ASR_PORT || 8790);
const MODEL_ROOT = path.join(os.homedir(), '.cache', 'ai-hear', 'asr');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    if (['help', 'vosk', 'no-asr', 'no-analysis'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || 'status';

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function startupDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

function vbsPath() {
  return path.join(startupDir(), VBS_NAME);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function health(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 追加一行启动记录，登录后出问题可以直接看这个文件 */
function appendLog(entry) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(AUTOSTART_LOG, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // 日志写不进去不影响启动
  }
}

function spawnDetached(file, fileArgs, cwd, env, logFile) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(file, fileArgs, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

function startAnalysis() {
  const entry = path.join(SERVER_DIR, 'server.mjs');
  if (!fs.existsSync(entry)) throw new Error(`分析服务入口不存在：${entry}`);
  if (!fs.existsSync(path.join(SERVER_DIR, 'node_modules'))) {
    throw new Error('分析服务依赖未安装：请先运行 cd integrations/server && npm install');
  }
  return spawnDetached(
    NODE,
    ['server.mjs'],
    SERVER_DIR,
    { ...process.env, HOST: '127.0.0.1', PORT: String(ANALYSIS_PORT) },
    path.join(LOG_DIR, 'server.log'),
  );
}

/** 把 setup.mjs 启动时用的那套环境变量原样带上，否则会退回 Vosk 或 CPU */
function asrEnv() {
  const backend = String(process.env.ASR_BACKEND || (args.vosk ? 'vosk' : 'auto')).toLowerCase();
  const whisper = backend === 'whisper' || backend === 'faster-whisper';
  const funasr =
    backend === 'funasr' || backend === 'fun-asr' || backend === 'fun_asr' || backend === 'fun-asr-nano';
  const auto = backend === 'auto' || backend === 'hybrid';
  const modelName = process.env.WHISPER_MODEL || 'large-v3';
  const looksLikePath = path.isAbsolute(modelName) || /[\\/]/.test(modelName);
  const modelDir = looksLikePath
    ? modelName
    : path.join(MODEL_ROOT, `faster-whisper-${modelName.replace(/[^\w.-]/g, '_')}`);
  const funasrModelDir =
    process.env.FUNASR_MODEL_PATH || path.join(MODEL_ROOT, 'fun-asr-nano-2512');
  return {
    ...process.env,
    ASR_HOST: '127.0.0.1',
    ASR_PORT: String(ASR_PORT),
    ASR_BACKEND: whisper ? 'whisper' : funasr ? 'funasr' : auto ? 'auto' : 'vosk',
    VOSK_MODEL_PATH: path.join(MODEL_ROOT, 'vosk-model-small-cn-0.22'),
    WHISPER_MODEL: fs.existsSync(path.join(modelDir, 'model.bin')) ? modelDir : modelName,
    WHISPER_LANGUAGE: process.env.WHISPER_LANGUAGE || 'auto',
    WHISPER_DEVICE: process.env.WHISPER_DEVICE || 'auto',
    FUNASR_MODEL: process.env.FUNASR_MODEL || 'FunAudioLLM/Fun-ASR-Nano-2512-hf',
    FUNASR_MODEL_PATH: funasrModelDir,
    FUNASR_DEVICE: process.env.FUNASR_DEVICE || process.env.WHISPER_DEVICE || 'auto',
    ASR_LANGID_MODEL: process.env.ASR_LANGID_MODEL || 'tiny',
    ASR_LANGID_MODEL_PATH:
      process.env.ASR_LANGID_MODEL_PATH ||
      path.join(MODEL_ROOT, `faster-whisper-${process.env.ASR_LANGID_MODEL || 'tiny'}`),
    DEMUCS: process.env.DEMUCS || '1',
    DEMUCS_MODEL: process.env.DEMUCS_MODEL || 'htdemucs',
    HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
    HF_HUB_DISABLE_XET: '1',
  };
}

function startAsr() {
  if (!fs.existsSync(ASR_PYTHON)) {
    throw new Error(
      `ASR 虚拟环境不存在：先运行 node integrations/asr/setup.mjs --backend whisper --start（缺少 ${ASR_PYTHON}）`,
    );
  }
  return spawnDetached(
    ASR_PYTHON,
    [path.join(ASR_DIR, 'asr_server.py')],
    ASR_DIR,
    asrEnv(),
    path.join(LOG_DIR, 'asr.log'),
  );
}

/** 起来之后等端口可用，最多等 timeoutMs */
async function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await health(port);
    if (value && value.ok) return value;
    await sleep(500);
  }
  return null;
}

async function run() {
  const delay = Number(args.delay ?? 25);
  // 先记一条再等待：登录后模型预热要一分多钟，中途被杀也要留下痕迹
  appendLog({ time: new Date().toISOString(), event: 'start', pid: process.pid, delaySec: delay });
  if (delay > 0) await sleep(delay * 1000);

  const report = { time: new Date().toISOString(), event: 'result', delaySec: delay, started: [], reused: [], errors: [] };

  if (!args['no-analysis']) {
    const current = await health(ANALYSIS_PORT);
    if (current && current.ok) {
      report.reused.push(`analysis(${current.version || '?'})`);
    } else {
      try {
        report.started.push(`analysis(pid ${startAnalysis()})`);
      } catch (err) {
        report.errors.push(`analysis: ${err && err.message ? err.message : err}`);
      }
    }
  }

  if (!args['no-asr']) {
    const current = await health(ASR_PORT);
    if (current && current.ok) {
      report.reused.push(`asr(${current.backend || '?'})`);
    } else {
      try {
        report.started.push(`asr(pid ${startAsr()})`);
      } catch (err) {
        report.errors.push(`asr: ${err && err.message ? err.message : err}`);
      }
    }
  }

  const analysis = await waitHealthy(ANALYSIS_PORT, 60000);
  const asr = await waitHealthy(ASR_PORT, 60000);
  report.analysis = analysis ? { ok: true, version: analysis.version || null } : { ok: false };
  // ASR 的模型是后台线程预加载的，这里只确认端口通了，不等 loaded
  report.asr = asr ? { ok: true, backend: asr.backend || null, loaded: Boolean(asr.loaded) } : { ok: false };
  appendLog(report);
  printJson(report);
  if (report.errors.length || !report.analysis.ok || !report.asr.ok) process.exitCode = 1;
}

function install() {
  if (!IS_WIN) throw new Error('开机自启目前只实现了 Windows 启动目录');
  const dir = startupDir();
  if (!fs.existsSync(dir)) throw new Error(`启动目录不存在：${dir}`);

  const script = path.join(HERE, 'autostart.mjs');
  const delay = Number(args.delay ?? 25);
  const invocation = `"${NODE}" "${script}" run --delay ${delay}`;
  const vbs = [
    "' ai-hear 开机自启：由 scripts/autostart.mjs install 生成，重装会覆盖，删掉本文件即关闭",
    'Option Explicit',
    'Dim shell',
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${REPO_ROOT}"`,
    `shell.Run "${invocation.replace(/"/g, '""')}", 0, False`,
    '',
  ].join('\r\n');

  // VBScript 只认 ANSI 或带 BOM 的 UTF-16LE，仓库路径含中文，必须写 Unicode
  const target = path.join(dir, VBS_NAME);
  fs.writeFileSync(target, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs, 'utf16le')]));

  return {
    ok: true,
    autostart: target,
    node: NODE,
    script,
    delaySec: delay,
    analysisPort: ANALYSIS_PORT,
    asrPort: ASR_PORT,
    disable: `node scripts/autostart.mjs uninstall`,
  };
}

function uninstall() {
  const target = vbsPath();
  const existed = fs.existsSync(target);
  if (existed) fs.rmSync(target, { force: true });
  return { ok: true, removed: existed, autostart: target };
}

async function status() {
  const target = vbsPath();
  const installed = fs.existsSync(target);
  const analysis = await health(ANALYSIS_PORT);
  const asr = await health(ASR_PORT);
  return {
    ok: true,
    autostart: {
      installed,
      file: target,
      updatedAt: installed ? fs.statSync(target).mtime.toISOString() : null,
    },
    analysis: analysis ? { ok: true, version: analysis.version || null, port: ANALYSIS_PORT } : { ok: false, port: ANALYSIS_PORT },
    asr: asr
      ? {
          ok: true,
          port: ASR_PORT,
          backend: asr.backend || null,
          device: (asr.instruments && asr.instruments.device) || null,
          loaded: Boolean(asr.loaded),
          demucs: Boolean(asr.demucs),
        }
      : { ok: false, port: ASR_PORT },
  };
}

if (args.help) {
  console.log(`开机自启（Windows）

用法：
  node scripts/autostart.mjs install     写入启动目录，登录后自动拉起 8787 / 8790
  node scripts/autostart.mjs uninstall   删除启动项
  node scripts/autostart.mjs status      查看启动项与环境变量状态
  node scripts/autostart.mjs run         启动器本体（缺哪个补哪个）

参数：
  --delay <秒>      登录后等多久再拉服务，默认 25
  --vosk            ASR 用轻量 Vosk 后端（默认 whisper）
  --no-asr          只拉分析服务
  --no-analysis     只拉 ASR
`);
  process.exit(0);
}

const handlers = { install, uninstall, status, run };
const handler = handlers[command];
if (!handler) {
  printJson({ ok: false, error: `未知命令：${command}（可选 install / uninstall / status / run）` });
  process.exit(1);
}

Promise.resolve()
  .then(handler)
  .then((result) => {
    if (result) printJson(result);
  })
  .catch((err) => {
    const message = err && err.message ? err.message : String(err);
    appendLog({ time: new Date().toISOString(), command, error: message });
    printJson({ ok: false, error: message });
    process.exit(1);
  });
