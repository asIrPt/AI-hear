#!/usr/bin/env node
/**
 * 生成可独立分发的 Trae 插件内容：
 *   - server/music-analyzer.js   从仓库根目录复制
 *   - server/analyze-core.mjs    从 integrations/server 复制并改写依赖路径
 *   - server/download.mjs        从 integrations/server 复制（URL 抓取 / yt-dlp）
 *   - server/vocal-construct.mjs 从 integrations/server 复制（声部构念表）
 *   - server/prosody-core.mjs    从 integrations/server 复制（语气分析）
 *   - server/classical-correct.mjs 从 integrations/server 复制（可选古文纠错）
 *   - server/visualize-core.mjs  从 integrations/server 复制（音高轨迹 / 钢琴卷帘图）
 *   - server/vendor/silk-wasm/   从 integrations/server/node_modules 复制
 *
 * 修改分析内核后重新运行：node trae-plugin/build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SERVER_DIR = path.join(HERE, 'server');
const VENDOR_DIR = path.join(SERVER_DIR, 'vendor', 'silk-wasm');
const CORE_SOURCE = path.join(REPO_ROOT, 'integrations', 'server', 'analyze-core.mjs');
const SILK_SOURCE = path.join(REPO_ROOT, 'integrations', 'server', 'node_modules', 'silk-wasm');

if (!fs.existsSync(SILK_SOURCE)) {
  console.error('缺少 silk-wasm，请先运行：cd integrations/server && npm install');
  process.exit(1);
}

fs.mkdirSync(SERVER_DIR, { recursive: true });

fs.copyFileSync(
  path.join(REPO_ROOT, 'music-analyzer.js'),
  path.join(SERVER_DIR, 'music-analyzer.js'),
);

let core = fs.readFileSync(CORE_SOURCE, 'utf8');
core = core.replace("from '../../music-analyzer.js'", "from './music-analyzer.js'");
core = core.replace("import silkWasm from 'silk-wasm';", "import silkWasm from './vendor/silk-wasm/lib/index.cjs';");
fs.writeFileSync(
  path.join(SERVER_DIR, 'analyze-core.mjs'),
  `// 由 trae-plugin/build.mjs 生成，请勿直接编辑\n${core}`,
  'utf8',
);

fs.rmSync(VENDOR_DIR, { recursive: true, force: true });
fs.cpSync(SILK_SOURCE, VENDOR_DIR, { recursive: true });

// URL 抓取与平台解析（yt-dlp）跟分析内核一起复制，插件才能独立工作
fs.copyFileSync(
  path.join(REPO_ROOT, 'integrations', 'server', 'download.mjs'),
  path.join(SERVER_DIR, 'download.mjs'),
);

// 声部构念表：analyze-core 直接 import，必须一起复制，否则插件加载即报错
fs.copyFileSync(
  path.join(REPO_ROOT, 'integrations', 'server', 'vocal-construct.mjs'),
  path.join(SERVER_DIR, 'vocal-construct.mjs'),
);

// 语气分析：analyze_prosody 直接 import，必须一起复制
fs.copyFileSync(
  path.join(REPO_ROOT, 'integrations', 'server', 'prosody-core.mjs'),
  path.join(SERVER_DIR, 'prosody-core.mjs'),
);

// 可选古文纠错：analyze-core 直接 import，必须一起复制
fs.copyFileSync(
  path.join(REPO_ROOT, 'integrations', 'server', 'classical-correct.mjs'),
  path.join(SERVER_DIR, 'classical-correct.mjs'),
);

// 可视化：音高轨迹 / 钢琴卷帘（频谱图仍由 analyze-core 的 renderSpectrogram 生成）
fs.copyFileSync(
  path.join(REPO_ROOT, 'integrations', 'server', 'visualize-core.mjs'),
  path.join(SERVER_DIR, 'visualize-core.mjs'),
);

console.log('trae-plugin/server 已生成');
