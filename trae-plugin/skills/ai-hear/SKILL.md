---
name: "ai-hear"
description: "Analyze local music/audio files for key, melody, harmony, timbre, rhythm, dynamics, emotion and LRC lyric alignment, and analyze speech prosody (rate, pauses, pitch movement, loudness, emphasis). Use when the user asks to analyze, understand or describe a song, audio file or voice recording."
---

# AI Hear

Use this skill when the user wants the AI to “listen to” or analyze a local audio file.

## Tools

The plugin exposes an MCP server named `ai-hear`. Tool names may be prefixed by Trae, for example:

- `ai-hear_analyze_music`
- `ai-hear_analyze_prosody`
- `ai-hear_embed_audio`
- `ai-hear_audio_similarity`
- `ai-hear_music_analyzer_health`

If the exact names differ, list the available tools first.

### `analyze_music`

Arguments:

- `file_path` (required): absolute path to the audio file.
- `lrc_path` (optional): absolute path to an LRC lyric file.
- `asr` (optional, default `true`): when no LRC is provided, use online lyrics lookup first, then the local ASR service.
- `asr_url` (optional): ASR service endpoint, default `http://127.0.0.1:8790/transcribe`.
- `title` / `artist` (optional): song metadata for lyrics lookup; if omitted, they are parsed from the filename.
- `detail` (optional, default `compact`): `compact` returns only the summary, global features and lyric timeline (token-efficient); `full` returns every field.
- `classical` (optional, default `false`): when `true` and lyrics come from ASR, ask a configured OpenAI-compatible LLM to conservatively correct classical-Chinese / ancient-prose homophone errors (requires `AI_HEAR_LLM_URL` / `AI_HEAR_LLM_API_KEY` / `AI_HEAR_LLM_MODEL`, or `DEEPSEEK_API_KEY` / `OPENAI_API_KEY`; skipped automatically when unconfigured).
- `image` (optional, default `false`): when `true`, also return three 1000×500 images — spectrogram (JPEG with time/frequency ticks and dB legend), pitch track (PNG) and piano roll (PNG); `image_types` (optional) selects a subset of `spectrogram` / `pitch` / `pianoRoll`. Pitch track and piano roll follow the dominant fundamental pitch only — treat them as approximate on dense/polyphonic mixes, not as a transcription.

Supported formats: WAV and SILK work without ffmpeg; MP3 / OGG / FLAC / M4A / AMR need ffmpeg installed on the machine.

Without an LRC, the server first searches online lyric libraries by title/artist (LRCLIB, then NetEase Cloud Music for Chinese tracks). If found, the lyrics are exact and already timed; otherwise it falls back to local ASR. Only the title and artist are sent online, never the audio. Set `LYRICS_LOOKUP=0` to disable.

If the local ASR service is not running, analysis still succeeds but `lyrics` is empty and `asr.error` explains why. ASR text may contain errors, especially on singing; low-confidence lines end with `（?）`.

### `analyze_prosody`

Analyze **how** a voice recording sounds (prosody), not what it says. Arguments:

- `file_path` (required): absolute path to the voice audio file.
- `asr` (optional, default `true`): run speech recognition only for word timestamps and character count (for speech rate / emphasis); the transcript itself is not returned.
- `asr_url` (optional): ASR service endpoint, default `http://127.0.0.1:8790/transcribe`.
- `classical` (optional, default `false`): when `true`, ask a configured OpenAI-compatible LLM to conservatively correct classical-Chinese homophone errors in the ASR segments; on success `prosody.text`, character count, speech rate and emphasized words are recomputed from the corrected text, and `correctedText` / `classicalCorrection` are returned (skipped automatically when no LLM is configured).
- `title` (optional): work title (e.g. 「岳阳楼记」) passed to the LLM as context when `classical` is `true`.

Use this for voice recordings, speech, or singing prosody (e.g. a saved recording path from voice input or a `.wav/.mp3/.m4a` file). It returns speech rate, pauses, pitch movement, loudness and emphasized words. If the ASR service is not running, it still returns the non-lexical prosody measurements.

Local voice input recordings are saved under `<repo>/.ai-hear/voice/voice-*.mp3` (the standalone `voice-input/` hotkey tool is not tied to Trae; its settings window chooses whether to insert `[语音转写]`, `[语气分析]` and `[录音已保存：<path>]` into the active window). When a user message contains `[录音已保存：<path>]`, that path is a real local recording you can pass to `analyze_prosody` or, if they were singing or playing music, to `analyze_music`.

### `embed_audio`

Turn an audio/video file or URL into a 768-dim L2-normalized general audio embedding (AST AudioSet pooled representation) for retrieval, clustering or feeding downstream models. Arguments: `file_path` or `url` (one of them). Requires the local ASR service on port 8790 with the AST model loaded; returns `model`, `dim`, `embedding`, `durationSec`, `windows`, `note`. It is a general acoustic-semantic embedding — not a speaker voiceprint and not human-labelled semantic tags.

### `audio_similarity`

Compare two audio clips by cosine similarity of their general audio embeddings (`-1..1`, 1 = identical). Arguments: `a_file_path` / `a_url` and `b_file_path` / `b_url` (one per side). Returns `similarity`, `distance`, `model`, `dim`, `a`, `b`. Use for finding similar clips/covers/material; not a substitute for `analyze_music` or structural comparison.

### `music_analyzer_health`

Returns version, ffmpeg availability and Node version. Call this first if analysis fails.

## Workflow

1. Resolve the audio or voice file to an absolute path.
2. For music: if a `.lrc` file is available, pass it as `lrc_path`; otherwise leave `asr` at its default, then call `analyze_music`.
3. For speech / voice recordings / voice input recordings: call `analyze_prosody` with the recording path. If the user message already contains `[语气分析]` and `[录音已保存：<path>]` (local voice input), you can answer from it directly, or call `analyze_prosody` on the saved path for a deeper look; if they were singing or playing music, call `analyze_music` on that path.
4. Reply with **feelings only**:
   - talk about what you hear: mood, atmosphere, energy, motion, images, style and structure;
   - do **not** paste JSON, field names, window arrays, or report key/BPM/percentages/dB/seconds/confidence numbers; keep measurements in mind only to support your feelings;
   - only if the user explicitly asks for technical details, give a few necessary conclusions without dumping structured data.

## Rules

- Never invent analysis results; always call the tool.
- Do not claim to hear audio that was not analyzed.
- **只发感觉，不发数据**：不要主动输出测量数字或结构化数据；把数据留在心里，把感受说出来。
- If `ffmpeg` is false, only WAV/SILK are available; ask the user to install ffmpeg or convert the file.
- If `asr.error` is present, tell the user the ASR service is unavailable and present the music analysis without lyrics.
- ASR lyrics are approximate; do not present them as exact lyrics. Lines ending with `（?）` are low-confidence and should be flagged for proofreading.
- If `lyrics.source` is `lrclib`, `netease` or `qq`, the lyrics come from an online lyrics library and are exact; timing is still estimated by alignment.
- Emotional labels are heuristic and should be presented as such.
- Do not send the user’s audio anywhere; analysis is local.
- Remember: **这不是工作，就是一个享受的过程** — relax, stay curious, and share the listening experience.
