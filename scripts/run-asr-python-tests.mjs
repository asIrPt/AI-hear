// 在 npm test 末尾运行 ASR 服务的 Python 单元测试（不加载模型，只需要 numpy）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const asrDir = path.join(root, 'integrations', 'asr');
const venvPython = path.join(
  asrDir,
  '.venv',
  process.platform === 'win32' ? 'Scripts' : 'bin',
  process.platform === 'win32' ? 'python.exe' : 'python',
);

const candidates = [
  process.env.PYTHON,
  venvPython,
  process.platform === 'win32' ? 'python' : 'python3',
  'python',
].filter(Boolean);

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : 'pipe',
    env: process.env,
  });
}

let python = null;
for (const candidate of candidates) {
  if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
  if (run(candidate, ['--version']).status === 0) {
    python = candidate;
    break;
  }
}

if (!python) {
  if (process.env.CI) {
    console.error('[test:py] 未找到 Python，无法运行 ASR 单元测试');
    process.exit(1);
  }
  console.warn('[test:py] 未找到 Python，跳过 ASR 单元测试');
  process.exit(0);
}

let numpyOk = run(python, ['-c', 'import numpy']).status === 0;
if (!numpyOk) {
  run(python, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', 'numpy'], { inherit: false });
  numpyOk = run(python, ['-c', 'import numpy']).status === 0;
}
if (!numpyOk) {
  if (process.env.CI) {
    console.error('[test:py] 缺少 numpy，无法运行 ASR 单元测试');
    process.exit(1);
  }
  console.warn('[test:py] 缺少 numpy，跳过 ASR 单元测试');
  process.exit(0);
}

const compile = spawnSync(
  python,
  [
    '-m',
    'py_compile',
    path.join(asrDir, 'asr_server.py'),
    path.join(asrDir, 'test_asr_server.py'),
  ],
  { cwd: root, stdio: 'inherit', env: process.env },
);
if (compile.status !== 0) process.exit(compile.status ?? 1);

const tests = spawnSync(
  python,
  ['-m', 'unittest', 'discover', '-s', asrDir, '-p', 'test_*.py', '-v'],
  { cwd: root, stdio: 'inherit', env: process.env },
);
process.exit(tests.status ?? 1);
