---
name: "ai-hear"
description: "Analyze local music/audio files for key, melody, harmony, timbre, rhythm, dynamics, emotion and LRC lyric alignment. Use when the user asks to analyze, understand or describe a song or audio file."
---

# AI Hear

Use this skill when the user wants the AI to “listen to” or analyze a local audio file.

## Tools

The plugin exposes an MCP server named `ai-hear`. Tool names may be prefixed by Trae, for example:

- `ai-hear_analyze_music`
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

Supported formats: WAV and SILK work without ffmpeg; MP3 / OGG / FLAC / M4A / AMR need ffmpeg installed on the machine.

Without an LRC, the server first searches online lyric libraries by title/artist (LRCLIB, then NetEase Cloud Music for Chinese tracks). If found, the lyrics are exact and already timed; otherwise it falls back to local ASR. Only the title and artist are sent online, never the audio. Set `LYRICS_LOOKUP=0` to disable.

If the local ASR service is not running, analysis still succeeds but `lyrics` is empty and `asr.error` explains why. ASR text may contain errors, especially on singing; low-confidence lines end with `（?）`.

### `music_analyzer_health`

Returns version, ffmpeg availability and Node version. Call this first if analysis fails.

## Workflow

1. Resolve the audio file to an absolute path.
2. If a `.lrc` file is available, pass it as `lrc_path`; otherwise leave `asr` at its default.
3. Call `analyze_music`.
4. Summarize the returned JSON for the user:
   - key and confidence
   - melody contour, range and intervals
   - chord progression / roman numerals
   - timbre labels and BPM
   - emotion dimensions and summary
   - lyric alignment if present (mark ASR text as tentative)

## Rules

- Never invent musical analysis results; always call the tool.
- Do not claim to hear audio that was not analyzed.
- If `ffmpeg` is false, only WAV/SILK are available; ask the user to install ffmpeg or convert the file.
- If `asr.error` is present, tell the user the ASR service is unavailable and present the music analysis without lyrics.
- ASR lyrics are approximate; do not present them as exact lyrics. Lines ending with `（?）` are low-confidence and should be flagged for proofreading.
- If `lyrics.source` is `lrclib` or `netease`, the lyrics come from an online lyrics library and are exact; timing is still estimated by alignment.
- Emotional labels are heuristic and should be presented as such.
- Do not send the user’s audio anywhere; analysis is local.
