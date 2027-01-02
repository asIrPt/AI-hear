# ai-hear

[![M8ven Score](https://m8ven.ai/badge/mcp/asirpt-ai-hear-6p97up?v=1cf0f7e76354b7e7baf43bf9f669c0a7)](https://m8ven.ai/mcp/asirpt-ai-hear-6p97up?s=readme)
[![Glama Score](https://glama.ai/mcp/servers/asIrPt/AI-hear/badges/score.svg)](https://glama.ai/mcp/servers/asIrPt/AI-hear)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node](https://img.shields.io/badge/Node.js-18%2B-brightgreen.svg)
![MCP Ready](https://img.shields.io/badge/MCP-ready-blue.svg)

### 让 AI 听见任何声音

把任意音频 / 视频——**音乐、语音、环境声、噪声**——转成结构化 JSON：音乐给调性、节奏、情感、乐器时间线和歌词对齐，语音给转写与语气，环境声给声音事件与时间线。直接喂给 MCP、Bot 或你自己的 Agent。

不用懂音乐信息检索，也不用先配一堆模型——**30 秒先在浏览器里听一段**。

> **在线体验（无需安装）**：<https://asirpt.github.io/AI-hear/> —— 打开页面，把任意音频拖进去即可看结果。

![浏览器测试台分析结果](docs/assets/browser-analysis.png)

> 浏览器测试台：拖入音频即可在本地得到调性、音高、和弦、节奏、音色与情感 / 非音乐判断；音频不会上传到任何服务器。

## 它能做什么

- **听懂音乐结构**：调性、BPM、和弦进行、旋律走向、频谱走势、情感倾向、乐器时间线、人声特征、LRC 歌词对齐，输出可直接喂给 LLM 的结构化结果。
- **也能听非音乐的声音**：环境声与声音事件时间线（狗叫、脚步、车流、雨声、警报、电钻等）、语音语气（语速 / 停顿 / 音高起伏 / 重音）、声纹比对，以及自动噪声门控——是噪声就如实标成「非音乐/噪声」，不硬算调性和情感。
- **接入你的 AI 工作流**：既可作为 MCP 工具（DeepSeek Harness / Trae / WorkBuddy / Claude Code / Codex），也有通用 HTTP 分析服务、CLI 和 10 个开箱即用的 Bot 适配器（QQ / Discord / Telegram / 飞书 / 微信 / Koishi / NoneBot2 / Yunzai 等）。
- **不止“测一测”**：还提供频谱图 / 音高轨迹 / 钢琴卷帘可视化、768 维通用音频嵌入「耳朵」、WebSocket / HTTP 实时流式分析，以及可复跑的评测集。

## 30 秒快速体验

只需要 Node.js 18+，**不需要 `npm install`**，也不需要 Python / ffmpeg：

```bash
git clone https://github.com/asIrPt/AI-hear.git
cd AI-hear
node scripts/demo.mjs --open
```

浏览器会自动打开测试台；把 `docs/assets/demo.wav`（或任意 mp3 / wav / flac / m4a / ogg，音乐、语音、环境录音都行）拖进去，3 秒左右就能看到分析结果。也可以直接用 `npm run demo`。

想直接跑分析服务（Docker 一行启动，镜像已带 ffmpeg）：

```bash
docker compose up -d
curl.exe http://127.0.0.1:8787/health
```

看到 `{"ok":true,"version":"0.12.0","ffmpeg":true}` 就绪。最小命令行分析（需要先安装服务依赖）：

```bash
cd integrations/server
npm install
node analyze.mjs "C:\music\song.mp3"
```

## 输出长什么样

`POST /visualize` 或 MCP 的 `analyze_music(image: true)` 会直接产出下面三张图：

| 频谱图（时间 / 频率刻度） | 音高轨迹（主导基频） | 钢琴卷帘 |
|---|---|---|
| ![频谱图](docs/assets/demo-spectrogram.jpg) | ![音高轨迹](docs/assets/demo-pitch.png) | ![钢琴卷帘](docs/assets/demo-piano-roll.png) |

结构化结果（`/analyze`、CLI 与 MCP 返回的 `result`，节选）：

```json
{
  "key": { "name": "C 大调", "confidence": 0.62 },
  "rhythm": { "bpm": 119 },
  "emotion": { "label": "欢快明亮", "valence": 66, "arousal": 76 },
  "instruments": { "primary": "钢琴", "source": "ast" },
  "melody": { "direction": "下行", "notes": [/* 音符 */] },
  "lyrics": { "lines": [/* 逐句时间轴、和弦与响度 */] }
}
```

非音乐声音会走另一套字段（需要 ASR / AST 服务）：语音看 `POST /prosody` 的语速、停顿、音高起伏与重音词；环境声在 `instruments.events` 与 `instrumentTimeline[].events` 里给声音事件和时间线；噪声则标 `"noise": { "detected": true, "label": "非音乐/噪声" }`，不会硬套音乐标签。

## 选一条路线开始

| 你是谁 | 从这里开始 |
|---|---|
| 我想先玩一下 / 看效果 | [30 秒快速体验](#30-秒快速体验) 或 `node scripts/demo.mjs --open` |
| 我是 AI Agent / MCP 用户 | [DeepSeek Harness 插件](docs/ADVANCED.md#deepseek-harnessdsh插件) · [Trae 插件](docs/ADVANCED.md#trae-ide-插件) · [WorkBuddy 插件](docs/ADVANCED.md#workbuddy-mcp-插件) · [Codex / Claude Code / Grok Build](docs/ADVANCED.md#codex--claude-code--grok-build) |
| 我是 Bot 开发者 | [Bot 适配总览](docs/ADVANCED.md#bot-适配) · [一键安装](docs/ADVANCED.md#一键安装ai--脚本) |
| 我想自己写代码调用 | [HTTP API](docs/ADVANCED.md#http-api) · [Node / 浏览器内核用法](docs/ADVANCED.md#分析内核用法) · [流式与嵌入](docs/ADVANCED.md#能力) |
| 我关心测量细节 / 评测 | [完整技术文档](docs/ADVANCED.md) · [评测集](docs/ADVANCED.md#评测集) · [已知限制](docs/ADVANCED.md#已知限制) |

## 主要能力一览

- **音乐分析**：调性、节奏、和弦、旋律、情感、音色、乐器推测（有 ASR 服务时走 AST + Demucs 分轨时间线）。
- **环境声与噪声**：声音事件识别与时间线（狗叫、脚步、车流、雨声、警报、电钻等），噪声门控自动识别非音乐/噪声。
- **人声与语音**：人声轨声部印象（听起来偏男声／偏女声 + 置信度，不是性别鉴定）/音域/颤音/气声、音色记忆（声纹比对）、语音语气分析（语速、停顿、音高起伏、重音词）。
- **视觉与实时**：频谱图 / 音高轨迹 / 钢琴卷帘；`POST /stream` 与 `WS /stream` 实时逐帧分析。
- **给模型的耳朵**：768 维通用音频嵌入，支持嵌入相似度与 MCP 调用。
- **工程能力**：MP3 / WAV / SILK / FLAC / OGG / M4A 等格式、B 站/YouTube/抖音链接直听、古文纠错、Docker 一键部署、回归评测基线。

> 详细的构念定义、阈值、版本溯源与全部 API 参数在 [docs/ADVANCED.md](docs/ADVANCED.md)；运行环境与一键安装见 [AGENTS.md](AGENTS.md) 与 [manifest.json](manifest.json)。

## Star 一下

如果这个项目让你觉得「AI 应该能听懂任何声音」，欢迎点个 Star 支持一下——这能让更多需要它的人发现这个项目；有想法、想要的新能力或发现问题，也欢迎直接提 Issue。

**Keywords**：MCP · MCP Server · 声音分析 · 音频分析 · 音乐分析 · 音乐信息检索 · 环境声识别 · 声音事件检测 · 语音语气分析 · 声纹比对 · 调性识别 · 和弦识别 · 节奏检测 · 情感分析 · 歌词对齐 · 乐器识别 · 音频嵌入 · 实时流式 · NoneBot2 · Koishi · Yunzai · QQ 机器人 · Discord · Telegram · 飞书 · 微信 · DeepSeek Harness · Trae · Claude Code · Codex · audio analysis · music analysis · sound event detection · audio tagging · music information retrieval · chatbot

MIT License · 当前版本 0.12.0
