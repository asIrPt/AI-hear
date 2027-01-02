#!/usr/bin/env node
/**
 * 安装并启动本地 ASR 服务。
 *
 * 用法：
 *   node integrations/asr/setup.mjs                         # Vosk（默认，轻量）
 *   node integrations/asr/setup.mjs --backend whisper       # faster-whisper + Demucs
 *   node integrations/asr/setup.mjs --backend whisper --start
 *   node integrations/asr/setup.mjs --backend whisper --start --restart
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const VENV = path.join(HERE, '.venv');
const IS_WIN = process.platform === 'win32';
const PYTHON = IS_WIN ? path.join(VENV, 'Scripts', 'python.exe') : path.join(VENV, 'bin', 'python');
const MODEL_NAME = 'vosk-model-small-cn-0.22';
const MODEL_ROOT = path.join(os.homedir(), '.cache', 'ai-hear', 'asr');
const MODEL_DIR = path.join(MODEL_ROOT, MODEL_NAME);
const MODEL_URL = process.env.ASR_MODEL_URL || `https://alphacephei.com/vosk/models/${MODEL_NAME}.zip`;
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';
const ASR_LOG_DIR = path.join(REPO_ROOT, '.ai-hear');
const ASR_PID_FILE = path.join(ASR_LOG_DIR, 'asr.pid');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    if (['start', 'skip-model', 'restart', 'cpu', 'no-demucs', 'help'].includes(key)) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

const args = parseArgs(process.argv.slice(2));
const backend = String(args.backend || 'vosk').toLowerCase();
const whisperBackend = backend === 'whisper' || backend === 'faster-whisper';
const funasrBackend = backend === 'funasr' || backend === 'fun-asr' || backend === 'fun-asr-nano';
const autoBackend = backend === 'auto' || backend === 'hybrid';
const heavyBackend = whisperBackend || funasrBackend || autoBackend;
if (!heavyBackend && backend !== 'vosk') {
  printJson({ ok: false, error: `不支持的后端：${backend}（可选 vosk / auto / funasr / whisper）` });
  process.exit(1);
}
const whisperModel = args['whisper-model'] || process.env.WHISPER_MODEL || 'large-v3';
const isWhisperPath = path.isAbsolute(whisperModel) || /[\\/]/.test(whisperModel);
const whisperModelDir = isWhisperPath
  ? whisperModel
  : path.join(MODEL_ROOT, `faster-whisper-${whisperModel.replace(/[^\w.-]/g, '_')}`);
const funasrModelName = process.env.FUNASR_MODEL || 'FunAudioLLM/Fun-ASR-Nano-2512-hf';
const funasrModelDir = process.env.FUNASR_MODEL_PATH || path.join(MODEL_ROOT, 'fun-asr-nano-2512');
const langidModelName = process.env.ASR_LANGID_MODEL || 'tiny';
const langidModelDir =
  process.env.ASR_LANGID_MODEL_PATH || path.join(MODEL_ROOT, `faster-whisper-${langidModelName}`);
const whisperDevice = args.device || process.env.WHISPER_DEVICE || 'auto';
const whisperLanguage = args.language || process.env.WHISPER_LANGUAGE || 'auto';
const demucsEnabled = !args['no-demucs'];
const demucsModel = args['demucs-model'] || process.env.DEMUCS_MODEL || 'htdemucs';
const desiredBackend = whisperBackend ? 'faster-whisper' : funasrBackend ? 'funasr' : autoBackend ? 'auto' : 'vosk';
let demucsModelReady = false;

if (args.help) {
  console.log(`本地 ASR 安装器

用法：
  node integrations/asr/setup.mjs [--backend vosk|auto|funasr|whisper] [--start] [--restart]

--backend <name>    vosk（默认，轻量）、auto（推荐：先判语种，中文/日文走 Fun-ASR-Nano，
                    英文/其他走 Whisper large-v3）、funasr（只装 Fun-ASR-Nano）
                    或 whisper（只装 faster-whisper）
--start             安装完成后后台启动 ASR 服务
--restart           启动前先停止已有实例
--skip-model        跳过模型下载
--whisper-model     whisper 模型，默认 large-v3（可设 large-v3-turbo 换速度）
--stem-model        乐器分轨模型，默认 htdemucs_6s（额外拆吉他/钢琴）
--device            auto / cuda / cpu，默认 auto
--language          auto（默认，自动检测）/ zh / en / ja...
--no-demucs         关闭人声分离（更快，但唱歌识别更差）
`);
  process.exit(0);
}

function run(command, commandArgs, cwd, extraEnv) {
  const result = spawnSync(command, commandArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...(extraEnv || {}) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 退出码 ${result.status}`);
}

function detectPython() {
  const candidates = IS_WIN
    ? [['py', ['-3.11']], ['py', ['-3']], ['python', []]]
    : [['python3', []], ['python', []]];
  for (const [command, prefix] of candidates) {
    const result = spawnSync(command, [...prefix, '--version'], { encoding: 'utf8' });
    if (result.status === 0) return { command, prefix };
  }
  return null;
}

function hasModel() {
  return fs.existsSync(path.join(MODEL_DIR, 'am', 'final.mdl'));
}

async function checkHealth() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch('http://127.0.0.1:8790/health', { signal: controller.signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function stopExisting() {
  let pid = null;
  try {
    pid = Number.parseInt(fs.readFileSync(ASR_PID_FILE, 'utf8'), 10);
  } catch {
    return;
  }
  if (!Number.isFinite(pid) || pid <= 0) return;
  try {
    if (IS_WIN) spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGTERM');
  } catch {
    // 进程可能已经退出
  }
  try {
    fs.rmSync(ASR_PID_FILE, { force: true });
  } catch {
    // ignore
  }
}

async function main() {
  const python = detectPython();
  if (!python) throw new Error('未找到 Python 3.9+，请先安装 Python 3.11');

  if (!fs.existsSync(PYTHON)) {
    run(python.command, [...python.prefix, '-m', 'venv', VENV], HERE);
  }
  run(PYTHON, ['-m', 'pip', 'install', '-q', '--upgrade', 'pip'], HERE);

  if (heavyBackend) {
    if (args.cpu) {
      run(PYTHON, ['-m', 'pip', 'install', 'torch', 'torchaudio'], HERE);
    } else {
      try {
        run(
          PYTHON,
          ['-m', 'pip', 'install', 'torch', 'torchaudio', '--index-url', TORCH_INDEX],
          HERE,
        );
      } catch (err) {
        console.error(`[asr] CUDA 版 PyTorch 安装失败，改用 CPU 版：${err.message}`);
        run(PYTHON, ['-m', 'pip', 'install', 'torch', 'torchaudio'], HERE);
      }
    }
    run(
      PYTHON,
      ['-m', 'pip', 'install', '-q', '-r', path.join(HERE, 'requirements-whisper.txt')],
      HERE,
      { HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com', HF_HUB_DISABLE_XET: '1' },
    );
    if (funasrBackend || autoBackend) {
      run(
        PYTHON,
        ['-m', 'pip', 'install', '-q', '-r', path.join(HERE, 'requirements-funasr.txt')],
        HERE,
        { HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com', HF_HUB_DISABLE_XET: '1' },
      );
    }
    if ((funasrBackend || autoBackend) && !args['skip-model'] && !fs.existsSync(path.join(funasrModelDir, 'model.safetensors'))) {
      fs.mkdirSync(MODEL_ROOT, { recursive: true });
      const allowPatterns = [
        'config.json',
        'generation_config.json',
        'processor_config.json',
        'chat_template.jinja',
        'tokenizer.json',
        'tokenizer_config.json',
        'merges.txt',
        'vocab.json',
        'model.safetensors',
      ];
      const code =
        'from huggingface_hub import snapshot_download\n' +
        `print(snapshot_download(${JSON.stringify(funasrModelName)}, local_dir=${JSON.stringify(funasrModelDir)}, allow_patterns=${JSON.stringify(allowPatterns)}))\n`;
      try {
        run(PYTHON, ['-c', code], HERE, {
          HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
          HF_HUB_DISABLE_XET: '1',
        });
      } catch (err) {
        console.error(`[asr] Fun-ASR 模型下载失败，启动后会自动重试：${err.message}`);
      }
    }
    if (autoBackend && !args['skip-model'] && !fs.existsSync(path.join(langidModelDir, 'model.bin'))) {
      fs.mkdirSync(MODEL_ROOT, { recursive: true });
      const code =
        'from faster_whisper.utils import download_model\n' +
        `print(download_model(${JSON.stringify(langidModelName)}, output_dir=${JSON.stringify(langidModelDir)}))\n`;
      try {
        run(PYTHON, ['-c', code], HERE, {
          HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
          HF_HUB_DISABLE_XET: '1',
        });
      } catch (err) {
        console.error(`[asr] 语种判别模型下载失败，启动后会自动重试：${err.message}`);
      }
    }
    if ((whisperBackend || autoBackend) && !args['skip-model'] && !isWhisperPath && !fs.existsSync(path.join(whisperModelDir, 'model.bin'))) {
      fs.mkdirSync(MODEL_ROOT, { recursive: true });
      const code =
        'from faster_whisper.utils import download_model\n' +
        `print(download_model(${JSON.stringify(whisperModel)}, output_dir=${JSON.stringify(whisperModelDir)}))`;
      try {
        run(PYTHON, ['-c', code], HERE, {
          HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
          HF_HUB_DISABLE_XET: '1',
        });
      } catch (err) {
        console.error(`[asr] Whisper 模型下载失败，启动后会自动重试：${err.message}`);
      }
    }
    // Demucs 权重默认在首次分离时才下载，这里提前拉好，避免第一次分析卡住或离线失败
    if (!args['skip-model'] && demucsEnabled) {
      const stemModel = args['stem-model'] || process.env.INSTRUMENT_STEM_MODEL || 'htdemucs_6s';
      const modelsToFetch = [...new Set([demucsModel, stemModel])];
      for (const modelName of modelsToFetch) {
        const demucsCode =
          'from demucs.pretrained import get_model\n' +
          `get_model(${JSON.stringify(modelName)})\n` +
          `print("demucs model ready: ${modelName}")`;
        try {
          run(PYTHON, ['-c', demucsCode], HERE);
        } catch (err) {
          console.error(`[asr] Demucs 模型 ${modelName} 下载失败，首次分离时会自动重试：${err.message}`);
        }
      }
      demucsModelReady = true;
    }
  } else {
    run(PYTHON, ['-m', 'pip', 'install', '-q', '-r', path.join(HERE, 'requirements.txt')], HERE);
    if (!args['skip-model'] && !hasModel()) {
      fs.mkdirSync(MODEL_ROOT, { recursive: true });
      run(PYTHON, [path.join(HERE, 'download_model.py'), MODEL_URL, MODEL_ROOT], HERE);
    }
  }

  if (args.restart) {
    stopExisting();
    for (let i = 0; i < 20; i++) {
      if (!(await checkHealth())) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  let started = false;
  let health = await checkHealth();
  const backendMismatch = health && health.backend !== desiredBackend;
  if (args.start && (!health || (backendMismatch && args.restart))) {
    fs.mkdirSync(ASR_LOG_DIR, { recursive: true });
    const logPath = path.join(ASR_LOG_DIR, 'asr.log');
    const logFd = fs.openSync(logPath, 'a');
    const child = spawn(PYTHON, [path.join(HERE, 'asr_server.py')], {
      cwd: HERE,
      env: {
        ...process.env,
        ASR_HOST: '127.0.0.1',
        ASR_PORT: '8790',
        ASR_BACKEND: whisperBackend ? 'whisper' : funasrBackend ? 'funasr' : autoBackend ? 'auto' : 'vosk',
        VOSK_MODEL_PATH: MODEL_DIR,
        WHISPER_MODEL:
          fs.existsSync(path.join(whisperModelDir, 'model.bin')) ? whisperModelDir : whisperModel,
        WHISPER_LANGUAGE: whisperLanguage,
        WHISPER_DEVICE: whisperDevice,
        FUNASR_MODEL: funasrModelName,
        FUNASR_MODEL_PATH: funasrModelDir,
        FUNASR_DEVICE: whisperDevice,
        ASR_LANGID_MODEL: langidModelName,
        ASR_LANGID_MODEL_PATH: langidModelDir,
        DEMUCS: demucsEnabled ? '1' : '0',
        DEMUCS_MODEL: demucsModel,
        HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
        HF_HUB_DISABLE_XET: '1',
      },
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    fs.closeSync(logFd);
    fs.writeFileSync(ASR_PID_FILE, String(child.pid), 'utf8');
    started = true;

    const attempts = heavyBackend ? 1800 : 40;
    for (let i = 0; i < attempts; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      health = await checkHealth();
      if (health && health.loaded) break;
      if (health && health.error) break;
    }
  }

  const nextSteps = [];
  if (!health) {
    nextSteps.push('启动 ASR：node integrations/asr/setup.mjs --backend ' + (whisperBackend ? 'whisper' : funasrBackend ? 'funasr' : autoBackend ? 'auto' : 'vosk') + ' --start');
  } else if (backendMismatch) {
    nextSteps.push(`当前运行的是 ${health.backend}，需要加 --restart 切换到 ${desiredBackend}`);
  }
  nextSteps.push('分析服务需要设置 ASR_URL=http://127.0.0.1:8790/transcribe（默认值即为此）');
  if (autoBackend) {
    nextSteps.push('auto 后端首次会下载 Fun-ASR-Nano + Whisper large-v3 + tiny 语种模型（约 4.8GB）与 Demucs（约 1.3GB），请保持网络畅通');
    nextSteps.push('中文/日文走 Fun-ASR-Nano，英文/其他走 Whisper large-v3；GPU 只常驻当前引擎，切换引擎约需几秒');
  } else if (funasrBackend) {
    nextSteps.push('Fun-ASR-Nano 首次识别会下载约 2GB 模型与 Demucs（约 1.3GB），请保持网络畅通');
    nextSteps.push('显存不足或 CUDA 不可用时会自动回退 CPU，速度较慢');
  } else if (whisperBackend) {
    nextSteps.push('首次识别会下载 Whisper / Demucs 模型（约 1.6GB），请保持网络畅通');
    nextSteps.push('显存不足或 CUDA 不可用时会自动回退 CPU，速度较慢');
  } else {
    nextSteps.push('Vosk 是轻量离线模型，对唱歌的识别会有误差；需要更好效果请用 --backend auto');
  }

  printJson({
    ok: true,
    backend: desiredBackend,
    python: `${python.command} ${python.prefix.join(' ')}`.trim(),
    venv: VENV,
    model: whisperBackend
      ? fs.existsSync(path.join(whisperModelDir, 'model.bin'))
        ? whisperModelDir
        : whisperModel
      : funasrBackend
        ? fs.existsSync(path.join(funasrModelDir, 'model.safetensors'))
          ? funasrModelDir
          : funasrModelName
        : autoBackend
          ? `${funasrModelName} + ${whisperModel} + langid:${langidModelName}`
          : MODEL_DIR,
    device: heavyBackend ? whisperDevice : null,
    language: heavyBackend ? whisperLanguage : 'zh',
    demucs: heavyBackend ? demucsEnabled : null,
    demucsModelReady: heavyBackend && demucsEnabled ? demucsModelReady : null,
    modelReady: heavyBackend ? Boolean(health && health.loaded) : hasModel(),
    started,
    health,
    startCommand: `"${PYTHON}" "${path.join(HERE, 'asr_server.py')}"`,
    nextSteps,
  });
}

main().catch((err) => {
  printJson({ ok: false, error: err && err.message ? err.message : String(err) });
  process.exit(1);
});
