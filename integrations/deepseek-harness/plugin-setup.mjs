#!/usr/bin/env node
/**
 * 把 ai-hear 的 DeepSeek Harness 插件壳装进某个 profile。
 *
 * 做的事：
 *   1. 在 profile 的 package.json 里把 @local/ai-hear-mcp 指向本仓库的 plugin 目录
 *      （link: 依赖），并把它加进 dsh.profile.bundles；
 *   2. 在 profile 的 node_modules/@local 下建（或重定向）目录联接。
 *
 * 装好后在 Harness 的插件列表里会出现「AI Hear 音乐分析」这一行，开关即启停。
 *
 * 用法：
 *   node integrations/deepseek-harness/plugin-setup.mjs
 *   node integrations/deepseek-harness/plugin-setup.mjs --profile web
 *   node integrations/deepseek-harness/plugin-setup.mjs --profile-dir <path>
 *   node integrations/deepseek-harness/plugin-setup.mjs --print
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, 'plugin');
const PACKAGE_NAME = '@local/ai-hear-mcp';
const BUNDLE_ID = 'ai-hear-mcp';
const VERSION = '0.6.14';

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
  console.log(`ai-hear DeepSeek Harness 插件安装器

用法：
  node integrations/deepseek-harness/plugin-setup.mjs [--profile desktop|web] [--profile-dir <path>] [--print]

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

  const linkSpec = `link:${toPosix(PLUGIN_DIR)}`;
  pkg.dependencies = pkg.dependencies || {};
  const previous = pkg.dependencies[PACKAGE_NAME] || null;
  pkg.dependencies[PACKAGE_NAME] = linkSpec;

  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  const bundleAdded = !bundles.includes(PACKAGE_NAME);
  if (bundleAdded) bundles.push(PACKAGE_NAME);
  pkg.dsh.profile.bundles = bundles;

  // node_modules/@local/ai-hear-mcp 目录联接，让 profile 能解析这个包
  const scopeDir = path.join(dir, 'node_modules', '@local');
  const linkPath = path.join(scopeDir, PACKAGE_NAME.split('/')[1]);
  const linkTarget = toPosix(PLUGIN_DIR);
  if (args.print) {
    printJson({
      ok: true,
      print: true,
      version: VERSION,
      profileDir: dir,
      packageFile: pkgFile,
      dependency: { [PACKAGE_NAME]: linkSpec, previous },
      bundleAdded,
      bundle: BUNDLE_ID,
      linkPath,
      linkTarget,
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
    bundleAdded,
    linkPath,
    linkTarget,
    plugin: path.join(PLUGIN_DIR, 'index.js'),
    serverName: 'ai-hear',
    toolNames: [
      'mcp__ai-hear__analyze_music',
      'mcp__ai-hear__music_analyzer_health',
      'mcp__ai-hear__music_analyzer_start',
      'mcp__ai-hear__query_analysis',
      'mcp__ai-hear__compare_tracks',
    ],
    nextSteps: [
      '重启 DeepSeek Harness（或重新加载该 profile）让插件树刷新',
      '打开 插件 列表，找到「AI Hear 音乐分析」，开关即启停 MCP 服务器与工具',
      '关掉 Settings → MCP 管理 里同名的 ai-hear 条目，避免重复注册',
    ],
  });
} catch (err) {
  printJson({ ok: false, error: err && err.message ? err.message : String(err) });
  process.exit(1);
}
