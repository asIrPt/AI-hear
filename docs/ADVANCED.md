# ai-hear 进阶文档

> 完整技术细节、构念表、HTTP API、MCP / Bot 适配器、评测集与版本溯源；覆盖音乐、语音、环境声与噪声等任意声音的分析口径。快速上手、截图与核心卖点见 [README](../README.md)。

## 能力

- **音高**：逐帧基频、音名、八度、音分偏差、音域、主导音
- **调性**：12 音级色谱 + Krumhansl-Schmuckler 轮廓，输出大小调、置信度与候选；色度用 8192 点长窗计算（44.1 kHz 下 4096 点只有 10.8 Hz/bin，低音区的小三度 B 与大三度 A# 差不到一个 bin，会把和弦系统性判成大三、调性系统性判成大调）。调式还会与和弦层互校：主和弦的三音过半落在另一端时以和弦为准改判，并在结果里标 `modeAdjusted`
- **音色**：频谱质心、滚降、平坦度、带宽、频谱通量、过零率、谐波能量比、奇偶谐波比
- **乐器推测**：结合频谱分布、谐波结构、起音瞬态与持续音特征，推测钢琴、吉他、弦乐、贝斯、管乐、合成器、鼓/打击乐等主要乐器及候选；ASR 服务可用时改用 AudioSet AST 模型按 10 秒逐段识别，输出“0:10–0:20 笛子/长笛”这样的乐器时间线，避免整曲平均把中段乐器冲淡。分轨默认用 `htdemucs_6s` 额外拆出吉他/钢琴两轨，减少“吉他听成钢琴”；分轨不可用时会退回整曲分类，此时 `instrumentTimelineSource=ast-whole`，摘要里会写「整曲分类：分轨不可用」
- **人声分析**：`vocal: true` 时用 Demucs 分离人声轨，单独分析声部印象与置信度、音域、平均音高、颤音、气声比例与演唱情感，并按 10 秒窗给出**音区时间线**（低音区 / 中音区 / 高音区 / 双音区交替）。声部印象是整条轨的属性，只判一次，不写成确定的性别鉴定：先看音区 5% 分位（稳定唱到的最低音）落在哪——< 150 Hz（≈D3，男高音常用最低音 C3 上方一个半音）给“听起来偏男声”，> 195 Hz（≈G3，女低音常用最低音 E3 上方约三个半音）给“听起来偏女声”，中间的 150–195 Hz 是两性重叠区，一律输出“中性/未定”；再拿 `/vocal` 人声轨 AST 标签里的 `Male singing` / `Female singing` 做反证，标签指向相反时同样降级为“中性/未定”（只否决、不反向改判）。置信度为启发式（不是校准概率）：`0.5 + 0.5 × min(1, 距判定边界的半音数 / 12)`，未定时为 `null`。AST 看的不只是音高，还有音色与共鸣，但唱歌、耳语、孩子、伪音、烟嗓或多人叠在一起时同样容易翻车，所以只作“听起来偏……”的参考。双音区交替覆盖过半窗口时同样未定（此时下限只反映较低的那个声部）。音区边界用音名锚点 A3 = 220 Hz、A4 = 440 Hz，不随曲目移动。“双音区交替”只说明这里有两个高度在来回切换，不声称两个人在唱——单靠基频分不出对唱与旋律在两个和弦音之间往返。分位点、阈值、音区边界都登记在 `integrations/server/vocal-construct.mjs` 的构念表里，`rev` 随结果输出，改数字必须升 rev。若音高稳定段（±50 音分内保持 ≥0.3 秒）占比不到一半，判为**说唱/念白**：此时音高轨迹由辅音和鼓点串音主导，音区时间线与声部结论都不输出，只报 `style: "说唱/念白"` 和原因。分离出的人声轨若被 AST 判成弦乐/管乐/钢琴等持续音乐器，会输出“未检测到明显人声（人声轨更像弦乐）”并附 `likelyInstrument`；乐器识别不再按分轨能量占比改判清唱，分类器给出的主类、候选、置信度与 `lowConfidence` 标记原样保留；人声分析只有 `vocal_source=original` 才直接用原音频，其余（auto / mix）走 Demucs 分离。结论带 `gender`（`听起来偏男声` / `听起来偏女声` / `中性/未定`）、`genderConfidence` 与 `genderEvidence`（下限音名与 Hz、分位点、阈值、音高结论 `pitchVerdict` / `pitchConfidence`、AST 标签 `astSinging` / `astRelation`、双音区占比、`voicedShare`、判据版本 `profileRev`）。判断“这条轨到底有没有人声”用的是 `voicedShare`：**分母只数发声帧**（过静音阈值的帧才参与音高检测），不是全曲帧数——用全曲帧数等于拿“素材里有多少停顿”去否证人声，3 秒语音、前奏很长的歌都会被误判成没有人声（`rev2` 修的就是这个）。纯音乐会直接判成“未检测到明显人声”
- **音色记忆（声纹比对）**：用 ECAPA 说话人嵌入（默认 `speechbrain/spkrec-ecapa-voxceleb`）记住/比较一个人的音色，看的是说话人声纹而不是音高；有伴奏时默认先 Demucs 分离人声轨再提嵌入，纯清唱/干声可用 `source: "original"` 跳过分离。`POST /voice-memory/remember` 记住，`POST /voice-memory/compare` 与记忆比对，`POST /voice-memory/compare-pair` 直接比两段；结果只给「像同一个人 / 拿不准 / 不太像同一个人」与余弦相似度，不确认身份。默认阈值 `0.50`（`SPEAKER_MATCH_THRESHOLD`），按自标样本调：同人长片段约 0.62–0.91，异人约 0.06–0.34；短录音（几秒）或分数接近阈值时会标「拿不准」
- **频谱走势**：按时间窗计算频谱质心与高频能量曲线，输出趋势、波动、峰值位置和归一化签名；签名按各自均值归一化，适合区分平均值相同但走势不同的变奏
- **旋律走向**：音高轮廓、级进/跳进比例、音程分布、音符密度
- **和声走向**：和弦识别、罗马数字进行（如 `I → V → vi → IV`）、调内/变化音比例
- **节奏与力度**：BPM、起音密度、节奏规整度、渐强/渐弱
- **情感推断**：愉悦度、唤醒度、紧张度、温暖度，以及欢快明亮/温柔抒情/忧郁感伤等倾向；头名与次名差距小于 8 分时视为并列，文本里同时给出两个标签（`ambiguous=true`）
- **噪声门控**：频谱平坦度高、几乎没有稳定音高且调性置信度低（或没有音高/谐波、调性置信度低）时，结果标 `noise.detected = true`（`label: "非音乐/噪声"`，附平坦度、有声帧占比、调性置信度）；摘要不再输出硬算的调性/速度/情感/乐器标签，只保留音色与频谱走势，并且会短路在线歌词查询与 ASR（避免 Whisper 在噪声上编词后被写进歌词摘要）；调用方显式传入的 `lrc` 会保留，不因噪声门控被清空。已知边界：极窄带/紫噪声或带明显音调峰的合成噪声可能不触发门控，结果仍只作参考
- **环境声/声音事件**：把 AudioSet 里的非乐器标签归为中文事件（电钻、脚步、狗叫、车流、鸟叫、猫叫、雨声、雷声、风声、水声、警报、掌声、咳嗽、键盘、风扇/空调、钟声、敲击、虫鸣、动物），在摘要输出「声音事件」「声音事件时间线」，结构化字段为 `instruments.events` 与 `instrumentTimeline[].events`；只有组内最佳标签进入原始 top2 才采用，避免白噪声被 `Waterfall` 误标成水声；阈值可用 `SOUND_EVENT_MIN_SCORE` 调整（默认 0.05）
- **极短素材**：时长不足 8 秒（4 小节 4/4 拍 @ 120 BPM，约一个乐句）时，结果里多一个 `shortClip` 字段与一句说明——调性靠和弦统计、情绪靠音色与节奏统计，短于一个乐句这些量都还在但没有统计意义，只标注、不屏蔽
- **歌词对齐**：解析 LRC，逐句对齐旋律、和弦、响度
- **语气分析**：`POST /prosody`（MCP 工具 `analyze_prosody`）把测量换成语音口径——语速（整段与发声段内分开给）、停顿次数与时长、音高起伏（中位音高 / 音域 / 波动 / 轮廓 / 句尾）、音量变化与重音词。给语音输入用：ASR 只告诉你「说了什么」，它额外告诉你「怎么说的」。这一路不报调性、和弦与情感标签——那些是音乐构念，套在朗读上没有意义
- **古文纠错（可选）**：`classical: true` 时，把 ASR 识别出的文言文/古诗文交给 OpenAI 兼容 LLM 做保守校对（只改同音字、形近字、生僻字与篇名/人名，不改写不补写）；`/analyze` 与 `/prosody` 都支持。LLM 未配置或失败时自动跳过，不影响正常分析；改动过大（超过 45% 字或单行长度变化超过 30%）会判定改偏并退回原文。`/analyze` 结果里用 `lyrics.classicalCorrected`、`asr.correctedText` 与 `asr.classicalCorrection` 标出是否应用及改了几行；`/prosody` 返回 `correctedText` 与 `classicalCorrection`，并按纠错后文本重算 `prosody.text`、字数、语速、重音词与外层 `text`
- **本机语音输入**：`voice-input/` 是独立的 Windows 热键语音输入工具（不绑定 Trae）——全局热键录音，结束后做 ASR 转写 + 语气分析 + 保存录音，按设置窗口勾选的内容（`[语音转写]` / `[语气分析]` / `[录音已保存：路径]`）插入当前窗口；支持自定义热键、麦克风、最长录音与是否自动粘贴
- **格式支持**：WAV、SILK（QQ/微信语音）内置解码；MP3/OGG/FLAC/M4A/AMR 等音频和 MP4/MOV/MKV/WEBM 等视频容器通过 ffmpeg 解码（视频自动抽音轨）
- **链接直听**：给一个 URL 就能听——直链自己下载，B站/YouTube/抖音等页面交给 yt-dlp 解析出音频再分析（`/analyze` 传 `url`，MCP 工具传 `url`；各 bot 适配器收到用户链接也会原样转发给服务端，只有平台附件由 bot 自己下载）
- **MCP 工具注解与测试**：Trae（`trae-plugin/server/main.mjs`）与 DeepSeek Harness / WorkBuddy / 命令行智能体（`integrations/deepseek-harness/server.mjs`）的全部工具都带 `title` 与 `annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）；分析、查询、比较类工具会按需在本机拉起分析服务、写日志/临时文件并访问 HTTP 服务，因此标 `readOnlyHint: false`、`openWorldHint: true`，只有纯检查类工具标为只读。根目录 `npm test` 会启动两个 stdio MCP server 校验 `tools/list` 里的注解，并跑噪声门控、音高轮廓、声音事件、可视化与流式分析测试，随后运行 `integrations/asr/test_asr_server.py` 的 Python ASR 单元测试（语种路由、英文拼接、Fun-ASR 聚句与置信度、乐器映射与分轨判定，只依赖 Python3 + numpy，不加载模型）
- **可视化图像（频谱图 / 音高轨迹 / 钢琴卷帘）**：`POST /visualize` 一次生成三张 1000×500 图——频谱图（ffmpeg `showspectrumpic`，JPEG，带时间秒刻度、对数频率 Hz 刻度与 dB 色标；老版本 ffmpeg 不认识 `fscale` 时会自动退回 `legend=1` 旧参数，再不行退回不带图例，保证不会因刻度把频谱图弄挂）、音高轨迹（逐帧音高线 + 音名/秒刻度，PNG）、钢琴卷帘（按半音行画旋律音符块，左侧钢琴键盘，PNG）。音高轨迹先做 3 点中值去毛刺、低清晰度八度误判折回邻近音区，并用 2%–98% 分位裁剪显示音域；卷帘会去掉碎片音、合并相邻同音。两者追踪的是**主导基频**，不是复调转谱：音高可靠度结合清晰度、跳动、音符密度与持续伴奏和弦判断（单人语音/清唱即使音高起伏也不会被标成复调），偏复调时图右上角标 `APPROX: POLYPHONIC`、低置信标 `LOW CONFIDENCE`，`/visualize` 返回 `pitchQuality`（`level`/`polyphonic`/`reasons`/`metrics`），MCP 附图说明也会提醒“仅供参考、不是逐音转谱”；`types` 可只选其中几张，`/spectrogram` 仍保留只取频谱图。MCP 的 `analyze_music` 传 `image: true` 会附带这三张图，`image_types` 可只取其中几张；音高轨迹与钢琴卷帘用纯 JS 画 PNG，不依赖 canvas 或额外 npm 包
- **通用音频嵌入「耳朵」**：`POST /audio/embedding` 把整段音频转成 768 维 L2 归一化向量（ASR 服务 AST AudioSet 池化表示，复用已加载的 AST 模型，不额外下载模型），可直接接入模型/检索器/聚类；长音频按 10 秒窗口分段提取后平均，超过 30 个窗口（`AUDIO_EMBEDDING_MAX_WINDOWS`）时均匀采样覆盖全曲。`POST /audio/similarity` 直接返回两段音频嵌入的余弦相似度；MCP 工具为 `embed_audio` 与 `audio_similarity`（DeepSeek Harness 与 Trae 插件均提供）。`AUDIO_EMBEDDING=0` 可关闭；需要 ASR 的 Whisper/transformers 环境（Vosk 轻量安装没有 torch/transformers）
- **实时流式分析**：`POST /stream`（chunked HTTP，响应 `application/x-ndjson`）或 `WS /stream`（WebSocket，二进制帧送 PCM、文本帧收 JSON）接收原始 PCM 分片（默认 16kHz 单声道 int16le，可调 `sampleRate` / `frameSize` / `hopSize` / `bands`，`format=f32le` 支持 Float32），逐帧输出音高（MIDI/音名/频率/音分/清晰度）、响度（rms/dB）、色度、音色与对数频段 `bands`，并按时间更新实时调性 `key` 与粗略 `tempo`（BPM）。每个连接独立状态、互不影响；核心 `StreamAnalyzer` 在 `music-analyzer.js` 里，浏览器/Node 均可复用。MCP stdio 是请求-响应，不用于长连接流式；实时场景请直接连 8787 的 HTTP/WS
- **评测集与指标**：`npm run eval`（`eval/run.mjs`）跑确定性合成回归基准并与 `eval/results/synthetic-baseline.json` 对比，任一关键指标退步会以退出码 1 报错；`npm run eval:update` 可更新基线。`--manifest <json>` 接入外部真实标注数据集（key/tempo/noise/polyphony/pitch + 生产 AST/Demucs 乐器 + 歌词 CER/WER，歌词需 ASR 服务；中文看 CER，WER 仅适用空格分词语言）。合成基线只做防回归，真实录音公开准确率需用带标注数据跑清单后得出

## 仓库结构

```text
ai-hear/
├─ music-analyzer.js        # 纯 JS 分析内核（浏览器 / Node 均可）
├─ index.html               # 浏览器测试台
├─ package.json             # 分析内核包定义
├─ AGENTS.md                # 给 AI 编码代理的安装说明
├─ manifest.json            # 机器可读的 bot 安装清单
├─ scripts/install.mjs      # 一键安装器
├─ scripts/autostart.mjs    # Windows 登录自启 8787 / 8790（可选，不改仓库外文件）
├─ eval/                    # 评测集：指标核心、合成回归基准、外部标注清单运行器
├─ trae-plugin/             # Trae IDE 自包含 MCP 插件
├─ voice-input/             # 独立的本机热键语音输入（设置窗口 + 宿主，不绑定 Trae）
├─ Dockerfile               # 分析服务镜像
├─ docker-compose.yml       # 一键启动分析服务
├─ VERSION                  # 仓库版本（0.11.1）
└─ integrations/
   ├─ server/               # 通用 HTTP 分析服务 + CLI
   ├─ asr/                  # 本地 Vosk ASR 服务（歌词识别）
   ├─ deepseek-harness/     # DeepSeek Harness MCP 插件与语音 Provider
   ├─ workbuddy/            # WorkBuddy MCP 安装器
   ├─ cli-agents/           # Codex / Claude Code / Grok Build MCP 安装器
   ├─ koishi/               # Koishi 插件
   ├─ yunzai/               # Yunzai / Miao-Yunzai 插件
   ├─ nonebot2/             # NoneBot2 插件
   ├─ qq-official/          # QQ 官方机器人（botpy）
   ├─ mirai/                # Mirai Kotlin 插件工程
   ├─ zerobot/              # ZeroBot Go 工程
   ├─ discordjs/            # Discord.js
   ├─ telegram/             # Telegram（grammY）
   ├─ feishu/               # 飞书 / Lark
   └─ wechat/               # 微信（Wechaty）
```

## 环境要求

| 组件 | 要求 |
|---|---|
| 分析内核 / 浏览器测试台 | Node.js 18+（推荐 20/24）、现代浏览器 |
| 通用服务 | Node.js 18+ |
| Python 适配器 | Python 3.10+ |
| Mirai 适配器 | JDK 17、Gradle 7.6.x |
| ZeroBot 适配器 | Go 1.21+ |
| 非 WAV/SILK 音频 | ffmpeg |
| 用链接分析平台页面 | yt-dlp（可选，直链不需要） |

## 一键安装（AI / 脚本）

如果目标是一个已有的 bot，推荐用安装器完成：

```powershell
# 先预览
node scripts/install.mjs --bot nonebot2 --bot-dir C:\mybot\plugins --dry-run

# 确认后执行
node scripts/install.mjs --bot nonebot2 --bot-dir C:\mybot\plugins
```

支持的 `--bot`：

| id | 框架 |
|---|---|
| `koishi` | Koishi |
| `yunzai` | Yunzai / Miao-Yunzai |
| `nonebot2` | NoneBot2 |
| `qq-official` | QQ 官方机器人（botpy） |
| `mirai` | Mirai |
| `zerobot` | ZeroBot |
| `discordjs` | Discord.js |
| `telegram` | Telegram（grammY） |
| `feishu` | 飞书 / Lark |
| `wechat` | 微信（Wechaty） |

安装器会：

1. 按 `manifest.json` 复制适配器到目标目录
2. 安装 npm / pip / go / gradle 依赖
3. 检查分析服务；本机未启动时自动安装服务依赖并后台启动
4. 写入 `.env.ai-hear`（`MUSIC_ANALYZER_URL`）
5. 输出 JSON，方便 AI 或脚本解析

对 AI 可以只说：

> 把 `asIrPt/ai-hear` 安装到我的 NoneBot，插件目录是 `C:\mybot\plugins`。

AI 读取 [AGENTS.md](../AGENTS.md) 和 [manifest.json](../manifest.json) 后即可按步骤执行。仓库已公开，可直接按 AGENTS.md 与 manifest.json 操作；平台 token 由调用方自行提供，不会被写入仓库。

### Docker 启动分析服务

```powershell
docker compose up -d
curl.exe http://127.0.0.1:8787/health
```

镜像内置 ffmpeg 和 `silk-wasm`，MP3 / OGG / WAV / SILK 都可以直接分析。镜像里没有 yt-dlp，所以直链可用、平台页面链接不可用；需要的话在镜像里装一份（例如把 `yt-dlp_linux` 放到 `/usr/local/bin`，服务会从 PATH 找到它）。

### 本地 ASR + 歌词对齐 + 乐器时间线

```powershell
# 轻量：Vosk（约 42MB 模型）
node integrations/asr/setup.mjs --start

# 更好效果：先判语种再切模型（推荐：中文/日文 → Fun-ASR-Nano，英文/其他 → Whisper large-v3）
node integrations/asr/setup.mjs --backend auto --start --restart

# 也可只装单一后端
node integrations/asr/setup.mjs --backend funasr --start --restart
node integrations/asr/setup.mjs --backend whisper --start --restart
```

安装器会创建 Python venv、安装依赖并下载模型，然后在 `http://127.0.0.1:8790` 启动 ASR 服务。重后端（`auto` / `funasr` / `whisper`）首次会安装 CUDA 版 PyTorch（约 2.7GB）；`auto` 同时准备 Fun-ASR-Nano（约 1.6GB）、Whisper `large-v3`（约 3.1GB）和 `faster-whisper-tiny` 语种模型（约 75MB）；`funasr` 下载 `Fun-ASR-Nano-2512-hf`（约 1.6GB，需要 `transformers>=5.17`（`setup.mjs` 仅在 `funasr`/`auto` 时额外安装 `requirements-funasr.txt`；`requirements-whisper.txt` 保持 `transformers>=4.40`，纯 Whisper 链路无需升级到 5.x），模型长音频按静音切块并用 token 概率估计句置信度）；`whisper` 下载 `large-v3`（约 3.1GB；也可设 `--whisper-model large-v3-turbo` 换约 1.6GB 的轻量模型，速度更快但中文歌声效果略差）；Demucs 权重（`htdemucs` 约 80MB、`htdemucs_6s` 约 52MB）也会在这一步预下载到 `~/.cache/torch/hub/checkpoints`，不再等到第一次分离时才拉。Whisper 依赖清单还包含 `speechbrain` 与 `torchaudio`，用于音色记忆的 ECAPA 声纹模型；首次提取声纹时会下载 `speechbrain/spkrec-ecapa-voxceleb`（约 80MB）到 `~/.cache/ai-hear/speaker/ecapa-voxceleb`。`HF_ENDPOINT` 在 `asr_server.py` 顶部、任何 `huggingface_hub` 导入之前默认设为 `https://hf-mirror.com`（用户显式配置会保留），避免首次加载声纹时直连 `huggingface.co` 卡住；需要官方源可显式设 `HF_ENDPOINT=https://huggingface.co`。显存不足或 CUDA 不可用时自动回退 CPU。乐器时间线会额外下载 AudioSet AST 模型（约 350MB）。只用 Vosk 后端时 `requirements.txt` 仍保持轻量（只有 vosk），声纹默认关闭、`/speaker/embedding` 返回 503 和明确提示，不会 500；需要音色记忆时在 venv 里装 `speechbrain torch torchaudio`（装了会自动启用，或显式 `SPEAKER=1`），或改用 Whisper 后端；`SPEAKER=0` 可关闭声纹功能。

- `GET /health`：检查后端、模型、设备、乐器模型、声纹模型加载状态
- `POST /transcribe`：音频 Base64 → 带时间戳的识别段落；可选 `language`（`zh` / `en`…）、`speech: true` 或 `demucs: false`（跳过 Demucs 人声分离与 VAD，语音输入用）。`ASR_BACKEND=funasr` 时走 Fun-ASR-Nano（`backend: "funasr"`），`ASR_BACKEND=whisper` 时走 faster-whisper（`backend: "faster-whisper"`）
- `POST /instruments`：音频 Base64 → 按 10 秒窗口返回乐器时间线与整曲汇总
- `POST /vocal`：音频 Base64 → Demucs 分离人声轨，返回 16k 单声道 WAV 的 Base64；同时按 10 秒窗给这条“人声轨”本身做一次乐器分类（`stemInstruments`），供分析侧判断它到底像不像人声
- `POST /speaker/embedding`：音频 Base64 → 说话人声纹嵌入（ECAPA，192 维）；可选 `source: "auto" | "original" | "vocals"`，`auto` 默认先 Demucs 分离人声，清唱/干声可用 `original` 跳过分离

常用环境变量：

| 变量 | 说明 |
|---|---|
| `ASR_BACKEND` | `vosk`（默认轻量）、`auto`（推荐：先判语种，中文/日文→Fun-ASR-Nano，英文/其他→Whisper）、`funasr`（只走 Fun-ASR-Nano）或 `whisper`（只走 faster-whisper） |
| `ASR_LANGID_MODEL` / `ASR_LANGID_MODEL_PATH` / `ASR_LANGID_MIN_PROBABILITY` | `auto` 后端的语种判别模型（默认 `tiny`，CPU int8，约 75MB）、本地路径、最低置信度（默认 0.5，低于或失败回退 Whisper） |
| `FUNASR_MODEL` / `FUNASR_MODEL_PATH` | `funasr` 后端模型名（默认 `FunAudioLLM/Fun-ASR-Nano-2512-hf`）与本地目录（默认 `~/.cache/ai-hear/asr/fun-asr-nano-2512`） |
| `FUNASR_DEVICE` / `FUNASR_CHUNK_SEC` / `FUNASR_MAX_NEW_TOKENS` | `funasr` 设备（auto）、长音频按静音切块上限秒数（默认 25）、单块生成 token 上限（默认 512） |
| `WHISPER_MODEL` | 默认 `large-v3`；可设 `large-v3-turbo`（更快、约 1.6GB，中文歌声效果略差） |
| `WHISPER_DEVICE` | `auto` / `cuda` / `cpu` |
| `WHISPER_LANGUAGE` | 默认 `auto`（自动检测），也可指定 `zh` / `en` / `ja` 等 |
| `WHISPER_PROMPT` | 歌词转写提示词（非中文歌及显式自定义时使用）；默认「Transcribe the lyrics of this song.」 |
| `WHISPER_PROMPT_ZH` | 自动检测或指定为中文歌时使用的提示词；默认「请用简体中文转写这首歌的歌词。」。英文歌词提示在中文快歌/伴奏强时容易漂成英文或俄文乱码 |
| `WHISPER_SPEECH_PROMPT` | 语音输入（`speech: true`）的提示词；默认中文用「以下是普通话的句子，请用简体中文转写。」，设为空字符串则不用提示。英文歌词提示会把中文语音带成英文译文，所以语音输入不复用 `WHISPER_PROMPT` |
| `WHISPER_CONDITION` | `1` 开启上下文条件，**默认关闭**（`0`）：唱歌时一次字幕套话/幻觉会被上下文带到整首，关闭后更稳；短语音等需要上下文时可设为 `1` |
| `AI_HEAR_LLM_URL` / `AI_HEAR_LLM_API_KEY` / `AI_HEAR_LLM_MODEL` | 可选古文纠错（`classical: true`）用的 OpenAI 兼容 LLM；不配 `AI_HEAR_LLM_URL` 时，有 `DEEPSEEK_API_KEY` 默认用 DeepSeek，有 `OPENAI_API_KEY` 默认用 OpenAI；未配置时纠错自动跳过。也可用 `CLASSICAL_CORRECT_URL` / `CLASSICAL_CORRECT_API_KEY` / `CLASSICAL_CORRECT_MODEL` |
| `DEMUCS` | `0` 关闭人声分离，默认开启 |
| `INSTRUMENTS` | `0` 关闭乐器时间线，默认开启 |
| `INSTRUMENT_STEMS` | `0` 关闭分轨，退回整曲分类；默认开启（先 Demucs 分轨再逐轨分类） |
| `INSTRUMENT_STEM_MODEL` | 乐器分轨模型，默认 `htdemucs_6s`（额外拆吉他/钢琴）；可改 `htdemucs` |
| `INSTRUMENT_STEM_MIN_SHARE` | guitar/piano 专用轨采信门槛（占全部轨 RMS 比例，默认 `0.2`）；低于门槛视为分轨泄漏，回退原混音 AST（鼓轨占比 ≥0.3 且不低于 other 时以鼓兜底） |
| `INSTRUMENT_MODEL` | 默认 `MIT/ast-finetuned-audioset-10-10-0.4593`；`Keyboard (musical)` 归合成器、`Wind instrument, woodwind instrument` 归管乐 |
| `INSTRUMENT_WINDOW_SEC` | 乐器分段时长，默认 `10` 秒 |
| `INSTRUMENT_MIN_STRENGTH` | 低于该乐器概率强度的段标为“不确定”，默认 `0.03` |
| `INSTRUMENT_BASS_MIN_CONFIDENCE` | 贝斯兜底要求 bass 轨 AST 判成贝斯的最低置信度，默认 `0.5` |
| `INSTRUMENT_BASS_LOW_RATIO` | 弹拨乐改判贝斯要求的 250 Hz 以下能量占比下限，默认 `0.8` |
| `INSTRUMENT_BASS_MAX_CENTROID` | 弹拨乐改判贝斯要求的谱质心上限（Hz），默认 `230` |
| `VOCAL_URL` | 人声分离地址，默认 `http://127.0.0.1:8790/vocal` |
| `VOCAL_WINDOW_SEC` | 人声时间线分段时长，默认 `10` 秒 |
| `HF_ENDPOINT` | 默认 `https://hf-mirror.com` |
| `LYRICS_LOOKUP` | `0` 关闭在线歌词库，默认开启 |
| `LYRICS_LOOKUP_TIMEOUT_MS` | 歌词库请求超时，默认 `6000` |
| `ASR_LOW_CONFIDENCE` | 低置信度阈值，默认 `0.85`（0–1） |

没有 LRC 时，分析服务会先按「歌手 - 歌名」查找在线歌词库（LRCLIB，中文曲再查网易云、QQ 音乐）；命中就直接使用带时间轴的准确歌词，找不到或超时才回退到本地 ASR。只需要歌名和歌手，不会上传音频。文件名本身也是来源，例如 `周杰伦 - 晴天.mp3`。

分析服务默认读取 `ASR_URL=http://127.0.0.1:8790/transcribe`。所有 bot 和 MCP 插件默认发送 `asr: true`：没有 LRC 时先查歌词库，再自动识别歌词，并按句对齐旋律、和弦和响度。

乐器时间线默认读取 `INSTRUMENTS_URL=http://127.0.0.1:8790/instruments`。服务可用时，每个 10 秒窗口单独分类并合并连续相同段，结果写入 `instrumentTimeline`；服务不可用或超时时自动回退到 JS 启发式，不影响音乐分析。

服务默认先用 Demucs 把歌拆成鼓、贝斯、其他、人声四轨，再对“其他”轨判断主奏乐器、按能量占比补鼓；贝斯不能只看能量占比——`htdemucs_6s` 会把低音钢琴/大提琴也塞进 bass 轨，所以还要 bass 轨 AST 分类也判成贝斯且置信度过半才认，否则回退到整曲混音窗分类。反过来，贝斯高把位泛音/和弦常被 AST 听成弹拨乐：若整窗 250 Hz 以下能量占比 ≥ `INSTRUMENT_BASS_LOW_RATIO`（默认 0.8）、谱质心 ≤ `INSTRUMENT_BASS_MAX_CENTROID`（默认 230 Hz）且 AST 候选里有贝斯，就把弹拨乐改判为贝斯（Jaco Pastorius 这类无伴奏贝斯独奏）。JS 启发式兜底也按低质心、极低 250 Hz 占比、清晰发声帧与谐波证据判断贝斯，并在低音区特征明显时压低钢琴/吉他分——低音钢琴不再判成高置信度贝斯，贝斯独奏也不会被钢琴抢走，人声清唱则被质心门槛挡住。分轨失败会自动回退到整曲分类；`INSTRUMENT_STEMS=0` 或 `DEMUCS=0` 可关闭。AudioSet 词表没有琵琶、古筝、二胡、笛子等中文标签，这些乐器最多只能落到“弹拨乐/管乐/弦乐”这一级。

ASR 结果低于阈值的句子会在末尾标 `（?）`，摘要里会显示“疑似听错：N 句”；结构化结果中每行还带有 `confidence` 和 `lowConfidence` 字段，方便人工校对或前端高亮。

> Vosk 轻量但对唱歌误差较大；Whisper + Demucs 明显更好，但仍建议人工校对。已有 LRC 时应直接传入 LRC，比任何 ASR 都准。

### DeepSeek Harness（dsh）插件

目标运行时：**DeepSeek Harness 应用 0.2.2-rc.5**（以 `DeepSeek Harness.exe` 的 FileVersion 为准，不看 `dsh --version` 或 web profile 的版本）。该版本内置 `@deepseek-ai/dsh-mcp-manager`，MCP 服务器通过 Settings → MCP 管理 的 `config.servers` 配置，**不要修改 `cordis.patch.yml`**。

```powershell
cd integrations/deepseek-harness
npm install
node setup.mjs
```

`setup.mjs` 会打印 `ai-hear` 的 MCP 管理器配置（`transport / command / args / env / enabled`），也可以通过 `--out mcp-ai-hear.json` 导出 JSON。

在 dsh 中打开 **Settings → MCP 管理**，添加服务器：

| 字段 | 值 |
|---|---|
| 名称 | `ai-hear` |
| transport | `stdio` |
| command | `node` |
| args | `<仓库绝对路径>/integrations/deepseek-harness/server.mjs` |
| env | `MUSIC_ANALYZER_URL`、`ASR_URL` |

工具名形如：

- `mcp__ai-hear__analyze_music`
- `mcp__ai-hear__analyze_prosody`
- `mcp__ai-hear__music_analyzer_health`
- `mcp__ai-hear__music_analyzer_start`
- `mcp__ai-hear__query_analysis`
- `mcp__ai-hear__compare_tracks`
- `mcp__ai-hear__embed_audio`
- `mcp__ai-hear__audio_similarity`

工具返回的是测量数据，只用来帮 Agent 听懂音乐。MCP `initialize` 的 `instructions` 要求 Agent：**只发感觉、不发数据**——用自然语言讲听到的画面、情绪、气质、律动和结构，像分享一次听歌体验；不要主动输出 JSON、字段名、逐窗数组或调性/BPM/百分比/dB/秒数/置信度等测量数字（这些只留在心里支撑感受）；只有用户明确追问技术细节时才给必要的少量结论，仍不要贴结构化数据；需要细节用 `query_analysis` 按秒取。同时提醒 Agent：**这不是工作，就是一个享受的过程**。

### 关系层（compare）

`compare_tracks` 比较两首曲子的测量量，只回答“谁在哪个时段占优、何时交接”，不产出情感标签，也不吃 `analyze` 的情感/乐器/歌词字段。实现见 `integrations/server/compare-core.mjs`。

- **输入是测量产物**：`buildArtifact` 只挑物理量与比值（`spectral.centroid_hz` Hz、`spectral.high_ratio` 0–1、`loudness.rms_db` dBFS），不含主观评分。`contentHash` 只覆盖 `series / stepSec / durationSec`，其中 `durationSec` 先量化到 step（`ceil(d/step)*step`）——full 与 compact 的摘要精度不同（121.081… / 121.1），同一份音频必须给出同一个 id。文件名、`impl`、`analyzedBy`、构念根、容差、`sampleRate`、`scalars`、`sources`、`warnings` 都是 provenance：改名或升版本不改 id，id 才能当引用用；测量一变 id 就变。曲线点两种形状都吃：compact 的 `points` 是 `[t, centroid, high]` 数组，full 的是 `{t, end, centroid, high, rmsDb}` 对象；响度序列直接用 `windows[].db`（`analyzeBuffer` 算一次，summary 与 compare 共用），缺 `windows` 时写进 `warnings` 而不是另算一套。
- **两条表示**：绝对值回答“谁更亮/更响”，轨内百分位回答“形状是否不同”；两条表示各自出段，再按时间段互检。
- **状态机与滞回**：阈值由差值序列的一阶差分推稳健 σ（IQR 估计，去掉趋势），进入阈值 2σ、退出阈值 1σ；`crossings` 只由相邻主导段的 leader 变化产生，因此 `from/to` 必然交替，不会出现连续两次同向“交接”。
- **两档分辨率**：窗级 σ 只回答“单个窗是不是噪声”，段级判定用段自己的 `mde = 2σ/√n`——段均值压了 √n 的噪声，拿单窗噪声底判段级效应会让混音一复杂就只剩响度敢说话。每段带 `windows / mean / mde / confidence`，`|mean| ≥ 2·mde` 才是 `high`。
- **最短持续 2 个窗**：单窗越过 2σ 正是阈值自身的假阳性率（约 2.5%/窗），不能成立为段；同时作为交叉时间不确定度的上限。
- **三档状态**：`difference`（有 high 段）/ `undetermined`（有段但不是 high，或 effect 落在 0.5–1 倍窗级 MDE 之间）/ `no-difference`（effect < 0.5×窗级 MDE，真的未检出）/ `not-applicable`。`no-difference` 才什么都不输出；`undetermined` 照样输出低置信段，只保留 `lean` 兜底。所以“测不出”不会被写成“无差异”。
- **不可判出口**：交叉时刻不确定度 = 窗级带宽/斜率，上限为最短持续（10 s）；超过上限的交叉标 `decidable=false`，`uncertainSec` 保留真实值（会大于上限），不再假装修剪到边界内。交接点取“下一段开始前最后一次变号”，变号可能落在前一段内部，只搜两段空隙会漏。
- **归因**：按区间统计电平/动态范围，阈值优先用该区间的 MDE，缺序列时才回落到容差表的 1 dB / 1.5 dB；词表封闭为「电平或 EQ 偏移 / 动态处理 / 编码或采样差异 / 未归因」，默认未归因。
- **版本三轴**：每个构念单独哈希再取 Merkle 根（`construct`），哈希只覆盖语义字段（`id/unit/series/formula`），`knownFailure` 等文档字段不参与；`impl` 只记关系层（compare-core）实现版本，`analyzedBy` 记实际产出测量的分析服务版本（取运行时 `/health`，不是在磁盘上的文件版本），两者分开才不会把旧进程算出的数据盖上新戳；容差 rev + 哈希另记。输出带两个 id：`findingId` 只由结论（`coverage / sameInput / metrics / handovers / disagreements`）算出，用于“同一结论出现过几次”；`comparisonId` 是结论 + 两侧 `contentHash` + `stepSec`，才是一次可引用的比较。版本与文件名不进任何一个 id。
- **验收口径**：`acceptance` 写明规则；`handovers` 逐构念给 `count / censoredTail / lowConfidence / undecidable / times`，四个数互斥、加起来等于 `times.length`——`count` 是可判且两侧段都 high 的换手，`censoredTail` 是低置信只来自“被观测窗口截断的那一侧”（不是证据弱），`lowConfidence` 是低置信来自真正的弱段（如内部 2 窗鼓包），`undecidable` 是斜率不够；百分位只作参考（`authoritative: false`），自比较必须 0 换手。换手数按构念与表示分别计，**不跨物理量相加**：质心的 1 次和响度的 2 次不是同一个量。`percentile.unit` 单独标成 `percentage points`（差值是 ×100 的百分点，不是构念的 Hz / ratio / dBFS）；`parents[].file` 记文件名，`contentHash` 里刻意不含它。
- **边界截断**：段贴住 coverage 两端时标 `censored: start / end / both`——那是“观测到时仍在继续”，不是“段就这么长”。标注不改变显著性，也不会因为短而降级：截断不会让已有的 n 个窗变得更有信息量。
- **段级分歧**：两条表示在同一时间段重叠、leader 相反、且两段都是 high，才算分歧；逐点比对会把单窗越界当分歧，是噪声来源。
- **计划中的构念**：`PLANNED_CONSTRUCTS` 只登记定义与失效场景、不进构念根。`timbre.attack_rise_ms` 在全混音上测的是鼓的瞬态而不是演奏法（失效方向固定：有打击乐就显得更“硬”），须走 HPSS 谐波分量或按轨测；`space.reverb_decay_slope` 先被有损编码砍掉混响尾巴，128 kbps 以下基本测的是编码器，需限定无损或把码率写成协变量。
- **自检**：`node scripts/compare-selftest.mjs` 用合成曲线验证自比较 0 事件（逐构念/逐表示）、交叉与分段一致、近行平交叉标不可判、段级 MDE、亚阈值偏移判 `undetermined` 而不是“无差异”、单窗尖峰不成段、段级分歧、边界截断只标注、`impl`/`analyzedBy` 分离、full/compact 入口一致、区间 MDE 归因、版本哈希、产物不含情感字段。
- **真实曲目夹具**：`node scripts/compare-fixture.mjs --a <A> --b <B>` 走 `analyze-core` + `compare-core`，不经过 8787。默认断言质心绝对表示上存在一个 `decidable` 交接、时间落在 104 ± 10、方向 `b→a`、incoming 段 `censored: end`、且 `mean/mde ≥ 1.5`。断言的是结构量（时间、方向、截断、效应比），不是 `high/low` 标签或换手总数——分类留给消费方按用途选（严格用 high，看趋势用 decidable）。
- **HTTP 端点**：`POST /compare`，body 为 `{ "a": { "audioBase64": "...", "filename": "a.mp3" }, "b": { ... } }`，返回 `{ ok, version, result }`。服务侧自己跑测量（不跑 ASR / 分轨）再比，所以非 MCP 的 bot 适配器可以直接调；MCP 的 `compare_tracks` 也是转发到这个端点，两边只有一套实现。`/analyze` 的 `full` 与 `compact` 现在都带 `windows` 逐窗时间线，响度构念不会再因为入口不同而降级。

`analyze_music` 支持 `file_path`，也可以改传 `url`（直链或 B站/YouTube/抖音页面，服务端自己抓音频，页面需要 yt-dlp）；另有可选 `lrc_path`、`asr`（默认 true）、`asr_url`、`title`、`artist`、`detail`、`vocal`（默认 false）、`vocal_source`（`auto` / `mix` / `original`）、`image`（默认 false）、`image_types`（`spectrogram` / `pitch` / `pianoRoll`，默认全部三张）。`detail` 默认 `minimal`：只回文件时长、调性、BPM、音色标签、主乐器、人声概要、情感四维与标签（约 1 KB，几百 token）；`compact` 才带逐窗时间线、乐器时间线与频谱曲线，`full` 返回完整字段。传 `image: true` 会额外返回三张 1000×500 图：频谱图（JPEG）、音高轨迹（PNG）与钢琴卷帘（PNG），`image_types` 可只取其中几张；图像比逐窗 JSON 更省 token，也更直观。没有 LRC 时先查在线歌词库，再自动调用 ASR 生成歌词并对齐。传 `vocal: true` 会额外分离人声并输出音域、颤音、气声等演唱指标；默认（auto / mix）走 Demucs 分离，只有 `vocal_source: "original"` 才直接用原音频。

`query_analysis` 按秒取细节：`file_path`、`start`、`end`（单次最多 120 秒）、可选 `asr` / `vocal`（首次分析时是否开启）、`sections`（`windows` / `instruments` / `curve` / `lyrics` / `emotion`）。同一文件首次调用会跑一次分析并在进程内缓存（按路径+大小+修改时间），后续查询不再重算，返回只包含该时间段的窗口、乐器段、曲线点和歌词句，通常几百字节。这样整首逐窗数据不必每次都进对话。

`setup.mjs` 会同时安装 `integrations/server` 的依赖；分析服务没启动时，`analyze_music` 会自动在本机拉起 8787（远程地址不会）。

### DeepSeek Harness 插件壳（在插件列表里开关）

MCP 管理器里的服务器不会出现在「插件」列表。需要一行带开关的插件条目时，用 `integrations/deepseek-harness/plugin/` 这个壳：它是一个 dsh bundle，在插件生命周期内把 `ai-hear` 注册给 `dsh-mcp-manager`。

```bash
node integrations/deepseek-harness/plugin-setup.mjs            # 默认 desktop profile
node integrations/deepseek-harness/plugin-setup.mjs --profile web
node integrations/deepseek-harness/plugin-setup.mjs --print    # 只打印
```

安装器把 profile 的 `package.json` 里 `@local/ai-hear-mcp` 指向本仓库的 `plugin/` 目录（`link:` 依赖），加进 `dsh.profile.bundles`，并在 `node_modules/@local` 建目录联接。重启 Harness 后，**插件** 列表里会出现「AI Hear 音乐分析」，这一行的开关就是启停：关闭时卸载 MCP 服务器并撤回工具。插件默认使用自身所在的仓库路径，可用 `AI_HEAR_REPO` 覆盖；已经装了插件壳就不要再在 Settings → MCP 管理 里重复添加同名 `ai-hear`。

### DeepSeek Harness 语音输入（语气分析）

DSH 的语音输入可以换识别器。`integrations/deepseek-harness/speech/` 是一个注册到 `ctx.speechToText` 的 Provider（id `ai-hear`），把录音转发给 `POST http://127.0.0.1:8787/prosody`，把语气分析（语速、停顿、音高起伏、音量变化、重音词）与录音保存路径插入草稿；不返回转写全文（ASR 只用于词级时间戳与字数）。需要单独分析语音文件时可用 MCP 工具 `analyze_prosody`。

```bash
node integrations/deepseek-harness/speech-setup.mjs            # 默认 desktop profile
node integrations/deepseek-harness/speech-setup.mjs --profile web
node integrations/deepseek-harness/speech-setup.mjs --print    # 只打印
```

安装器会启用内置的「语音输入」Bundle，把 `@local/ai-hear-speech` 排在它后面（patch 里的 `defaultProvider: ai-hear` 要覆盖语音 Bundle 插入的 `speech-to-text` 条目），并在 `node_modules/@local` 建目录联接。重启 Harness 后，在 插件 列表确认「AI Hear 语音输入（语气分析）」已启用，语音输入设置里的识别器选 `AI Hear (8787)`，语言选「中文」——`auto` 时开头夹英文（如「ok，你听得见吗」）会被 Whisper 判成英文并把中文转成英文译文；选中文后 Provider 会把 `language: zh` 转发给 `/prosody`，ASR 按请求级语言提示识别。端点可在 `speech/cordis.patch.yml` 的 `config.endpoint` 或环境变量 `AI_HEAR_PROSODY_URL` 改。

每次转写成功后还会自动把录音存到 `<仓库>/.ai-hear/voice/voice-*.mp3`（用 ffmpeg 转码，找不到 ffmpeg 时保留 WAV；取消或转写失败不落盘），按数量与天数清理旧文件（默认保留最近 50 个、超过 30 天删除，`maxFiles` / `maxAgeDays` 可调，设 0 关闭该条规则），返回的草稿末尾会附一行 `[录音已保存：<路径>]`，可以直接让智能体用 `analyze_music` 分析这个文件——对着语音输入唱歌也能拿到音频。Bundle patch 把语音输入上限放宽到 300 秒 / 16MB（默认 120 秒 / 4MB）。注意 DSH 语音输入传给 Provider 的音频固定是 16 kHz 单声道 PCM16 WAV，存成 MP3 只是换容器，不会补回高频与立体声；要完整音质请用普通录音或 bot 语音消息。`save: false` 关闭落盘，`saveDir` 或 `AI_HEAR_VOICE_DIR` 改保存目录。

### 本机语音输入（独立功能，Windows）

`voice-input/` 是一个独立的 Windows 热键语音输入工具，不绑定 Trae：任意窗口按热键录音，结束后做 ASR 转写 + 语气分析 + 保存录音，再把勾选的内容粘贴回当前窗口。双击 `voice-input/voice-input.cmd`（或 `node voice-input/voice-input.mjs gui`）打开设置窗口：

- **热键绑定**：点击「录制热键」按下新组合键（需含 Ctrl / Alt / Shift / Win，Esc 取消），默认 `Ctrl+Alt+Space`；录制时会暂时停掉宿主，保存后按新热键重启，热键冲突或无效时自动回滚到原设置。
- **插入内容**：分别勾选 `[语音转写]`（ASR 识别出的文字）、`[语气分析]`（语速、停顿、音高起伏、音量变化、重音词）、`[录音已保存：路径]`，按顺序用空行分隔，至少勾选一项。
- **录音设置**：麦克风、最长录音秒数（默认 300）、是否自动粘贴（不勾选只写入剪贴板）；状态区显示宿主与 ASR 服务状态，可启动/停止、打开录音目录。
- **快捷录音**：设置窗口里的「开始录音 / 停止录音（同热键）」按钮与热键等价，不用记热键也能开始和结束录音；从窗口触发时结果会粘贴到切回设置窗口前的那个窗口（不会粘进设置窗口）。宿主未运行时点按钮会自动启动。

命令行等价操作：

```powershell
node voice-input/voice-input.mjs gui                            # 打开设置窗口
node voice-input/voice-input.mjs start                          # 后台启动（按配置里的热键/麦克风）
node voice-input/voice-input.mjs status                         # 查看宿主与 ASR 状态
node voice-input/voice-input.mjs toggle                         # 开始/结束录音（等同按热键）
node voice-input/voice-input.mjs stop
node voice-input/voice-input.mjs config                         # 查看配置
node voice-input/voice-input.mjs apply --set hotkey=Ctrl+Alt+D  # 保存并重启宿主（失败回滚）
node voice-input/voice-input.mjs process D:\path\voice.mp3      # 单独分析并保存录音（按配置输出）
```

按一次热键开始录音，再按一次结束：工具用 ffmpeg 录麦克风（默认自动取第一个输入设备），调用 Trae 插件同一套本地分析内核做语气分析（ASR 8790 负责转写与字词时间戳），把录音存到 `<仓库>/.ai-hear/voice/voice-*.mp3`（ffmpeg 转 64k MP3，失败保留 WAV；默认保留最近 50 个、超过 30 天删除，`AI_HEAR_VOICE_DIR` 可改目录）。开始录音的提示音在 ffmpeg 真正开始采集后才响（约 0.8 秒，dshow 打开设备的前 0.4 秒是静音），听到提示音再开口可避免短录音丢掉开头；短于约 0.25 秒的误触会被忽略。配置保存在 `<仓库>/.ai-hear/voice-config.json`：`hotkey`、`mic`、`maxSeconds`、`autoPaste`、`includeTranscript`、`includeProsody`、`includeSaved`。旧路径 `trae-plugin/voice/voice-input.mjs` 仍可用，会转发到 `voice-input/voice-input.mjs`。Trae 自带语音输入的默认快捷键在 Windows 上是 `Alt+V`，与默认热键不冲突，也可在 Trae 设置里关闭自带语音转写快捷键。录音里的内容之后可以直接交给 `analyze_prosody`，对着语音输入唱歌时交给 `analyze_music`。

完整的使用步骤、注意事项与常见问题见 [voice-input/使用说明.md](../voice-input/使用说明.md)。

### Trae IDE 插件

`trae-plugin/` 是一个自包含的 Trae MCP 插件：

- `.trae-plugin/plugin.json`：插件清单
- `.mcp.json`：MCP server 定义
- `skills/ai-hear/SKILL.md`：给 Trae 的使用说明
- `server/`：内置分析内核、WAV/SILK 解码，无需启动 HTTP 服务
- `server/vendor/silk-wasm/`：内置 SILK 解码器

在仓库根目录执行：

```powershell
node trae-plugin/setup.mjs
```

它会写入 `.trae/mcp.json`（项目级 MCP 配置），已有的其他 MCP server 会保留，并自动备份原文件。然后重启 Trae 或重新加载工作区，新开对话即可使用。

工具：

- `analyze_music`：参数 `file_path` 或 `url`（二选一，`url` 为直链或平台页面），可选 `lrc_path`、`asr`（默认 true）、`asr_url`、`title`、`artist`、`detail`（默认 `compact`）、`vocal`（默认 false）、`vocal_source`、`classical`（默认 false，对 ASR 文言文做可选 LLM 纠错）
- `analyze_prosody`：分析语音的语气（语速/停顿/音高起伏/音量变化/重音词），参数 `file_path`，可选 `asr`（默认 true）、`asr_url`、`language`、`classical`（默认 false，对 ASR 文言文做可选 LLM 纠错）、`title`（篇名，纠错上下文）；ASR 只用于词级时间戳与字数，不返回转写全文（`classical: true` 且纠错成功时额外返回 `correctedText` 与 `classicalCorrection`）
- `embed_audio`：把音频/视频转成 768 维通用音频嵌入向量，参数 `file_path` 或 `url`（二选一）；需要本机 ASR 服务 8790 已启动并加载 AST 模型
- `audio_similarity`：比较两段音频的嵌入余弦相似度，参数 `a_file_path` / `a_url`、`b_file_path` / `b_url`（每侧二选一）
- `music_analyzer_health`：检查 ffmpeg / Node 状态

插件的 MCP `instructions` 与 `skills/ai-hear/SKILL.md` 要求 Trae 里的 AI **只发感觉、不发数据**：不主动输出 JSON、字段名或测量数字，用自然语言分享听到的画面与情绪；只有用户明确追问技术细节时才给少量结论。同时提醒 AI：这不是工作，就是一个享受的过程。

ASR 服务启动后，插件会在没有 LRC 时自动识别歌词并逐句对齐；未启动时仍会返回音乐分析，只是没有歌词。

Trae 可能会给工具名加 server 前缀，例如 `ai-hear_analyze_music`。

如果只想手动配置，在 Trae 的 MCP 设置里添加：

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

把这个仓库分享给别人后，对方只需克隆、运行 `node trae-plugin/setup.mjs`，就能在自己的 Trae 里使用。`trae-plugin/` 也可以作为插件包提交到 Trae 插件市场；官方市场发布需要走 Trae 的插件渠道。

修改分析内核或服务端逻辑后，运行 `node trae-plugin/build.mjs` 重新生成 `trae-plugin/server` 下的自包含文件。

### WorkBuddy MCP 插件

WorkBuddy 支持标准 MCP（stdio），直接复用 HTTP 分析服务，因此乐器时间线能拿到 Demucs 分轨 + AST 的结果：

```powershell
node integrations/workbuddy/setup.mjs
```

默认写入用户级配置 `~/.workbuddy/mcp.json`（Windows 为 `C:\Users\<你>\.workbuddy\mcp.json`），已有的 MCP server 会保留并自动备份。加 `--project` 写入当前仓库的 `.workbuddy/mcp.json`，`--print` 只打印配置。

写入的条目：

```json
{
  "mcpServers": {
    "ai-hear": {
      "command": "node",
      "args": ["<仓库绝对路径>/integrations/deepseek-harness/server.mjs"],
      "env": {
        "MUSIC_ANALYZER_URL": "http://127.0.0.1:8787/analyze",
        "ASR_URL": "http://127.0.0.1:8790/transcribe"
      }
    }
  }
}
```

保存后重启 WorkBuddy 或刷新 MCP，就能在对话里让它分析本地音频：

- `analyze_music`：参数 `file_path`（或 `url`），可选 `lrc_path`、`asr`、`title`、`artist`、`detail`、`vocal`（默认 false）、`vocal_source`、`classical`（默认 false，对 ASR 文言文做可选 LLM 纠错）
- `music_analyzer_health`：检查分析服务
- `music_analyzer_start`：本机后台启动分析服务

使用前不需要手动启动分析服务：安装器会同时装好 MCP 与 `integrations/server` 的依赖，`analyze_music` 发现 8787 没启动时会在本机自动拉起（只对 `127.0.0.1` / `localhost` 生效，远程地址不会）。要拿到 AST 乐器时间线和人声分析，仍需本地 ASR 服务（8790）。

### Codex / Claude Code / Grok Build

这三个命令行智能体都支持 stdio MCP，用同一个安装器分别写入各自的配置：

```powershell
node integrations/cli-agents/setup.mjs --target codex    # ~/.codex/config.toml
node integrations/cli-agents/setup.mjs --target claude   # <仓库>/.mcp.json
node integrations/cli-agents/setup.mjs --target grok     # <仓库>/.cursor/mcp.json
node integrations/cli-agents/setup.mjs --target all      # 一次写三份
```

| 工具 | 配置文件 | 写法 |
|---|---|---|
| Codex CLI | `~/.codex/config.toml`（或 `CODEX_HOME`） | `[mcp_servers.ai-hear]` 追加/替换 |
| Claude Code | `<仓库>/.mcp.json` | `mcpServers.ai-hear` |
| Grok Build | `<仓库>/.cursor/mcp.json` | 读取 Cursor 格式的 `mcpServers` |

Codex 写入的内容：

```toml
[mcp_servers.ai-hear]
command = "node"
args = ["<仓库绝对路径>/integrations/deepseek-harness/server.mjs"]
env = { MUSIC_ANALYZER_URL = "http://127.0.0.1:8787/analyze", ASR_URL = "http://127.0.0.1:8790/transcribe" }
```

`--print` 只打印配置；`--out <path>` 写到指定文件。已有其他 MCP server 会保留，原文件自动备份。`.mcp.json` 和 `.cursor/` 已加入 `.gitignore`，避免把本机绝对路径提交到仓库。

工具名同样是 `analyze_music`、`music_analyzer_health`、`music_analyzer_start`；三个 CLI 的分析服务依赖和自动拉起行为与 WorkBuddy 一致。

> WAV 和 SILK 不需要 ffmpeg；MP3/OGG/FLAC 等需要本机安装 ffmpeg。分析完全本地完成。

## 快速开始

### 1. 浏览器测试台

在仓库根目录启动一个静态服务器：

```powershell
python -m http.server 5173
```

然后打开 <http://localhost:5173/>，拖入音频即可；也可以同时拖入 `.lrc` 歌词。

> 不要直接双击 `index.html`，浏览器会拦截 ES Module。需要用 http 服务器打开。

### 2. 启动通用分析服务

```powershell
cd integrations/server
npm install
node server.mjs
```

默认监听 `http://127.0.0.1:8787`。健康检查：

```powershell
curl.exe http://127.0.0.1:8787/health
```

预期：

```json
{"ok":true,"version":"0.11.1","ffmpeg":true}
```

`ffmpeg:false` 只影响 MP3/OGG 等格式，WAV 和 SILK 仍可正常分析。

### 3. 安装 ffmpeg（可选）

需要分析 MP3 / OGG / FLAC / M4A / AMR 时安装：

```powershell
# Windows
winget install --id Gyan.FFmpeg -e

# macOS
brew install ffmpeg

# Ubuntu / Debian
sudo apt install ffmpeg
```

如果 ffmpeg 不在 PATH，可显式指定：

```powershell
$env:FFMPEG_PATH = "C:\path\to\ffmpeg.exe"
node server.mjs
```

### 4. 命令行分析

```powershell
cd integrations/server
node analyze.mjs song.mp3 --lrc song.lrc
```

输出为 JSON，包含 `text` 摘要与 `result` 结构。

## HTTP API

### `GET /health`

```json
{"ok":true,"version":"0.11.1","ffmpeg":true}
```

### `POST /analyze`

请求体：

```json
{
  "audioBase64": "....",
  "url": "https://www.bilibili.com/video/BV1xx411c7mD",
  "filename": "song.mp3",
  "lrc": "[00:12.34]第一句\n[00:16.20]第二句",
  "options": {
    "frameSize": 4096,
    "hopSize": 2048
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `audioBase64` | 与 `url` 二选一 | 音频的 Base64 |
| `url` | 与 `audioBase64` 二选一 | 媒体直链，或 B站/YouTube/抖音等页面链接；服务端自己抓音频再分析 |
| `filename` | 否 | 用于判断格式，SILK/WAV 会按内容检测；传 `url` 时默认用链接里的文件名 |
| `lrc` | 否 | LRC 文本，传入后自动做歌词对齐 |
| `title` / `artist` | 否 | 歌名与歌手；用于在线歌词库匹配，不填则从文件名解析 |
| `asr` | 否 | `true` 时在没有 LRC 的情况下使用 ASR |
| `detail` | 否 | `compact` 返回省 token 的精简结果，`full` 返回完整字段 |
| `vocal` | 否 | `true` 时分离人声并输出 `vocal` 演唱指标，默认关闭（需要 ASR 服务） |
| `vocalSource` | 否 | `auto`（默认，走 Demucs 分离人声轨）/ `mix`（强制 Demucs 分离）/ `original`（直接用原音频，清唱/干声可跳过分离） |
| `classical` | 否 | `true` 时对 ASR 识别出的文言文/古诗文做可选的 LLM 纠错（也接受 `classicalCorrection: true`）；默认 `false`。需要配置 `AI_HEAR_LLM_URL` / `AI_HEAR_LLM_API_KEY` / `AI_HEAR_LLM_MODEL`，或 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY`；未配置时自动跳过，不影响分析 |
| `options` | 否 | 分析参数，通常不用改 |

`classical: true` 时，歌词来自 ASR 的部分会按段交给 OpenAI 兼容 LLM 做保守校对（只改同音字、形近字、生僻字、人名地名与篇名，不改写、不补写、不翻译；`title` / `artist` 会作为篇名上下文一起发送）。成功时 `result.lyrics.classicalCorrected = true`，歌词行文本替换为纠正后的文本，`result.asr.correctedText` 是纠正后的全文，`result.asr.classicalCorrection` 记录 `{ requested, applied, provider, model, changedLines, totalLines, reason, error }`；LLM 未配置或请求失败时 `applied: false` 并附原因，分析结果仍返回原始 ASR 文本。`AI_HEAR_LLM_URL` 可指向任意 OpenAI 兼容服务（包括本地 Ollama / LM Studio），未显式指定时按 `DEEPSEEK_API_KEY` → DeepSeek、`OPENAI_API_KEY` → OpenAI 推断。

响应：

```json
{
  "ok": true,
  "text": "《song.mp3》 3:12\n调性：C 大调（置信度 62%）...",
  "result": {
    "file": "song.mp3",
    "durationSec": 192.4,
    "key": { "name": "C 大调", "confidence": 0.62, "candidates": [] },
    "pitch": {},
    "timbre": {},
    "melody": {},
    "harmony": { "progression": ["I", "V", "vi", "IV"] },
    "rhythm": {},
    "dynamics": {},
    "emotion": {},
    "loudness": {},
    "lyrics": null
  }
}
```

`text` 适合直接发到聊天窗口；`result` 适合交给 LLM 或进一步处理。传 `url` 时响应多一个 `source`：`{"url":"...","via":"direct"}` 或 `{"via":"yt-dlp 2026.12.12"}`，用来区分走的是直链还是平台解析。

#### 用链接分析（`url`）

直链（`.mp3/.mp4/.m4a/...` 或返回 `audio/*`、`video/*` 的地址）由服务自己下载，不需要额外依赖；平台页面（B站、YouTube、抖音等）交给 `yt-dlp` 解析成音频再分析。判断依据是返回的 `content-type` 优先：`text/html` 一律当页面交给 yt-dlp，哪怕 URL 以 `.mp3` 结尾——登录页、失效页通常就是这种形态，把网页字节当音频送去分析只会得到一堆噪声。

```bash
# 直链
curl -s http://127.0.0.1:8787/analyze -H 'content-type: application/json' \
  -d '{"url":"https://example.com/song.mp3","detail":"compact"}'

# 平台页面（需要 yt-dlp）
curl -s http://127.0.0.1:8787/analyze -H 'content-type: application/json' \
  -d '{"url":"https://www.bilibili.com/video/BV1xx411c7mD","asr":true,"vocal":true}'
```

装 yt-dlp：`pip install yt-dlp`（`node integrations/asr/setup.mjs --backend whisper` 会顺带装进 `integrations/asr/.venv`，服务会自动找到）或 `winget install yt-dlp`；也可用 `YT_DLP` 指定可执行文件路径。抓链接时会顺手读平台元数据：**简介里如果贴了歌词，就用简介的文字、只让 ASR 配时间轴**——同音错字（“电量”听成“点亮”）一个都不会有，歌名/歌手也一并拿去做在线歌词库匹配。相关环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `AI_HEAR_URL_LIMIT_MB` | `40` | 下载上限，与媒体上限一致 |
| `AI_HEAR_URL_TIMEOUT` | `180` | 下载/解析超时秒数 |
| `YT_DLP` | 自动探测 | yt-dlp 可执行文件路径 |
| `AI_HEAR_ALLOW_PRIVATE_URL` | 未设置 | 设为 `1` 才允许抓本机/内网地址（默认拒绝，防 SSRF；字面主机名、DNS 解析结果、以及每一次跳转都会校验，跳转自己跟而不是交给 fetch 自动跟随） |

歌词的取用顺序是：`lrc` 参数 → **视频自带的人工字幕轨**（文本与时间轴都现成，`lyrics.source = "subtitles"`）→ 在线歌词库（LRCLIB → 网易云 → QQ 音乐，`lyrics.source = "lrclib"` / `"netease"` / `"qq"`）→ 视频简介里的歌词（文字取自简介，时间轴由 ASR 配，`lyrics.source = "description"`）→ ASR 全文识别。抓链接时用 `yt-dlp --write-subs` 只取人工字幕，不取平台自动字幕（那也是 ASR 产物，不比本地识别强）。

在线歌词库的匹配是硬性的：歌名归一化后相等或互为包含、**时长差 ≤ 5 秒**（平台版本常有前奏裁切），歌手则只有调用方明确给了才算硬条件——歌手对不上就换下一个源，宁可走 ASR 也不错配。例外是 QQ 音乐源：独立音乐/搬运歌曲的歌手名常写成上传者或别名，歌手对不上但歌名与时长都对得上时允许兜底采用。平台标题会先清洗：优先取《》里的内容当歌名，去掉【】、括号副标题和"官方 MV / 高音质 / 无损 / 4K Hi-Res"这类尾巴，超长的候选（标题里塞的歌词）直接丢弃；下划线、竖线常被当成「歌名_歌手」的分隔，拆开后既是候选歌名，也给一个歌手猜测，猜出来的歌手只用于优选、不会因此废掉整首。视频的投稿人（uploader）不当作歌手——B 站搬运号、YouTube Topic 频道都对不上。只发送歌名、歌手和时长，不上传音频。

| 变量 | 默认 | 说明 |
|---|---|---|
| `LYRICS_PROVIDERS` | `lrclib,netease,qq` | 歌词源顺序，留空或去掉某项即可关闭（这类接口会随时加登录/改签名，坏一个不该拖垮整条链） |
| `NETEASE_HOST` | `https://music.163.com` | 可指向自建反代，绕开地区或频率限制 |
| `NETEASE_TIMEOUT_MS` | `5000` | 网易云单次请求超时 |
| `QQ_MUSIC_HOST` | `https://c.y.qq.com` | QQ 音乐网页接口地址，可指向自建反代 |
| `QQ_MUSIC_TIMEOUT_MS` | `5000` | QQ 音乐单次请求超时 |

### `POST /visualize`（频谱图 / 音高轨迹 / 钢琴卷帘）

请求体和 `/analyze` 同构，`audioBase64` 与 `url` 二选一：

```json
{
  "audioBase64": "....",
  "filename": "song.mp3",
  "types": ["spectrogram", "pitch", "pianoRoll"],
  "width": 1000,
  "height": 500
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `audioBase64` / `url` | 二选一 | 音频或视频，规则与 `/analyze` 一致（平台页面需要 yt-dlp） |
| `filename` | 否 | 用于判断输入格式 |
| `types` | 否 | 要生成的图，默认 `["spectrogram","pitch","pianoRoll"]`；兼容 `piano_roll` / `pianoroll` 写法 |
| `width` / `height` | 否 | 默认 1000×500，范围 320–2000 × 200–1200 |

响应 `{ ok, version, images: { spectrogram?, pitch?, pianoRoll? }, pitchQuality? }`，每张图带 `mimeType / imageBase64 / width / height / bytes`；部分图失败（例如没装 ffmpeg 时频谱图失败）仍返回其余图，并在 `errors` 里按类型给出原因；全部失败才返回 500。频谱图与 `/spectrogram` 一样走 ffmpeg 的 `showspectrumpic`（JPEG），开 `legend=1` 画出时间秒刻度、对数频率刻度与 dB 色标，`fscale=log` 让低中频更舒展；标称 1000×500 时实际输出也是 1000×500（ffmpeg 会在内部绘图区外加约 260×128 的刻度边栏，且边栏宽度会随刻度文字长度浮动几像素；代码里先扣除边栏，末尾再用 `scale` 固定到请求尺寸并回读实际尺寸）。音高轨迹与钢琴卷帘由 `analyzeBuffer` 的轻量测量（不跑 ASR、分轨与乐器模型）在纯 JS 里画成 PNG；`pitchQuality` 给出 `level`（`high`/`medium`/`low`）、`polyphonic`、`reasons`（音高清晰度偏低、音高跳动频繁、音符碎片化等）与 `metrics`，提醒这两张图只反映**主导基频**，密集复调混音下不是逐音转谱。`/spectrogram` 仍保留，只取频谱图时可以用。

### `POST /stream` 与 `WS /stream`（实时流式分析）

把原始 PCM 分片持续灌入，服务端逐帧返回分析结果（每个连接独立状态）：

- `POST /stream?sampleRate=16000&frameSize=2048&hopSize=512&bands=32&format=int16le`：请求体 chunked 原始 PCM，响应 `application/x-ndjson`，第一行 `{type:"ready",version,sampleRate,frameSize,hopSize,bands,format,frameIntervalSec,...}`，随后每帧一行 JSON，结束时 `{type:"done",frames,processedSec}`。
- `WS /stream`（同 query 参数）：二进制帧发送 PCM 分片；文本帧返回同样格式的逐帧 JSON。也接受文本指令 `{type:"config",sampleRate,frameSize,hopSize,bands,format}`（重建分析器并回 ready）、`{type:"reset"}`、`{type:"ping"}`。

参数：`sampleRate` 8000–96000（默认 16000）；`frameSize` 512–8192 的 2 的幂（默认 2048）；`hopSize` 64–frameSize（默认 512，16000/512 ≈ 31 帧/秒）；`bands` 0–128（默认 32，40Hz–Nyquist 对数分频段，0 关闭）；`format` `int16le`（默认）或 `f32le`。

帧事件：

```json
{"type":"frame","seq":12,"time":0.384,"rms":0.3536,"db":-9,"peak":0.5,
 "pitch":{"voiced":true,"midi":60,"note":"C4","frequency":261.6,"cents":0,"clarity":0.97},
 "chroma":[0.96,0.02,0,0,0,0,0,0,0,0,0,0.02],
 "timbre":{"centroidHz":263,"rolloffHz":310,"flatness":0.0012,"flux":0.02},
 "bands":[0,0,0,0,0.2,0.8,0.1,0,0,0,0,0,0,0,0,0]}
```

`time` 是流内音频时间（秒）；`key`（`name/tonic/mode/confidence`）每约 0.6 秒更新一次、`tempo`（`bpm/confidence`）每约 0.8 秒更新一次，只在更新帧里出现。浏览器可用 Web Audio `AudioWorklet`/`ScriptProcessor` 把麦克风转成 16k 单声道 Int16 发到 `WS /stream`；Node 示例可参考 `tests/stream-core.test.mjs` 里的 `StreamAnalyzer` 用法。

### `POST /audio/embedding` / `POST /audio/similarity`（通用音频嵌入「耳朵」）

`POST /audio/embedding` 请求体与 `/analyze` 同构（`audioBase64` 与 `url` 二选一）：

```bash
curl -s http://127.0.0.1:8787/audio/embedding -H 'content-type: application/json' \
  -d '{"audioBase64":"...","filename":"song.mp3"}'
```

响应：`{ ok, version, model, dim: 768, embedding: [...], normalized: true, durationSec, windows, windowSec, device, note }`。向量来自 ASR 服务 `POST /audio/embedding`（8790，AST AudioSet 池化表示，`AUDIO_EMBEDDING_WINDOW_SEC` 默认 10 秒窗口，长音频分段后平均再做 L2 归一化；`AUDIO_EMBEDDING_MAX_WINDOWS` 默认 30，超出时均匀采样覆盖全曲；`AUDIO_EMBEDDING=0` 关闭，健康检查里的 `audioEmbedding` 会显示模型与加载状态）。它是通用声学语义嵌入，可用于模型输入、相似度检索、聚类，**不是声纹**，也不等同于人工语义标签；需要 ASR 的 Whisper/transformers 环境（Vosk 轻量安装缺 torch/transformers 时会报错）。

`POST /audio/similarity` 请求体 `{ "a": { "audioBase64"|"url", "filename" }, "b": { ... } }`，响应 `{ ok, version, similarity, distance, model, dim, a, b, note }`，`similarity` 是两段嵌入的余弦相似度（1 最接近，-1 最远；同一段音频为 1，同素材的重编码/剪辑/混音版本通常会低一些）。

### `POST /prosody`（语气分析）

给语音输入用的端点：ASR 只给“说了什么”，这里额外给“怎么说的”。请求体和 `/analyze` 同构，`audioBase64` 与 `url` 二选一。语音输入本身就是人声，这一路向 ASR 发 `speech: true`，跳过 Demucs 人声分离与 VAD——短录音经分轨/VAD 削弱后 Whisper 容易把中文听成英文套话（`/transcribe` 也接受 `speech: true` 或 `demucs: false`）：

```bash
curl -s http://127.0.0.1:8787/prosody -H 'content-type: application/json' \
  -d '{"audioBase64":"...","filename":"voice.m4a","asr":true}'
```

可选字段：`title`（篇名，`classical: true` 时作为上下文传给 LLM，例如「岳阳楼记」）；`classical: true` 时把 `asr.segments[].text` 交给 `correctClassicalLines` 做古文纠错，成功后替换 `prosody.text`，并**用纠错后的文本与映射后的词级时间戳重算 `prosody.characters`、`speechRate`、`emphasis` 以及外层摘要 `text`**，同时在响应顶层返回 `correctedText` 与 `classicalCorrection`（含 `applied`、`changedLines`、`changedChars`、`originalChars`、`changedRatio`、`reason`/`error`）。纠错护栏：改动字数占原文超过 45%，或任意一行去标点后的长度变化超过 `max(2, 30%)`，就设 `applied: false`、`correctedText: null`，保留原文 `prosody.text` 与原始统计；未配置 LLM 时同样跳过并给出原因。`asr.text` 始终保留原始识别文本。MCP 的 `analyze_prosody`（Trae 插件与 DeepSeek Harness）同样接受 `classical` 与 `title` 参数。

响应：

```json
{
  "ok": true,
  "version": "0.11.1",
  "text": "6.4 秒 · 20 字\n语速：整段 3.14 字/秒，发声段内 3.53 字/秒\n停顿：1 次，共 0.3 秒（占 5%），最长 0.3 秒；首尾空白 0.19/0.21 秒\n音高：中位 B2（122 Hz）· 音域 A2–G3（11 半音）· 波动 ±2.9 半音 · 轮廓上行 · 句尾 -0.5 半音\n音量：平均 -28 dB · 动态 24.1 dB · 趋势渐强\n重音：误（+2.5 半音 / -25.7 dB）、判（+2.3 半音 / -29.4 dB）…",
  "correctedText": null,
  "classicalCorrection": null,
  "prosody": {
    "durationSec": 6.4,
    "characters": 20,
    "levels": { "speechDb": -23.7, "pauseDb": -43.7 },
    "speechRate": { "perSecTotal": 3.14, "perSecSpeaking": 3.53, "speakingSec": 5.67 },
    "pauses": { "count": 1, "totalSec": 0.3, "ratio": 0.05, "longestSec": 0.3, "leadingSec": 0.19, "trailingSec": 0.21, "detail": [] },
    "pitch": { "medianHz": 122, "medianNote": "B2", "lowNote": "A2", "highNote": "G3", "rangeSemitones": 11, "variabilitySemitones": 2.9, "contour": "上行", "tailDeltaSemitones": -0.5, "frames": 61 },
    "loudness": { "meanDb": -28, "peakDb": -6.2, "rangeDb": 24.1, "trend": "渐强", "variabilityDb": 8.9 },
    "emphasis": [{ "word": "误", "f0DeltaSemitones": 2.5, "db": -25.7 }],
    "text": "人生误判要修,…"
  },
  "asr": { "language": "zh", "text": "人生误判要修,极短音笔要加备注,这两条都要做。" }
}
```

口径说明：

- **语速给两个数**：整段（含停顿）与发声段内。只给前者会把“说得慢”和“停顿多”混成一件事。
- **停顿**：比语音电平（RMS 90 分位）低 20 dB 以上、持续 ≥0.25 秒才算；首尾空白单独统计，不算停顿。句内换气常短于 0.25 秒，会漏。
- **音高**：只统计清晰度 ≥0.6 的帧，并剔除离中位数超过一个八度的离群帧（语音上自相关偶发跳高八度）；音域取 5–95 分位，句尾看时间上的最后 0.4 秒，不是“最高的那几个音”。
- **重音**：按 ASR 词级时间戳逐词比基线，音高高出 2 半音或响度高出 4 dB 以上算加重。
- **不报调性、和弦与情感标签**：那些是音乐构念，套在朗读上没有意义。
- **短语音**：语音输入（`speech: true`）遇到 Whisper 常见的字幕套话/提示词泄漏（如「字幕志愿者」「请用简体中文字幕」）会自动改用无提示词重试；重试仍命中，或整段平均置信度低于 0.30 时返回空文本，前端显示「未识别到语音内容」，避免把乱码插进输入框。极短、很轻或只有半句话的音频仍可能识别失败，建议至少说 1 秒以上。
- 时长低于约 10 秒时 `loudness.trend`（渐强/渐弱）不可靠，它是对整段做线性回归。

### 音色记忆（声纹比对）

看的是说话人声纹，不靠音高：ASR 服务（8790）的 `POST /speaker/embedding` 用 ECAPA 提取嵌入，主服务（8787）负责记住声纹、算余弦相似度，并用谨慎措辞给出结论（只说「像同一个人 / 不太像同一个人」，不确认身份）。

```bash
# 记住一个人的音色（audioBase64 与 url 二选一；有伴奏时默认先 Demucs 分离人声）
curl -s http://127.0.0.1:8787/voice-memory/remember -H 'content-type: application/json' \
  -d '{"name":"歌手A","audioBase64":"...","filename":"a.mp3","source":"auto"}'

# 拿一段新音频和记忆比对（name 可选，只看某个人）
curl -s http://127.0.0.1:8787/voice-memory/compare -H 'content-type: application/json' \
  -d '{"audioBase64":"...","filename":"b.mp3"}'

# 不经过记忆，直接比两段
curl -s http://127.0.0.1:8787/voice-memory/compare-pair -H 'content-type: application/json' \
  -d '{"a":{"audioBase64":"...","filename":"a.mp3"},"b":{"audioBase64":"...","filename":"b.mp3"}}'

curl -s http://127.0.0.1:8787/voice-memory          # 列出已记住的声纹（不含向量）
curl -s http://127.0.0.1:8787/voice-memory/forget -H 'content-type: application/json' -d '{"name":"歌手A"}'
```

返回示例：

```json
{
  "ok": true,
  "verdict": "像同一个人",
  "similarity": 0.659,
  "matchedName": "歌手A",
  "threshold": 0.5,
  "matches": [{ "name": "歌手A", "similarity": 0.659, "verdict": "像同一个人" }],
  "query": { "model": "speechbrain/spkrec-ecapa-voxceleb", "dim": 192, "source": "vocals", "activeSec": 11.6 },
  "note": "声纹相似度只作参考，不代表身份确认；同一个人唱与说、清唱与带伴奏、录音长短都会影响相似度"
}
```

口径与阈值：

- **有伴奏先分离**：`source: "auto"`（默认）会用 Demucs 分离人声轨；人声轨能量占比低于 1% 时直接报「未检测到明显人声」，不硬提声纹。清唱或干声可传 `source: "original"` 跳过分离。
- **有效人声**：按帧 RMS 裁掉首尾静音，有效时长不足 1 秒（`SPEAKER_MIN_ACTIVE_SEC`）会拒绝，提示声纹不可靠。
- **阈值**：默认 `SPEAKER_MATCH_THRESHOLD=0.50`。用自标样本实测：同一个人长片段（歌声 0.655–0.874，讲解语音 0.851–0.911），不同人 0.06–0.343；同一个人带伴奏混音经 Demucs 分离后 vs 清唱人声轨 0.825。3–8 秒短语音同人只有 0.15–0.42，会偏低，建议用 10 秒以上清晰人声。
- **只报倾向**：≥ 阈值为「像同一个人」；低于阈值但任一方有效人声不足 10 秒（`SPEAKER_RELIABLE_SEC`）或分数落在阈值下方 0.1 的模糊区（`SPEAKER_UNCERTAIN_MARGIN`）时标「拿不准」（`uncertain: true`）；只有足够长且明显低于阈值才说「不太像同一个人」。不要说成确定身份。声纹记忆文件在 `.ai-hear/voice-memory.json`（`VOICE_MEMORY_FILE` 可改），默认只存本机。
- **模型一致性**：记忆里会存声纹模型名；换了 `SPEAKER_MODEL` 后旧声纹会被跳过并在 `skippedProfiles` 里列出，全部不一致时直接报错要求重新 remember；`compare-pair` 两段模型不一致也会拒绝。
- **Demucs 关闭时**：`source: "vocals"` 直接报错，不会悄悄拿混音冒充人声轨；`source: "auto"` 会退回原音频并在 `query.warning` 里说明带伴奏时声纹可能不准。
- **Vosk 轻量安装**：`requirements.txt` 仍只有 vosk；声纹默认关闭（除非 venv 里已装 speechbrain 或显式 `SPEAKER=1`），调用 `/speaker/embedding` 返回 503 与安装提示，不再 500。
- 相关环境变量：`SPEAKER=0` 关闭、`SPEAKER_MODEL`（默认 ECAPA，可换 SpeechBrain 兼容模型）、`SPEAKER_SAVEDIR`、`SPEAKER_URL`（默认 `http://127.0.0.1:8790/speaker/embedding`）、`SPEAKER_TIMEOUT_MS`（默认 180000）、`SPEAKER_MIN_ACTIVE_SEC`、`SPEAKER_MAX_SEC`（默认 120）、`SPEAKER_RELIABLE_SEC`（默认 10）、`SPEAKER_UNCERTAIN_MARGIN`（默认 0.1）。

### Node 调用示例

```js
import { readFile } from 'node:fs/promises';

const audio = await readFile('song.mp3');
const response = await fetch('http://127.0.0.1:8787/analyze', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    audioBase64: audio.toString('base64'),
    filename: 'song.mp3',
  }),
});
const data = await response.json();
console.log(data.text);
```

## 分析内核用法

### 浏览器：分析 AudioBuffer

```js
import { analyzeAudioBuffer, parseLRC, alignLyrics } from './music-analyzer.js';

const audioContext = new AudioContext();
const buffer = await audioContext.decodeAudioData(await file.arrayBuffer());
const result = analyzeAudioBuffer(buffer);

const lrc = parseLRC(lrcText);
const aligned = alignLyrics(result, lrc);
console.log(result.key.name, result.emotion.primary, aligned.lines);
```

### Node：分析 PCM

```js
import { analyzeChannelData } from './music-analyzer.js';

// pcm 为单声道 Float32Array，sampleRate 为采样率
const result = analyzeChannelData(pcm, sampleRate, {
  frameSize: 4096,
  hopSize: 2048,
});
```

### 实时麦克风（浏览器）

```js
import { RealtimeAnalyzer } from './music-analyzer.js';

const rt = new RealtimeAnalyzer({
  fps: 30,
  onFrame: (frame) => {
    console.log(frame.pitch?.full, frame.timbre.centroid, frame.key?.name);
  },
});

await rt.startMicrophone();
// rt.stop();
```

## Bot 适配

所有适配器都只负责「接收音频 → 调用 HTTP 服务 → 回复文本」，因此需要先启动 `integrations/server`。所有 bot 默认发送 `asr: true`：没有 LRC 时会尝试调用本地 ASR 生成歌词；ASR 未启动则自动退回纯音乐分析。

优先使用上面的 `scripts/install.mjs` 自动安装；下面的手动步骤用于排查、定制或安装器不覆盖的情况。

通用环境变量：

```powershell
$env:MUSIC_ANALYZER_URL = "http://127.0.0.1:8787/analyze"
```

### Koishi

目录：`integrations/koishi`

```powershell
cd integrations/koishi
npm install
```

把该目录作为本地插件加载到 Koishi，或复制到 Koishi 的插件目录。指令：

```text
/hear              （附带语音/音频/视频文件；别名 /听歌、aihear）
/hear <音频/视频链接>
```

支持 `audio` / `video` / `file` 消息元素，也支持回复带音频的消息。

### Yunzai / Miao-Yunzai

目录：`integrations/yunzai`

把 `ai-hear.js` 放到：

```text
Yunzai/plugins/ai-hear/ai-hear.js
```

重启 Yunzai 后使用：

```text
/hear              （别名 /听歌、#听歌）
/hear <音频/视频链接>
```

该版本按 ESM 编写，路径 `../../lib/plugins/plugin.js` 假设插件位于 `plugins/ai-hear/` 子目录。不同 Yunzai 分支的附件字段可能不同，URL 方式最稳定。

### NoneBot2

目录：`integrations/nonebot2`

```powershell
cd integrations/nonebot2
pip install -r requirements.txt
```

把 `ai_hear.py` 放入 NoneBot 插件目录后重启。使用：

```text
直接发一条语音：自动走 /prosody 转写 + 语气分析，并把「转写 + 语气」当成用户说的一句话交给 aigf_master
发送/回复一条语音后发送「/hear」：走 /analyze 做音乐分析
/hear <音频/视频链接>        （别名 /听歌、/aihear）
```

语音消息（OneBot v11 `record` 段）优先把 `url` 发给 `/prosody`（`MUSIC_PROSODY_URL` 可改地址，默认由 `MUSIC_ANALYZER_URL` 的 `/analyze` 换成 `/prosody`；`MUSIC_PROSODY_LANGUAGE` 默认 `zh`），拿到转写与语气后改写成同一条用户的文本消息（保留 @ 机器人）交给 `nonebot_plugin_aigf_master` 继续对话；没装 master 时直接回复转写与语气。`url` 不可用（例如协议端给的是本地文件/内网地址）时会下载语音改以 `audioBase64` 兜底提交。带 `/hear`（或别名「听歌」「aihear」）的语音仍走音乐分析；`audio` / `video` / `file` 消息段用 `/hear` 触发。

### QQ 官方机器人（botpy）

目录：`integrations/qq-official`

```powershell
cd integrations/qq-official
pip install -r requirements.txt
$env:QQ_BOT_APPID = "..."
$env:QQ_BOT_SECRET = "..."
python main.py
```

上传音频/视频附件，或发送音频/视频链接（也可写 `/hear <链接>`，指令本身不参与匹配）。botpy 的频道/群聊/单聊事件名随版本略有差异，代码中已用兼容写法；如你的版本回调名不同，按官方文档调整。

### Mirai

目录：`integrations/mirai`

```powershell
cd integrations/mirai
gradle buildPlugin
```

将 `build/mirai/` 下的插件 jar 放入 Mirai Console 的 `plugins` 目录。指令：

```text
/hear              （别名 听歌、/听歌）
/hear <音频/视频链接>
```

需要 JDK 17 + Gradle 7.6.x。Mirai 2.16 依赖的 Shadow 6.0.0 与 Gradle 8 不兼容（Gradle 8 移除了 `MavenPlugin`），所以不要用 Gradle 8 构建。`Voice.url` 的可用性取决于 Mirai 版本；如果拿不到语音直链，使用 URL 方式最稳。

### ZeroBot

目录：`integrations/zerobot`

```powershell
cd integrations/zerobot
go mod tidy
go run .
```

指令同上。如果 `go.mod` 中 ZeroBot 版本与你的环境不匹配，按 `go mod tidy` 的结果调整。

### Discord.js

目录：`integrations/discordjs`

```powershell
cd integrations/discordjs
npm install
$env:DISCORD_TOKEN = "..."
npm start
```

需要在 Discord Developer Portal 开启 **Message Content Intent**。指令：

```text
/hear link:<音频/视频链接>     （斜杠指令，也可用 audio:<附件> 选项）
!hear / !听歌                  （前缀指令：附带音频/视频文件，或回复一条音频/视频）
!hear <音频/视频链接>
```

启动时会自动注册全局斜杠指令 `/hear`，并给已加入的服务器各注册一份以便立即生效；`AI_HEAR_PREFIX` 可改前缀（默认 `!hear`，`!听歌` 始终保留为别名）。

### Telegram（grammY）

目录：`integrations/telegram`

```powershell
cd integrations/telegram
npm install
$env:TELEGRAM_BOT_TOKEN = "..."
npm start
```

用法：

```text
/hear              （回复一条语音/音频/视频，或 /hear <音频/视频链接>）
听歌 <音频/视频链接>  （别名）
```

Telegram Bot API 下载文件上限约 20MB；语音通常是 OGG/Opus，需要 ffmpeg。

### 飞书 / Lark

目录：`integrations/feishu`

```powershell
cd integrations/feishu
pip install -r requirements.txt
$env:FEISHU_APP_ID = "..."
$env:FEISHU_APP_SECRET = "..."
python feishu_bot.py
```

使用 WebSocket 长连接接收事件，无需公网回调地址。需要在飞书开放平台：

- 开启长连接事件订阅
- 订阅 `im.message.receive_v1`
- 开通 `im:message`、`im:resource` 权限

群内 @机器人 发送语音/音频/视频，或发送 `/hear <音频/视频链接>`（别名 `听歌 <链接>`）。

### 微信（Wechaty）

目录：`integrations/wechat`

```powershell
cd integrations/wechat
npm install
npm install wechaty-puppet-wechat4u
$env:WECHATY_PUPPET = "wechaty-puppet-wechat4u"
npm start
```

扫码登录后，收到的语音会自动分析；也可以发送 `/hear <音频/视频链接>`（别名 `听歌 <链接>`）。Wechaty 需要可用的 puppet，不同微信协议的稳定性差异较大。

> 所有 bot 适配器收到用户发的链接时，都会把 URL 原样交给分析服务端的 `url` 字段解析（B站 / YouTube / 抖音等平台页面由服务端用 yt-dlp 抓取）；只有平台附件（语音、文件、视频消息里的 CDN 地址）才由 bot 自己下载后以 `audioBase64` 提交。因此平台页面能否读取取决于**服务端所在机器**是否装了 yt-dlp。

## 格式支持说明

| 格式 | 是否需要 ffmpeg | 备注 |
|---|---|---|
| WAV | 否 | 内置 PCM/float 解码 |
| SILK（QQ/微信语音） | 否 | 内置 `silk-wasm`，按 `#!SILK_V3` 内容检测 |
| MP3 / OGG / FLAC / M4A / AMR | 是 | 由 ffmpeg 解码 |
| MP4 / MOV / MKV / WEBM / AVI 等视频 | 是 | 由 ffmpeg 自动抽取音轨，只分析声音 |

SILK 默认按 24000Hz 解码（QQ 语音常用）。如果遇到 16000Hz 等特殊样本，可设置：

```powershell
$env:SILK_SAMPLE_RATE = "16000"
```

## 评测集

仓库提供 `eval/` 评测框架与内置确定性合成基准（回归自测用），以及接入外部**真实标注数据集**的清单运行器。合成基准用于防回归，**不能当作真实录音上的公开准确率**；真正可发表/对外报的准确率请用 `--manifest` 跑带标注的数据集（如 MIR-1K / MedleyDB / MUSDB18 等公开数据，以及人工校对过歌词的版权合规音频）。

```bash
npm run eval                                   # 运行内置合成基准并与基线比较；任一关键指标退步则退出码 1
npm run eval:update                            # 确认改动合理后重写基线文件
node eval/run.mjs --suite key,tempo,noise      # 只跑指定子集（未跑子集不参与基线比较）
node eval/run.mjs --json eval/results/latest.json --no-check
node eval/run.mjs --manifest eval/my-dataset.json
```

`npm run eval` 默认带 `--baseline eval/results/synthetic-baseline.json`：逐项比较准确率、召回率、F1、音高音分误差、CER 等关键指标，输出 `退步 suite.metric: base -> current` 并以**非零退出码**失败，可直接放进 CI/提交前检查；`--update-baseline <path>`（或 `npm run eval:update`）用于在确认改动合理后更新基线。

内置合成基准覆盖：

| 子集 | 内容 | 指标 |
|---|---|---|
| `key` | 12 个调 × 大/小调 = 24 段合成 I–IV–V–I 进行 | 调性 top-1 准确率 |
| `tempo` | 60/75/90/100/120/140/160 BPM 合成鼓点 | ±4% 命中率、允许半/倍速的八度容差命中率 |
| `noise` | 白噪声 vs 静音 / 纯音 / 和弦音乐 | 二分类 accuracy / precision / recall / F1 |
| `pitch` | 3 段 C3–E5 单声部旋律 | 逐帧音高误差中位数 / P90（音分）、±50 音分命中率 |
| `polyphony` | 单人旋律 / 拟人声 / 独奏弦乐 vs 复调和弦混音 | 复调标记二分类 accuracy / precision / recall / F1（验证单人语音不误报） |
| `timbre` | 6 类合成音色（钢琴/弦乐/贝斯/鼓/管乐/合成器） | 启发式乐器分类 top-1 / top-3 |

当前合成基线（`eval/results/synthetic-baseline.json`）：key 24/24；tempo 直接命中 5/7、八度容差 7/7（140/160 被估成半速 70/80，属节拍二义性）；noise / polyphony 全对；pitch 中位误差 0.6 音分、±50 音分命中 100%；合成音色启发式 top-1 50%、top-3 66.7%（暴露启发式在鼓/管乐/合成器上的短板，真实录音需外部标注集复核）。

外部清单（`--manifest <json>`，`audio` 路径相对清单所在目录）示例：

```json
{
  "name": "my-eval",
  "items": [
    { "type": "key", "id": "song-1", "audio": "audio/song1.mp3", "key": "C 大调" },
    { "type": "tempo", "id": "song-1", "audio": "audio/song1.mp3", "bpm": 120 },
    { "type": "noise", "id": "noise-1", "audio": "audio/noise1.wav", "noise": true },
    { "type": "polyphony", "id": "mix-1", "audio": "audio/mix1.mp3", "polyphonic": true },
    { "type": "instrument", "id": "piano-1", "audio": "audio/piano.mp3", "instrument": "钢琴" },
    { "type": "pitch", "id": "melody-1", "audio": "audio/melody.wav",
      "notes": [{ "start": 0, "end": 1, "midi": 60 }] },
    { "type": "lyrics", "id": "song-1", "audio": "audio/song1.mp3",
      "reference": "人工校对后的歌词文本", "language": "zh" }
  ]
}
```

- 音高/调性/BPM/噪声/复调条目走本地 DSP 内核；`instrument` 条目必须走**生产 AST/Demucs 路径**（通过 8790 `/instruments` 分轨+分类，`source` 为 `ast` 才计入精度）；若服务不可用回退成启发式，该条会被跳过或整组标为 skipped，**不会把启发式分数冒充生产准确率**。
- `lyrics` 条目把音频发给 ASR 服务（默认 `http://127.0.0.1:8790/transcribe`，可用 `--asr-url` 或清单里的 `asrUrl` 改），与 `reference` 比较输出 **CER**（去标点/空白/大小写后的字符编辑距离 ÷ 参考字符数，中文主指标）与 **WER**（仅对空格分词语言如英文计算；中文等多字语言不按空格切词，`wer` 为 `null` 并注明看 CER），并给出 micro/macro CER 与逐条明细。
- 调性条目也支持 `"tonic": "C", "mode": "major|minor"`；歌词条目可选 `speech: true` / `demucs: false` 控制 ASR 路径；不存在的可选字段不会静默造数，缺少参考文本的条目会被跳过。
- 指标实现与测试见 `eval/core.mjs`、`eval/run.mjs`、`tests/eval-core.test.mjs`；`npm test` 会一并跑指标单测。

## 版本

当前仓库版本 **0.11.1**，见根目录 `VERSION`。

- `package.json`（分析内核）：0.11.1
- `integrations/server/package.json`：0.11.1
- `integrations/asr`：0.11.1
- Koishi / Discord / Telegram / WeChat 适配器：0.11.1
- Mirai 插件描述：0.11.1
- `integrations/deepseek-harness`：0.11.1
- `integrations/deepseek-harness/plugin`（插件壳 `@local/ai-hear-mcp`）：0.11.1
- `integrations/deepseek-harness/speech`（语音 Provider `@local/ai-hear-speech`）：0.11.1
- `integrations/workbuddy`：0.11.1
- `trae-plugin`：0.11.1
- `manifest.json` / `AGENTS.md`：0.11.1

## 已知限制

- 情感推断是基于声学特征的启发式结果，不代表听众的真实感受。
- 乐器推测同样基于频谱与节奏统计，复音混音下只能给出“更像哪类乐器”的粗略判断，置信度仅供参考。
- 复音音乐的音高结果是“主导基频”，不是分声部转谱。
- LRC 对齐是逐句时间窗对齐，不是逐字强制对齐。
- SILK 头不携带采样率，默认 24000Hz；特殊样本需要手动指定。
- 分析服务是单进程同步计算，个人 bot 够用；高并发建议多实例或加队列。
- **多语言歌词只支持单语言解码**：ASR 用开头几十秒定一个语言，整首按它解。歌里混用两种语言时，另一种语言能出来一部分（模型对熟悉片段会照记忆输出），但质量参差、且不会告诉你哪句不可信；如果开头是外语，整首可能被带偏（中文说唱被当英文解就是这类）。有 LRC、人工字幕轨或简介歌词时不受影响，因为取词不走 ASR。需要强制语言就用 `WHISPER_LANGUAGE=zh`。
- **说唱 / 念白目前不支持声部判定**：音高稳定段占比低于一半时会判成 `style: "说唱/念白"`，此时声部输出“中性/未定”、不出音区时间线，因为音高轨迹由辅音和鼓点串音主导，按音区判声部必然错（实测把一首男声说唱读成偏女声，音区下限被抬高了一个八度）。同样是这类素材，ASR 识别率也很低：快速中英文说唱几乎每句都会被标（?）。
- 视频支持**直链**与**平台页面**（B站/YouTube/抖音等，需要 yt-dlp，且受站点登录态与地区限制）；硬字幕（烧在画面里的字）不做 OCR，取词只到人工字幕轨、简介歌词和 ASR 为止。大视频建议先 `ffmpeg -i in.mp4 -vn -ac 1 -ar 44100 out.wav` 再分析。
- 分析服务和 ASR 服务的媒体上限都是 40MB；视频通常远大于音频，超出时先提取音轨。
- 服务默认只监听 `127.0.0.1`。如果要暴露到公网，请加认证、限流和反向代理。
- Mirai / ZeroBot 适配器在本机没有对应构建环境，未做实际编译验证；构建时如遇 SDK 版本差异，按错误提示微调依赖版本。

## License

MIT

