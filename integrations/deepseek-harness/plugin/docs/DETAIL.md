# AI Hear 音乐分析

把 [ai-hear](https://github.com/asIrPt/AI-hear) 的 MCP 服务器注册到当前 profile 的
`dsh-mcp-manager`，让智能体能分析本地音频与视频。

## 新增内容

五个 MCP 工具，服务器名为 `ai-hear`：

| 工具 | 用途 |
|---|---|
| `analyze_music` | 分析单个文件：调性、旋律、和声、节奏、音色、乐器，可选人声分析与歌词对齐；`image: true` 额外返回频谱图（带时间/频率刻度与 dB 色标）、音高轨迹与钢琴卷帘三张图（`image_types` 可只选其中几张；后两张按主导基频估计，复调混音仅供参考） |
| `query_analysis` | 按秒取指定时间段的窗口、乐器、曲线与歌词；首次分析后缓存，后续查询不再重算 |
| `compare_tracks` | 比较两首曲子的测量量：谁在哪个时段占优、何时交接，带版本与 MDE，不产情感标签 |
| `embed_audio` | 把音频转成 768 维通用音频嵌入向量（AST 池化表示，L2 归一化），可接入模型/检索/聚类 |
| `audio_similarity` | 比较两段音频嵌入的余弦相似度（每侧 `file_path` 或 `url`） |
| `music_analyzer_health` | 返回分析服务版本与 ffmpeg 是否可用 |
| `music_analyzer_start` | 按端口拉起分析服务（默认 8787） |

## 依赖

- 一份 ai-hear 仓库。插件默认使用自身所在的仓库路径；用 `AI_HEAR_REPO` 指向别处。
- Node.js 18+，用于运行 `integrations/deepseek-harness/server.mjs`。
- 分析服务 `127.0.0.1:8787`；`analyze_music` 会按需自动拉起。
- 可选 ASR 服务 `127.0.0.1:8790`，提供歌词识别、人声分析和乐器时间线；没有它时这些部分为空或退化为启发式，整体分析仍会返回。

环境变量覆盖：`MUSIC_ANALYZER_URL`、`ASR_URL`。

## 开关

插件列表里的这一行就是开关。启用时注册服务器并暴露工具；关闭时卸载服务器并撤回工具，
进行中的调用会结束。切换 bundle 不需要重启应用。

## 限制

- 服务器使用 Host 的 `node`（来自 PATH）；没有 Node 的 Host 无法挂载。
- 分析在外部 ai-hear 服务里完成，因此受它自身的限制：乐器和人声模型需要 ASR 服务，
  歌词是听出来的而非校对过的，低置信度行会被标注。
- 插件不保存任何凭证，也不读取 API Key；ai-hear 全部使用本地模型。
