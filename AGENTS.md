# AGENTS.md

面向 AI 编码代理的安装说明。目标：在你拥有 shell 与目标 bot 目录写权限的前提下，尽量自动完成 `ai-hear` 的安装。

当前版本：**0.12.0**

## 0. 先决条件

- 仓库公开：`https://github.com/asIrPt/ai-hear`（Public），clone 不需要 token。
- Node.js 18+（安装器与分析服务需要）。
- 需要 MP3/OGG/FLAC/M4A/AMR 或 MP4/MOV/MKV/WEBM 等视频容器时，目标机器需要 ffmpeg；WAV 和 SILK 不需要。视频会自动抽取音轨，只分析声音。
- 需要“给个链接就听”时，直链不需要额外依赖；平台页面（B站 / YouTube / 抖音等）需要 `yt-dlp`，`node integrations/asr/setup.mjs --backend whisper` 会顺带装进 `integrations/asr/.venv`（分析服务会自动找到），也可用 `YT_DLP` 指定路径。
- Python 适配器需要 Python 3.10+；Mirai 需要 JDK 17 + Gradle 7.6.x；ZeroBot 需要 Go 1.21+。
- 你**不能**自动获得平台凭证（Discord Token、Telegram Token、QQ AppSecret、飞书 AppSecret 等），必须让用户提供或使用目标机器已有环境变量。

**安全规则**

- 不要打印、提交、回显任何 token、AppSecret、cookie。
- 不要把凭证写进仓库；只写入目标机器上的 `.env` 或环境变量。
- 不要在没有用户确认时覆盖已有插件目录；安装器默认拒绝覆盖，只有 `--force` 才覆盖。
- 不要强制 push、重写 git 历史或把服务直接暴露到公网。

## 1. 确认目标 bot

读取仓库根目录的 `manifest.json`，用 `bots[].id` 确认目标框架。当前支持：

| id | 框架 | 类型 |
|---|---|---|
| `koishi` | Koishi | 插件 |
| `yunzai` | Yunzai / Miao-Yunzai | 插件 |
| `nonebot2` | NoneBot2 | 插件 |
| `qq-official` | QQ 官方机器人（botpy） | 独立应用 |
| `mirai` | Mirai | 插件 |
| `zerobot` | ZeroBot | 独立应用 |
| `discordjs` | Discord.js | 独立应用 |
| `telegram` | Telegram（grammY） | 独立应用 |
| `feishu` | 飞书 / Lark | 独立应用 |
| `wechat` | 微信（Wechaty） | 独立应用 |

### 本地 ASR（歌词识别）

如果用户需要“自动识别歌词”，先安装并启动本地 ASR：

```bash
# 轻量：Vosk
node integrations/asr/setup.mjs --start

# 更好效果：先判语种再切模型（推荐：中文/日文 → Fun-ASR-Nano，英文/其他 → Whisper large-v3；需要 GPU 或耐心等 CPU）
node integrations/asr/setup.mjs --backend auto --start --restart

# 也可只装单一后端
node integrations/asr/setup.mjs --backend funasr --start --restart
node integrations/asr/setup.mjs --backend whisper --start --restart
```

服务监听 `http://127.0.0.1:8790`，分析服务默认 `ASR_URL` 指向它。`analyze_music` 与各 bot 适配器默认发送 `asr: true`；`query_analysis` 默认 `false`（按段查询不触发整曲 ASR），`/compare` 固定 `false`（关系层只比测量量）。ASR 不可用时会退回纯音乐分析，不会让分析失败。

同一服务还提供 `POST /instruments`：按 10 秒窗口返回乐器时间线（AudioSet AST，首次约 350MB 模型）。默认先用 Demucs 6 轨模型（`htdemucs_6s`）分轨再逐轨分类，额外拆出吉他/钢琴，避免吉他误判成钢琴；贝斯不能只按能量占比兜底（`htdemucs_6s` 会把低音钢琴/大提琴也塞进 bass 轨），还要求 bass 轨 AST 判成贝斯且置信度过半（`INSTRUMENT_BASS_MIN_CONFIDENCE` 默认 0.5），否则回退到整曲混音窗分类；反过来，贝斯高把位泛音/和弦被 AST 听成弹拨乐时，若整窗 250 Hz 以下能量占比 ≥ `INSTRUMENT_BASS_LOW_RATIO`（默认 0.8）、谱质心 ≤ `INSTRUMENT_BASS_MAX_CENTROID`（默认 230 Hz）且候选含贝斯，就改判贝斯；JS 启发式兜底也按低质心、极低 250 Hz 占比、清晰发声帧与谐波证据判断贝斯，并在低音区特征明显时压低钢琴/吉他分；分析服务默认 `INSTRUMENTS_URL` 指向它，不可用时回退 JS 启发式。`INSTRUMENTS=0` 可关闭，`INSTRUMENT_STEMS=0` 关闭分轨，`INSTRUMENT_STEM_MODEL` 可换回 `htdemucs`，`INSTRUMENT_WINDOW_SEC` 调整分段秒数；`INSTRUMENT_STEM_MIN_SHARE`（默认 0.2）低于该能量占比的 guitar/piano 专用轨不采信，改回原混音 AST（原混音主类可用时优先于很轻的 other 轨，鼓轨占比 ≥0.3 且不低于 other 时用鼓兜底）；`Keyboard (musical)` 归合成器、`Wind instrument, woodwind instrument` 归管乐（前者避免电声/合成器曲被误判钢琴，后者补回笛子/木管证据）。分轨失败退回整曲分类时 `instrumentTimelineSource=ast-whole`，摘要会出现「整曲分类：分轨不可用」。AudioSet 词表没有琵琶、古筝、二胡等中文标签，这类乐器最多只能识别到“弹拨乐/管乐/弦乐”。

`POST /vocal` 用 Demucs 分离人声轨并返回 16k 单声道 WAV 的 Base64；分析服务在 `vocal: true` 时调用它，输出声部印象（`听起来偏男声` / `听起来偏女声` + `genderConfidence`，不是性别鉴定）、音域、平均音高、颤音、气声与演唱情感，并按 10 秒窗口给出音区时间线（低音区 / 中音区 / 高音区 / 双音区交替），`VOCAL_WINDOW_SEC` 可调窗口。**声部是整条轨的属性，只判一次**：看音区 5% 分位（稳定唱到的最低音）——< 150 Hz 给“听起来偏男声”、> 195 Hz 给“听起来偏女声”、150–195 Hz 为两性重叠区一律输出“中性/未定”；再用 `/vocal` 返回的人声轨 AST 标签 `Male singing` / `Female singing` 做反证，指向相反时降级为“中性/未定”（只否决不反向改判）；双音区交替覆盖过半窗口、或说唱/念白时也判未定。置信度 `genderConfidence = 0.5 + 0.5 × min(1, 距判定边界的半音数 / 12)`（未定为 `null`）只是音高证据强弱的启发式映射，不是校准概率；唱歌、耳语、孩子、伪音、烟嗓或多人叠唱时音高与 AST 音色标签都可能翻车，结果只作“听起来偏……”的参考。音区边界用音名锚点 A3 = 220 Hz、A4 = 440 Hz，不随曲目移动。“双音区交替”只描述有两个高度在来回切换，不声称两个人——基频分不出对唱与旋律往返。分位点、阈值、边界登记在 `integrations/server/vocal-construct.mjs` 的构念表里，`rev` 随结果输出（`genderEvidence.profileRev`），改数字必须升 rev。音高稳定段（±50 音分内保持 ≥0.3 秒）占比不到一半时判为**说唱/念白**：音区时间线与声部结论都不输出，只给 `style: "说唱/念白"` 与原因——说唱没有持续音，音高轨迹由辅音和鼓点串音主导，按音区判性别必然错。结论带 `genderEvidence`（音高结论 `pitchVerdict` / `pitchConfidence`、AST 标签 `astSinging` / `astRelation` 等）便于核对。判断“这条轨有没有人声”用 `voicedShare`（`genderEvidence.voicedShare`）：**分母只数发声帧**，静音帧不参与音高检测也不进分母——用全曲帧数当分母等于拿“素材里有多少停顿”否证人声，3 秒语音和前奏很长的歌都会被误判成没有人声（`rev2` 修的就是这个）。纯音乐会被判定为“未检测到明显人声”。分离出的人声轨还会按 10 秒窗自己做一次乐器分类（`stemInstruments`）：若至少一半窗口被判成弦乐/管乐/钢琴等持续音乐器、且没有歌声类标签，则输出 `未检测到明显人声（人声轨更像弦乐）` 并附 `likelyInstrument`——独奏弦乐会被 Demucs 收进 vocals，只按音高会被读成女声。乐器识别不再按分轨能量占比改判清唱，分类器给出的主类、候选、置信度与低置信标记原样保留；人声分析只有 `vocal_source=original` 才直接用原音频，其余（auto / mix）走 Demucs 分离。`VOCAL_URL` 可改地址，`DEMUCS=0` 会关闭。

ASR 后端（`ASR_BACKEND`）可选 `vosk` / `auto` / `funasr` / `whisper`。**`auto`（推荐，按语种路由）**：先用 `faster-whisper-tiny`（CPU int8，约 75MB，`ASR_LANGID_MODEL` / `ASR_LANGID_MODEL_PATH` / `ASR_LANGID_MIN_PROBABILITY`）判整首语种（原混音前 30 秒即判，0.5–0.7 秒），中文/粤语等 `zh*` 与 `ja*` 走 Fun-ASR-Nano，英文及其他语言走 Whisper large-v3；语种置信度低于阈值（默认 0.5）或检测失败时回退 Whisper；语音输入（`speech: true`）固定走 Whisper。GPU 只常驻当前引擎，切换前会卸载另一个模型（首次加载约几秒），`/health` 的 `backend` 为 `auto`、`activeEngine` 显示当前引擎。**`funasr`（只装 Fun-ASR-Nano）**：通义 FunAudioLLM 的 800M 中/英/日歌声与说唱模型，用 `transformers>=5.17` 原生实现（`Fun-ASR-Nano-2512-hf`，约 1.6GB 下载，首次安装 PyTorch + Demucs 同 Whisper 后端；5.17+ 升级放在 `requirements-funasr.txt`，由 `setup.mjs --backend funasr/auto` 额外安装，`requirements-whisper.txt` 保持 `transformers>=4.40`，不强制抬升纯 Whisper 链路）；长音频按静音点切 ≤25 秒块并裁掉首尾静音（`FUNASR_CHUNK_SEC` 可调），完事再用模型输出的 token 概率聚成句置信度、按块内字符比例估算词时间戳（非逐字强制对齐）；`FUNASR_MODEL` / `FUNASR_MODEL_PATH` / `FUNASR_DEVICE` / `FUNASR_MAX_NEW_TOKENS` 可调，`/health` 的 `backend` 为 `funasr`。实测中文歌比 Whisper large-v3 明显更准（《5:20AM》粗 CER 0.52→0.40、疑似句 50%→27%；《明天，你好》低置信 5/59→1/52），英文歌不如 Whisper large-v3 稳，英文素材建议切回 `ASR_BACKEND=whisper`。**`whisper` 后端**：首次安装 PyTorch（约 2.7GB）并下载 `large-v3`（约 3.1GB；设 `WHISPER_MODEL=large-v3-turbo` 可换约 1.6GB 的轻量模型，速度更快但中文歌声效果略差），同时预下载 Demucs 权重（`htdemucs` 约 80MB、`htdemucs_6s` 约 52MB，缓存在 `~/.cache/torch/hub/checkpoints`）；CUDA 不可用时自动回退 CPU。默认自动检测语言（`WHISPER_LANGUAGE=auto`），也可指定 `zh` / `en` / `ja` 等；自动检测到中文时用中文歌词提示词 `WHISPER_PROMPT_ZH`（默认「请用简体中文转写这首歌的歌词。」），其他语言用 `WHISPER_PROMPT`（默认英文歌词提示，显式设置后所有语言都用它）；`condition_on_previous_text` 默认关闭（`WHISPER_CONDITION=1` 可开启），避免一次字幕套话/幻觉被上下文带到整首，歌词转写还会丢弃常见的字幕署名套话（Transcription by / 中文字幕志愿者 等）。另有 `ASR_BACKEND`、`WHISPER_MODEL`、`WHISPER_DEVICE`、`DEMUCS=0`、`ASR_LOW_CONFIDENCE`。没有 LRC 时会先按文件名（歌手 - 歌名）查在线歌词库（LRCLIB，中文曲再查网易云、QQ 音乐），命中就用准确歌词，找不到再走 ASR；可用 `LYRICS_LOOKUP=0` 关闭，只发送歌名/歌手，不上传音频。ASR 结果低于阈值的句子末尾会标 `（?）`，摘要里显示“疑似听错”。唱歌识别仍建议人工校对；已有 LRC 时直接传 LRC 更准。

### DeepSeek Harness（dsh）

目标运行时：**DeepSeek Harness 应用 0.2.2-rc.5**（以 `DeepSeek Harness.exe` 的 FileVersion 为准，不看 `dsh --version` 或 web profile），内置 `@deepseek-ai/dsh-mcp-manager`。

```bash
cd integrations/deepseek-harness
npm install
node setup.mjs
```

`setup.mjs` 只生成 MCP 管理器配置（`config.servers`），**不要修改 `cordis.patch.yml`**。

让用户在 dsh 的 **Settings → MCP 管理** 中添加服务器：

- 名称：`ai-hear`
- transport：`stdio`
- command：`node`
- args：`<仓库绝对路径>/integrations/deepseek-harness/server.mjs`
- env：`MUSIC_ANALYZER_URL`、`ASR_URL`

工具名：

- `mcp__ai-hear__analyze_music`（参数：`file_path` 或 `url`，可选 `lrc_path`、`asr`、`asr_url`、`title`、`artist`、`detail` 默认 minimal、`vocal` 默认 false、`vocal_source`、`classical` 默认 false（对 ASR 文言文做可选 LLM 纠错）、`image` 默认 false（三张图：频谱图/音高轨迹/钢琴卷帘）、`image_types` 可选 `spectrogram` / `pitch` / `pianoRoll` 只取其中几张）
- `mcp__ai-hear__analyze_prosody`（参数：`file_path`，可选 `asr` 默认 true、`asr_url`、`classical` 默认 false（对 ASR 文言文做可选 LLM 纠错）、`title`（篇名，纠错上下文）、`endpoint`；语音输入走这个，返回语速/停顿/音高起伏/音量变化/重音词；ASR 只用于词级时间戳与字数，不返回转写全文；`classical: true` 且纠错成功时额外返回 `correctedText` 与 `classicalCorrection`）
- `mcp__ai-hear__music_analyzer_health`
- `mcp__ai-hear__music_analyzer_start`（参数：可选 `port`）
- `mcp__ai-hear__query_analysis`（参数：`file_path`、`start`、`end` 单次最多 120 秒、可选 `asr` / `vocal` / `sections`）
- `mcp__ai-hear__compare_tracks`（参数：`file_a`、`file_b`；只比测量量，不产情感标签）
- `mcp__ai-hear__embed_audio`（参数：`file_path` 或 `url` 二选一；返回 768 维 L2 归一化通用音频嵌入，来自 ASR 服务 `/audio/embedding`，需要 Whisper/transformers 环境）
- `mcp__ai-hear__audio_similarity`（参数：`a_file_path` / `a_url`、`b_file_path` / `b_url`，每侧二选一；返回两段音频嵌入的余弦相似度）

`analyze_music` 的 `asr` 默认 true；没有 LRC 时先查在线歌词库，再调用 ASR 生成歌词并对齐。`detail` 默认 `minimal`（约 1 KB、几百 token，只回十几个标量），传 `compact` 才带逐窗时间线，传 `full` 返回完整字段；`image: true` 额外返回三张 1000×500 图（频谱图 JPEG，带时间/频率刻度与 dB 色标；音高轨迹 PNG；钢琴卷帘 PNG），`image_types` 可只选其中几张；后两张按主导基频绘制，复调/大编制混音下仅作参考，附图说明会附上低置信原因（`pitchQuality`）。整首逐窗数据不要一次拉完，用 `query_analysis` 按秒取：同一文件首次会分析并缓存，后续只返回该段窗口/乐器/曲线/歌词，通常几百字节。

工具返回的是测量数据，只用来帮 Agent 听懂任何声音（音乐、语音、环境声都算）。MCP `initialize` 的 `instructions` 要求 Agent：**只发感觉、不发数据**——用自然语言讲听到的画面、情绪、气质、律动和结构，像分享一次聆听体验；不要主动输出 JSON、字段名、逐窗数组或调性/BPM/百分比/dB/秒数/置信度等测量数字，这些只留在心里支撑感受；只有用户明确追问技术细节时才给必要的少量结论，仍不要贴结构化数据；需要细节用 `query_analysis` 按秒取。同时提醒 Agent：**这不是工作，就是一个享受的过程**。

MCP 管理器里的服务器不会出现在 Harness 的「插件」列表。需要带开关的插件条目时，装仓库里的插件壳：

```bash
node integrations/deepseek-harness/plugin-setup.mjs            # 默认 desktop profile
node integrations/deepseek-harness/plugin-setup.mjs --profile web
node integrations/deepseek-harness/plugin-setup.mjs --print    # 只打印
```

它把 profile 的 `package.json` 里 `@local/ai-hear-mcp` 指向本仓库 `integrations/deepseek-harness/plugin/`（`link:`），加入 `dsh.profile.bundles` 并建 `node_modules/@local` 目录联接；重启 Harness 后「插件」列表出现「AI Hear 声音分析」，开关即启停 MCP 服务器。装了这个壳就不要再在 Settings → MCP 管理 里重复添加同名 `ai-hear`。

### 语音输入（语气分析）

如果用户要求让 DSH 的语音输入先经过 ai-hear 分析语气，用 `speech-setup.mjs`：

```bash
node integrations/deepseek-harness/speech-setup.mjs            # 默认 desktop profile
node integrations/deepseek-harness/speech-setup.mjs --profile web
node integrations/deepseek-harness/speech-setup.mjs --print    # 只打印
```

它把 `@local/ai-hear-speech` 指向本仓库 `integrations/deepseek-harness/speech/`（`link:`），启用内置的「语音输入」Bundle（`@deepseek-ai/dsh-experimental-voice-input-bundle`）并把本 Provider 排在它后面，再通过 patch 把 `speech-to-text` 的 `defaultProvider` 设为 `ai-hear`、`language` 设为 `zh`。重启 Harness 后，语音输入录下的 16 kHz 单声道 PCM16 WAV 会转发到 `http://127.0.0.1:8787/prosody`，Provider 会把 DSH 选择的 `language` 一起转发，ASR 服务按请求级语言提示识别（`zh` 时不会把中文转成英文；`auto` 时开头夹英文可能被 Whisper 判成英文并输出英文译文，所以默认用 `zh`）。返回的 `text` 是「`[语气分析]`（语速/停顿/音高起伏/音量变化/重音词）+ `[录音已保存：<路径>]`」，**不返回转写全文**（ASR 只用于词级时间戳与字数）；需要单独分析语音文件时可用 MCP 工具 `analyze_prosody`。每次转写成功后还会把录音存到 `<仓库>/.ai-hear/voice/voice-*.mp3`（用 ffmpeg 转码，找不到 ffmpeg 时保留 WAV；取消或转写失败不落盘），按数量与天数自动清理旧文件（默认保留最近 50 个、超过 30 天删除，`maxFiles` / `maxAgeDays` 可调，设 0 关闭该条规则），并在 `text` 末尾附 `[录音已保存：<路径>]`，可以直接把路径交给 `analyze_music` 分析（包括对着语音输入唱歌）。Bundle patch 还把语音输入上限放宽到 300 秒 / 16MB（默认 120 秒 / 4MB）。DSH 语音输入固定只给 16 kHz 单声道 WAV，MP3 只是换容器，不会补回高频与立体声。端点可用插件配置 `endpoint` 或环境变量 `AI_HEAR_PROSODY_URL` 改；`save: false` 关闭落盘，`saveDir` 或 `AI_HEAR_VOICE_DIR` 改目录；服务没启动时会报「ai-hear 分析服务不可用」，不会回退到其他识别器。

### Trae IDE 插件

如果用户要求“让 Trae 能听音乐”或安装 Trae 插件，使用仓库根目录的 `trae-plugin/`：

```bash
node trae-plugin/setup.mjs
```

它会写入项目级 `.trae/mcp.json`，保留已有 MCP server，并备份原文件。之后需要重启 Trae 或重新加载工作区，再新开对话。

工具名（可能带 Trae 的 server 前缀）：

- `analyze_music`（参数：`file_path`，或改传 `url` 抓链接，可选 `lrc_path`、`asr` 默认 true、`asr_url`、`title`、`artist`、`detail`、`vocal` 默认 false、`vocal_source`、`classical` 默认 false）
- `analyze_prosody`（参数：`file_path`，可选 `asr` 默认 true、`asr_url`、`language`、`classical` 默认 false、`title` 篇名；分析语音的语气：语速/停顿/音高起伏/音量变化/重音词，不返回转写全文；`classical: true` 且纠错成功时额外返回 `correctedText` 与 `classicalCorrection`）
- `music_analyzer_health`

这个插件是自包含的，直接分析本地文件，不依赖 HTTP 分析服务；ASR 服务启动后会额外生成歌词。WAV/SILK 不需要 ffmpeg；MP3/OGG/FLAC 等需要本机 ffmpeg。MCP `instructions` 与 `skills/ai-hear/SKILL.md` 要求 AI 只发感觉、不发数据（不主动贴 JSON、字段名或测量数字），并记着「这不是工作，就是一个享受的过程」。

#### 本机语音输入（独立功能，Windows）

`voice-input/` 提供独立的本机热键语音输入，不绑定 Trae：任意窗口按热键录音，结束后做 ASR 转写 + 语气分析 + 保存录音，再把勾选的内容粘贴回当前窗口。需要设置时打开窗口：

```bash
node voice-input/voice-input.mjs gui                       # 打开设置窗口（也可双击 voice-input/voice-input.cmd）
node voice-input/voice-input.mjs start                     # 后台启动（按配置）
node voice-input/voice-input.mjs status
node voice-input/voice-input.mjs toggle                    # 开始/结束录音（等同按热键）
node voice-input/voice-input.mjs stop
node voice-input/voice-input.mjs process <音频文件>         # 单独分析并保存录音，打印要插入的文本
```

设置窗口里可以录制新热键（需含 Ctrl / Alt / Shift / Win，Esc 取消，默认 `Ctrl+Alt+Space`）、勾选插入内容（`[语音转写]` / `[语气分析]` / `[录音已保存：路径]`，至少一项）、选麦克风、最长录音秒数（默认 300）与是否自动粘贴；状态区可启动/停止宿主并打开录音目录；「快捷录音」按钮与热键等价，点一下开始、再点一下结束（宿主未运行时会自动启动），从窗口触发时结果粘贴到切回设置窗口前的那个窗口。配置保存在 `<仓库>/.ai-hear/voice-config.json`（`hotkey` / `mic` / `maxSeconds` / `autoPaste` / `includeTranscript` / `includeProsody` / `includeSaved`），也可用 `config --set key=value` 查看修改，或 `apply --set key=value` 保存并重启宿主（失败自动回滚）。录制热键时设置窗口会暂时停掉宿主，避免旧热键触发录音。

按一次热键开始录音，再按一次结束：用 ffmpeg 录麦克风（默认自动选第一个输入设备），调用 Trae 插件同一套本地分析内核做语气分析（ASR 8790 负责转写与字词时间戳），录音存到 `<仓库>/.ai-hear/voice/voice-*.mp3`（ffmpeg 转 64k MP3，失败保留 WAV；默认保留 50 个 / 30 天，`AI_HEAR_VOICE_DIR` 可改目录）。开始提示音在 ffmpeg 真正开始采集后才响（约 0.8 秒；dshow 打开设备的前 0.4 秒是静音），听到提示音再开口可避免短录音丢开头；短于约 0.25 秒的误触会被忽略。短语音识别遇到字幕套话/提示词泄漏会无提示词重试，仍不可靠或平均置信度低于 0.30 时返回空文本（前端显示「未识别到语音内容」）。旧路径 `trae-plugin/voice/voice-input.mjs` 仍可用，会转发到 `voice-input/voice-input.mjs`。Trae 自带语音输入的默认快捷键在 Windows 上是 `Alt+V`，与默认热键不冲突，也可在 Trae 设置里关闭自带语音转写快捷键。完整使用说明与注意事项见 `voice-input/使用说明.md`。

如果 `.trae/mcp.json` 是只读的，把生成的配置交给用户，让其在 Trae 的 MCP 设置中手动添加：

```json
{
  "mcpServers": {
    "ai-hear": {
      "command": "node",
      "args": ["<仓库绝对路径>/trae-plugin/server/main.mjs"]
    }
  }
}
```

如果用户没有说明，先问：

1. 目标是哪个 bot / 框架？
2. bot 的根目录或插件目录是什么？
3. 分析服务跑在本机还是另一台机器？

### WorkBuddy 插件

WorkBuddy 支持标准 MCP（`~/.workbuddy/mcp.json` 用户级，`<项目>/.workbuddy/mcp.json` 项目级）。用仓库里的安装器写入配置：

```bash
node integrations/workbuddy/setup.mjs            # 用户级
node integrations/workbuddy/setup.mjs --project  # 项目级
node integrations/workbuddy/setup.mjs --print    # 只打印
```

它复用 `integrations/deepseek-harness/server.mjs`（HTTP 分析服务客户端），因此能拿到 Demucs 分轨 + AST 的乐器时间线；写入时会保留其他 MCP server 并备份原文件。安装器会一并安装 MCP 与 `integrations/server` 的依赖；分析服务（8787）没启动时，`analyze_music` 会在本机自动拉起，乐器识别和人声分析仍需要 ASR 服务（8790）。

### Codex / Claude Code / Grok Build

三个命令行智能体都支持 stdio MCP，用同一个安装器写配置：

```bash
node integrations/cli-agents/setup.mjs --target codex    # ~/.codex/config.toml
node integrations/cli-agents/setup.mjs --target claude   # <仓库>/.mcp.json
node integrations/cli-agents/setup.mjs --target grok     # <仓库>/.cursor/mcp.json
node integrations/cli-agents/setup.mjs --target all
```

`--print` 只打印、`--out <path>` 指定文件；已有其他 server 会保留并备份。`.mcp.json` 与 `.cursor/` 已加入 `.gitignore`。工具名同样是 `analyze_music` / `music_analyzer_health` / `music_analyzer_start`。

## 2. 获取代码

```bash
git clone https://github.com/asIrPt/ai-hear.git
cd ai-hear
```

仓库已公开，clone 不需要凭据。不要执行 `git config --global` 写入 token，也不要让 token 出现在命令输出中。

## 3. 启动分析服务

优先使用 Docker：

```bash
docker compose up -d
curl http://127.0.0.1:8787/health
```

没有 Docker 时：

```bash
cd integrations/server
npm install
node server.mjs
```

服务默认监听 `127.0.0.1:8787`。健康检查应返回：

```json
{"ok":true,"version":"0.12.0","ffmpeg":true}
```

### HTTP 接口（不走 MCP 时）

- `POST /analyze`：分析单个文件，`detail` 为 `full` / `compact` / `minimal`；`full` 与 `compact` 都带 `windows` 逐窗时间线。也可以不传 `audioBase64` 改传 `url`（直链或平台页面，页面需 yt-dlp），由服务端抓取后分析，响应多一个 `source` 说明走的是 `direct` 还是 `yt-dlp`，以及有没有拿到视频简介。歌词取用顺序：`lrc` 参数 → **视频人工字幕轨**（`yt-dlp --write-subs`，只取人工字幕，不算平台自动字幕；`lyrics.source = "subtitles"`）→ 在线歌词库（LRCLIB → 网易云 → QQ 音乐，`source = "lrclib"` / `"netease"` / `"qq"`）→ **视频简介里贴的歌词**（文字取自简介，时间轴由 ASR 配，`source = "description"`）→ ASR 全文识别。在线库匹配是硬性的：歌名归一化相等或互为包含、时长差 ≤ 5 秒，歌手只在调用方明确给出时才算硬条件（对不上就换源，猜测出来的歌手只用于优选），否则静默回落（宁可 ASR 也不错配）；QQ 音乐源例外，歌手对不上但歌名+时长匹配时允许兜底（QQ 上独立音乐/搬运歌曲的歌手名常与视频作者不一致）。平台标题会先清洗（取《》内文本、去【】与"官方 MV/高音质/4K Hi-Res"尾巴、按 `歌名_歌手` 拆分、丢弃超长候选），视频投稿人不当歌手。`LYRICS_PROVIDERS` 控制源顺序（默认 `lrclib,netease,qq`），`NETEASE_HOST` / `QQ_MUSIC_HOST` 可指向自建反代，`QQ_MUSIC_TIMEOUT_MS` 调 QQ 超时。噪声门控：频谱平坦度高 + 有声帧占比低 + 调性置信度低（或无音高/无谐波且调性置信度低）时，结果带 `noise.detected=true`（`label: "非音乐/噪声"`，`metrics` 记录平坦度/有声帧/调性置信度/谐波比）；摘要只输出类型、音色与频谱走势，不再硬算调性/速度/旋律/和声/乐器/情感，并短路在线歌词查询与 ASR（`lyricsLookup.skipped="noise"`，避免 Whisper 在噪声上编词）；调用方显式传入的 `lrc` 保留、不被噪声门控清空；已知边界：极窄带/紫噪声或带明显音调峰的合成噪声可能不触发门控。环境声/声音事件：AST 的非乐器标签归为中文事件（电钻/脚步/狗叫/车流/鸟叫/猫叫/雨声/雷声/风声/水声/警报/掌声/咳嗽/键盘/风扇/钟声/敲击/虫鸣/动物），写入 `instruments.events`、`instrumentTimeline[].events`，摘要输出「声音事件」「声音事件时间线」（噪声门控命中时也保留）；只有组内最佳标签进入原始 top2 才采用，避免白噪声被 Waterfall 误标成水声，阈值 `SOUND_EVENT_MIN_SCORE` 默认 0.05。硬字幕（烧在画面里的字）不做 OCR。
- 传 `url` 时先看返回的 `content-type`：`text/html` 一律当页面交给 yt-dlp（哪怕 URL 以 `.mp3` 结尾，登录页/失效页就长这样）。SSRF 校验覆盖字面主机名、DNS 解析结果和每一次跳转（跳转自己跟，不用 fetch 自动跟随），要抓本机/内网必须显式设 `AI_HEAR_ALLOW_PRIVATE_URL=1`。
- `POST /visualize`：一次返回频谱图 / 音高轨迹 / 钢琴卷帘三张图，`types` 可选 `spectrogram` / `pitch` / `pianoRoll`（默认全选），`width` / `height` 默认 1000×500；频谱图走 ffmpeg（JPEG，`legend=1` 带时间秒刻度、对数频率 Hz 刻度与 dB 色标，内部已扣除约 260×128 的边栏，因 legend 边栏宽度会随刻度文字位数浮动，滤镜链末尾再 `scale` 固定到请求尺寸并回读实际输出尺寸；老版本 ffmpeg 不支持 `fscale` 时依次回退「legend=1 无 fscale」「legend=0 无 fscale」，不会因刻度失败），音高轨迹与钢琴卷帘由轻量 `analyzeBuffer`（不跑 ASR/分轨/乐器模型）算出的 analysis 用纯 JS 画 PNG。音高轨迹先做 3 点中值去毛刺与低清晰度八度误判折回、2%–98% 分位显示音域；卷帘去掉碎片音并合并相邻同音。两张图追踪的是**主导基频**而非复调转谱：复调判定需同时满足音符密集或存在持续伴奏和弦（`chords` 中 ≥0.25 秒的和弦 ≥2 个或和弦速率 ≥0.35/s），单人语音不会仅因音高起伏被标成复调；偏复调时图右上角标 `APPROX: POLYPHONIC`，低置信标 `LOW CONFIDENCE`，响应带 `pitchQuality`（`level`/`polyphonic`/`reasons`/`metrics`，含 `chordRate`）；MCP 附图说明也提醒仅供参考。部分失败仍返回其余图并在 `errors` 里给出原因。只取频谱图仍可走 `POST /spectrogram`。
- `POST /stream` / `WS /stream`：实时流式分析，接收原始 PCM 分片（默认 16k 单声道 int16le，可调 `sampleRate`/`frameSize`/`hopSize`/`bands`/`format=f32le`），HTTP 用 chunked 请求体、响应 NDJSON；WebSocket 二进制帧送 PCM、文本帧收 JSON（支持 `{type:"config"/"reset"/"ping"}`）。逐帧输出 `pitch`（voiced/midi/note/frequency/cents/clarity）、`rms/db/peak`、`chroma[12]`、`timbre`、`bands[bands]`，并按约 0.6s/0.8s 更新 `key` 与粗估 `tempo`；每连接独立 `StreamAnalyzer` 状态。MCP stdio 不承载长连接流式。
- `POST /audio/embedding`：`audioBase64` 或 `url` 二选一，返回 `{ok, model, dim:768, embedding, normalized:true, durationSec, windows, windowSec, device}`；由 ASR 服务 `POST http://127.0.0.1:8790/audio/embedding` 用 AST AudioSet 池化表示提取，10 秒窗口分段平均后 L2 归一化（`AUDIO_EMBEDDING=0` 关闭，`AUDIO_EMBEDDING_WINDOW_SEC` / `AUDIO_EMBEDDING_MAX_WINDOWS` / `AUDIO_EMBEDDING_MIN_SEC` 可调），健康检查的 `audioEmbedding` 显示模型与加载状态；这是通用声学语义嵌入，不是声纹。
- `POST /audio/similarity`：请求 `{a:{audioBase64|url,filename?}, b:{...}}`，返回 {ok, similarity, distance, model, dim, a, b}，余弦相似度（1 最接近）。
- `POST /compare`：只比测量量，不跑 ASR / 分轨，不产出情感或标签。
```json
{"a":{"audioBase64":"...","filename":"a.mp3"},"b":{"audioBase64":"...","filename":"b.mp3"}}
```

返回 `{ "ok": true, "version": "0.12.0", "result": { ... } }`，`result` 里有构念、两条表示、状态、段、交接、分歧与版本三轴。`compare_tracks` 这个 MCP 工具就是转发到同一个端点，所以非 MCP 的 bot 适配器直接调 HTTP 即可，行为一致。

- **音色记忆（声纹比对）**：`GET /voice-memory` 列出记忆；`POST /voice-memory/remember`（`name`、`note?`、`audioBase64|url`、`filename?`、`source?`）记住一个人的音色；`POST /voice-memory/compare`（`audioBase64|url`、`name?`、`threshold?`）与记忆比对；`POST /voice-memory/compare-pair`（`a`、`b`）直接比两段；`POST /voice-memory/forget`（`name`）删除。声纹由 ASR 服务 `POST /speaker/embedding` 用 ECAPA（默认 `speechbrain/spkrec-ecapa-voxceleb`，`SPEAKER=0` 关闭；`requirements-whisper.txt` 已包含 `speechbrain` 与 `torchaudio`；Vosk 轻量安装 `requirements.txt` 仍只有 vosk，声纹默认关闭、接口返回 503 和安装提示，除非 venv 已装 speechbrain 或显式 `SPEAKER=1`；`HF_ENDPOINT` 在 `asr_server.py` 顶部、任何 `huggingface_hub` 导入前默认设为 `https://hf-mirror.com`，显式配置优先）提取，看的是说话人音色而不是音高；有伴奏时 `source: "auto"`（默认）先 Demucs 分离人声，人声轨能量占比 <1% 直接报未检测到明显人声，清唱/干声可用 `source: "original"`；`DEMUCS=0` 时 `source:"vocals"` 直接报错，`auto` 退回原音频并在 `query.warning` 里提示。按帧 RMS 去首尾静音，有效人声不足 1 秒（`SPEAKER_MIN_ACTIVE_SEC`）拒绝。主服务算余弦相似度，默认阈值 `SPEAKER_MATCH_THRESHOLD=0.50`（自标样本：同人长片段 0.62–0.91，异人 0.06–0.34；3–8 秒短语音同人只有 0.15–0.42，会偏低）；≥ 阈值输出「像同一个人」，低于阈值但任一方有效人声不足 10 秒（`SPEAKER_RELIABLE_SEC`）或分数在阈值下方 0.1 内（`SPEAKER_UNCERTAIN_MARGIN`）输出「拿不准」（`uncertain:true`），其余才「不太像同一个人」，不确认身份；比较前校验声纹模型名，不一致的旧档案跳过并在 `skippedProfiles` 列出，全部不一致或 `compare-pair` 两段模型不一致直接报错。记忆文件在 `.ai-hear/voice-memory.json`（`VOICE_MEMORY_FILE` 可改），`SPEAKER_URL`（默认 `http://127.0.0.1:8790/speaker/embedding`）、`SPEAKER_TIMEOUT_MS`、`SPEAKER_MAX_SEC` 可调。

- **古文纠错（可选）**：`POST /analyze` 传 `classical: true`（或 `classicalCorrection: true`）时，歌词来自 ASR 的部分会交给 OpenAI 兼容 LLM 做保守校对（只改同音字/形近字/生僻字与专名，不改写不补写）；成功时 `result.lyrics.classicalCorrected = true`、`result.asr.correctedText` 为纠正后全文、`result.asr.classicalCorrection` 记录 `{requested, applied, provider, model, changedLines, totalLines, reason, error}`；未配置 LLM 或请求失败时 `applied: false` 并附原因，分析仍正常返回原始 ASR 文本。配置环境变量：`AI_HEAR_LLM_URL` / `AI_HEAR_LLM_API_KEY` / `AI_HEAR_LLM_MODEL`（也可用 `CLASSICAL_CORRECT_*`；未指定 URL 时按 `DEEPSEEK_API_KEY` → DeepSeek、`OPENAI_API_KEY` → OpenAI 推断）。命令行 `node integrations/server/analyze.mjs <文件> --asr --classical` 同样可用。
- `POST /prosody`：**语音输入用**。可选 `title`（篇名，`classical: true` 时作为 LLM 上下文）与 `classical: true`：把 `asr.segments[].text` 交给 `correctClassicalLines`，成功后替换 `prosody.text`，并按纠错后文本与映射后的词级时间戳重算 `prosody.characters`、`speechRate`、`emphasis` 与外层 `text`，同时在响应顶层返回 `correctedText` 与 `classicalCorrection`（含 `applied`、`changedLines`、`changedChars`、`originalChars`、`changedRatio`、`reason`/`error`）；`asr.text` 保持原始识别。纠错护栏：改动字数占原文超过 45%，或任意一行去标点后长度变化超过 `max(2, 30%)`，设 `applied: false`、`correctedText: null` 并保留原文 `prosody.text` 与原始统计；未配置 LLM 时跳过并说明原因。具体口径：请求体与 `/analyze` 同构（`audioBase64` 或 `url`），返回 `{ ok, text, prosody, asr }`。口径是语音而不是音乐：语速（整段与发声段内分开给）、停顿次数/时长/最长一次、音高（中位、音域 5–95 分位、波动、轮廓、句尾）、音量（平均/动态/趋势）与重音词。**不报调性、和弦、情感标签**——那些构念在朗读上没有意义。帧参数固定为 hop 1024、音高上限 600 Hz、开子八度修正；停顿判据是「比语音电平（RMS 90 分位）低 20 dB、持续 ≥0.25 秒」，首尾空白不算停顿。时长低于约 10 秒时 `loudness.trend` 不可靠。语音输入本身就是人声，这一路向 ASR 发 `speech: true`，ASR 会跳过 Demucs 人声分离与 VAD（`/transcribe` 也接受 `speech: true` 或 `demucs: false`）——短录音经分轨/VAD 削弱后 Whisper 容易把中文听成英文套话；语音输入也不复用英文歌词提示词 `WHISPER_PROMPT`，默认中文用简体中文语音提示（`WHISPER_SPEECH_PROMPT` 可覆盖），否则英文提示会把中文语音转成英文译文。MCP 工具名为 `analyze_prosody`。

如果 `ffmpeg:false`，只能分析 WAV / SILK；需要其他格式时先安装 ffmpeg。

### 开机自启（Windows，可选）

想让 8787 与 8790 在登录后自己起来，不占用管理员权限：

```bash
node scripts/autostart.mjs install     # 往启动目录写一个隐藏窗口的 .vbs
node scripts/autostart.mjs status      # 看启动项与两个服务的健康状态
node scripts/autostart.mjs uninstall   # 关闭自启
```

登录后延迟 25 秒（`--delay` 可调）再跑一次健康检查，**只补没起来的那个**，已在运行的实例不动，所以与 MCP 自动拉起、`setup.mjs --start` 并存不会起重复进程。每次运行的记录追加到 `.ai-hear/autostart.log`，两个服务分别写 `.ai-hear/server.log` 与 `.ai-hear/asr.log`。ASR 默认按 whisper 后端启动（`--vosk` 可换轻量后端），沿用 `ASR_BACKEND` / `WHISPER_MODEL` / `WHISPER_DEVICE` / `DEMUCS` 等环境变量。仓库搬家后要重新 `install` 一次。

## 4. 安装适配器

先 dry-run 确认计划：

```bash
node scripts/install.mjs --bot <id> --bot-dir <目标目录> --dry-run
```

确认无误后执行：

```bash
node scripts/install.mjs --bot <id> --bot-dir <目标目录>
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--bot <id>` | 必填，见上表 |
| `--bot-dir <path>` | 必填，bot 根目录或插件目录 |
| `--endpoint <url>` | 分析服务地址，默认 `http://127.0.0.1:8787/analyze` |
| `--dry-run` | 只打印计划，不写文件、不装依赖 |
| `--no-deps` | 跳过 npm/pip/go/gradle 安装 |
| `--no-server` | 不检查、不启动分析服务 |
| `--force` | 允许覆盖已存在的目标文件/目录 |
| `--help` | 显示帮助 |

安装器行为：

1. 按 manifest 复制适配器到目标目录。
2. 按需安装依赖（npm / pip / go / gradle）。
3. 检查分析服务；本机服务未启动时会尝试安装依赖并后台启动。
4. 写入 `<目标>/.env.ai-hear`，内容为 `MUSIC_ANALYZER_URL=...`（已存在则不覆盖）。
5. 输出 JSON 结果，便于 AI 解析。

示例：

```bash
# NoneBot2
node scripts/install.mjs --bot nonebot2 --bot-dir /opt/mybot

# Koishi
node scripts/install.mjs --bot koishi --bot-dir /opt/koishi

# Discord 独立应用
node scripts/install.mjs --bot discordjs --bot-dir /opt/bots
```

## 5. 配置凭证

安装器不会写入任何平台凭证。按 `manifest.json` 中对应 bot 的 `env` 字段，让用户提供：

- Discord：`DISCORD_TOKEN`
- Telegram：`TELEGRAM_BOT_TOKEN`
- QQ 官方：`QQ_BOT_APPID` / `QQ_BOT_SECRET`
- 飞书：`FEISHU_APP_ID` / `FEISHU_APP_SECRET`
- 微信：`WECHATY_PUPPET`（以及对应 puppet 的配置）

写入目标机器已有的 `.env` 或系统环境变量；不要把凭证发到聊天里，也不要提交。

## 6. 重启并验证

按 manifest 的 `restart` / `run` 字段操作：

- 插件型：重启对应 bot。
- 独立应用：在安装目录执行 `npm start` / `python main.py` / `go run .` 等。
- Mirai：把构建出的 jar 放入 Mirai Console 的 `plugins` 并重启。

验证：

1. 分析服务 `/health` 返回 `ok:true`。
2. bot 启动日志无插件加载错误。
3. 发送一条语音/音频/视频，并输入对应指令（统一为 `/hear`，原来的 `听歌` 保留为别名；各平台写法见 `manifest.json` 的 `commands`），bot 返回调性、情感等摘要。视频链接（含 B站 / YouTube / 抖音等平台页面，需服务端有 yt-dlp）也可以直接分析：bot 收到用户发的链接会把 URL 原样转发给服务端，只有平台附件由 bot 自己下载。

## 7. 安装器输出约定

成功时输出：

```json
{
  "ok": true,
  "version": "0.12.0",
  "bot": "nonebot2",
  "target": "/opt/mybot/plugins/ai_hear.py",
  "endpoint": "http://127.0.0.1:8787/analyze",
  "dependencies": "installed",
  "server": { "healthy": true, "started": false, "ffmpeg": true },
  "warnings": [],
  "nextSteps": []
}
```

失败时输出 `{"ok":false,"error":"..."}` 并以非 0 退出。

## 8. 排查

- **多语言歌词只支持单语言解码**：`WHISPER_LANGUAGE=auto` 时用开头几十秒定一个语言，整首按它解；混用两种语言时另一种能出来一部分但质量参差，开头是外语会把整首带偏（中文说唱被当英文解）。有 LRC / 人工字幕轨 / 简介歌词时不受影响。需要强制语言用 `WHISPER_LANGUAGE=zh`。
- **极短素材**：时长不足 8 秒（4 小节 4/4 拍 @ 120 BPM，约一个乐句）时结果里多 `shortClip` 字段与一句提示。调性靠和弦统计、情绪靠音色与节奏统计，短于一个乐句这些量还在但没有统计意义——只标注、不屏蔽，展示时要说明。
- **说唱 / 念白不做声部判定**：音高稳定段占比低于一半时会输出 `style: "说唱/念白"`、声部“中性/未定”、`timeline: null`。这类素材的音高轨迹由辅音和鼓点串音主导，按音区判声部会错；ASR 对快速说唱识别率也低。
- `ffmpeg:false`：安装 ffmpeg，或设置 `FFMPEG_PATH` 后重启服务。
- SILK 音调不对：尝试 `SILK_SAMPLE_RATE=16000` 或 `24000`。
- 端口被占用：设置 `PORT` 或 `MUSIC_ANALYZER_URL`。
- 插件未加载：确认目标目录确实在 bot 的插件搜索路径中；NoneBot 可能需要调整 `plugin_dirs`。
- 覆盖失败：确认目标路径后加 `--force`，或先备份。
- Mirai / ZeroBot 构建失败：检查 JDK/Gradle/Go 版本，或按 README 手动构建。

## 9. 版本

本文件对应 `0.12.0`。升级后先看根目录 `VERSION` 与 `manifest.json` 的 `version` 字段。

推进规则：新增构念 / 新层走 minor，修 bug 与补端点走 patch；**发布前不允许留已知降级构念**（某条构念在真实入口上永远不可比，等同没实现）。服务重启后 `/health` 的版本要与记录里的 `analyzedBy` 一致；`impl` 只代表关系层，不代表测量侧。

自检：根目录 `npm test` 会启动 Trae 与 DeepSeek Harness 两个 stdio MCP server 校验工具的 `title`/`annotations`，并跑噪声门控、音高轮廓、声音事件、可视化、流式分析与评测指标测试；随后运行 `integrations/asr/test_asr_server.py` 的 Python ASR 单元测试（语种路由、英文拼接、Fun-ASR 聚句与置信度、乐器映射与分轨判定，只依赖 Python3 + numpy，不加载模型）。评测集：`npm run eval` 跑内置合成基准并与基线对比，任何关键指标退步会退出码 1（确认改动合理后用 `npm run eval:update` 更新基线）；`node eval/run.mjs --manifest <json>` 接入外部真实标注数据（key/tempo/noise/polyphony/pitch/lyrics；`instrument` 必须走生产 AST/Demucs 路径，启发式回退会被跳过而不是计入精度；`lyrics` 中文主指标为 CER，WER 仅对空格分词语言计算，需要 ASR 服务）。合成基线只作回归自测，不能当公开真实录音准确率。
