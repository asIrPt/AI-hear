#!/usr/bin/env node
/**
 * 把 ai-hear 的 DeepSeek Harness 语音识别 Provider 装进某个 profile。
 *
 * 做的事：
 *   1. 在 profile 的 package.json 里把 @local/ai-hear-speech 指向本仓库的
 *      speech 目录（link: 依赖）；
 *   2. 确保「语音输入」Bundle（@deepseek-ai/dsh-experimental-voice-input-bundle）
 *      已启用，并让 @local/ai-hear-speech 排在它后面——Provider 注册需要
 *      speechToText 服务，而且 patch 里的 defaultProvider 覆盖要作用在
 *      语音输入 Bundle 插入的 speech-to-text 条目上；
 *   3. 在 profile 的 node_modules/@local 下建（或重定向）目录联接。
 *
 * 装好后在 Harness 里重启，语音输入就会先经过 ai-hear 的 /prosody：
 * 转写文字的同时附上语气分析（语速、停顿、音高起伏、音量变化、重音词）。
 *
 * 用法：
 *   node integrations/deepseek-harness/speech-setup.mjs
 *   node integrations/deepseek-harness/speech-setup.mjs --profile web
 *   node integrations/deepseek-harness/speech-setup.mjs --profile-dir <path>
 *   node integrations/deepseek-harness/speech-setup.mjs --print
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPEECH_DIR = path.join(HERE, 'speech');
const PACKAGE_NAME = '@local/ai-hear-speech';
const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle';
const PROVIDER_ID = 'ai-hear';
const ENDPOINT = 'http://127.0.0.1:8787/prosody';
const VERSION = '0.6.17';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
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
  console.log(`ai-hear DeepSeek Harness 语音 Provider 安装器

用法：
  node integrations/deepseek-harness/speech-setup.mjs [--profile desktop|web] [--profile-dir <path>] [--print]

默认 profile：%USERPROFILE%\\.dsh\\profiles\\desktop（不存在时退回 web）
--print   只打印将要写入的内容，不改文件
`);
  process.exit(0);
}

function profileDir() {
  if (args['profile-dir']) return path.resolve(args['profile-dir']);
  const root = path.join(os.homedir(), '.dsh', 'profiles');
  const name = args.profile || 'desktop';
  const dir = path.join(root, name);
  if (fs.existsSync(dir)) return dir;
  const fallback = path.join(root, 'web');
  if (!args.profile && fs.existsSync(fallback)) return fallback;
  throw new Error(`dsh profile 不存在：${dir}（用 --profile-dir 指定实际路径）`);
}

const toPosix = (value) => value.replace(/\\/g, '/');

try {
  const dir = profileDir();
  const pkgFile = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`profile 缺少 package.json：${pkgFile}`);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));

  const linkSpec = `link:${toPosix(SPEECH_DIR)}`;
  pkg.dependencies = pkg.dependencies || {};
  const previous = pkg.dependencies[PACKAGE_NAME] || null;
  pkg.dependencies[PACKAGE_NAME] = linkSpec;

  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  const before = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  const voiceBundleAdded = !before.includes(VOICE_BUNDLE);
  const bundleAdded = !before.includes(PACKAGE_NAME);
  // 语音输入 Bundle 必须在前面：它插入 speechToText 服务和 speech-to-text 条目，
  // 我们的 patch 才能覆盖 defaultProvider，我们的 Provider 才能注册。
  const bundles = before.filter((name) => name !== PACKAGE_NAME);
  if (!bundles.includes(VOICE_BUNDLE)) bundles.push(VOICE_BUNDLE);
  bundles.push(PACKAGE_NAME);
  pkg.dsh.profile.bundles = bundles;

  // node_modules/@local/ai-hear-speech 目录联接，让 profile 能解析这个包
  const scopeDir = path.join(dir, 'node_modules', '@local');
  const linkPath = path.join(scopeDir, PACKAGE_NAME.split('/')[1]);
  const linkTarget = toPosix(SPEECH_DIR);
  if (args.print) {
    printJson({
      ok: true,
      print: true,
      version: VERSION,
      profileDir: dir,
      packageFile: pkgFile,
      dependency: { [PACKAGE_NAME]: linkSpec, previous },
      voiceBundleAdded,
      bundleAdded,
      bundles,
      linkPath,
      linkTarget,
      providerId: PROVIDER_ID,
      endpoint: ENDPOINT,
    });
    process.exit(0);
  }

  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  fs.mkdirSync(scopeDir, { recursive: true });
  const existing = fs.lstatSync(linkPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`${linkPath} 已存在且不是链接，请先手动移走`);
    }
    fs.unlinkSync(linkPath);
  }
  fs.symlinkSync(linkTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

  printJson({
    ok: true,
    version: VERSION,
    profileDir: dir,
    packageFile: pkgFile,
    dependency: { [PACKAGE_NAME]: linkSpec, previous },
    voiceBundleAdded,
    bundleAdded,
    bundles,
    linkPath,
    linkTarget,
    plugin: path.join(SPEECH_DIR, 'index.js'),
    providerId: PROVIDER_ID,
    endpoint: ENDPOINT,
    nextSteps: [
      '确认本机 ai-hear 分析服务在 http://127.0.0.1:8787 运行（/health 返回 ok:true）',
      '重启 DeepSeek Harness（或重新加载该 profile）',
      '在 插件 列表确认「AI Hear 语音输入（语气分析）」和「语音输入」都已启用；语音输入设置里的识别器选 AI Hear (8787)',
      '语言建议选「中文」：auto 时开头夹英文（如“ok，你听得见吗”）会被 Whisper 判成英文并把中文转成英文',
      '点击麦克风录一段话并停止，草稿里应出现「转写文本 + [语气分析] + [录音已保存：…]」',
      '录音默认存到 <仓库>/.ai-hear/voice/voice-*.mp3，可把路径交给 analyze_music 分析（含唱歌）',
    ],
  });
} catch (err) {
  printJson({ ok: false, error: err && err.message ? err.message : String(err) });
  process.exit(1);
}
