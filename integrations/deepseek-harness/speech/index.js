/**
 * AI Hear 语音识别 Provider（DeepSeek Harness Host 插件）。
 *
 * 把 DSH 语音输入录下的 16 kHz 单声道 PCM16 WAV 转发给本机 ai-hear 分析服务
 * 的 POST /prosody，把「转写文本」和「语气分析」一起作为 text 返回：
 * 语音输入经过它，智能体除了听到「说了什么」，还能看到「怎么说的」
 * （语速、停顿、音高起伏、音量变化、重音词）。
 *
 * 同时把录音存到磁盘（默认 <仓库>/.ai-hear/voice/voice-*.mp3，用 ffmpeg 转码；
 * 没有 ffmpeg 时保留 WAV），并在返回的 text 末尾附上文件路径——这样直接对着
 * 语音输入唱歌也能拿到音频文件，再交给 analyze_music 做音乐分析。
 *
 * 注意：DSH 语音输入传给 Provider 的音频固定是 16 kHz 单声道 PCM16 WAV，
 * 存成 MP3 只是换容器，不会多出高频或立体声信息。
 *
 * 不提供 preparation：服务随时可用，不下载模型，不需要准备步骤。
 */
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'ai-hear-speech';

/** 等 speechToText 服务就绪后这一行才会挂载。 */
export const inject = ['speechToText'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8787/prosody';
const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_SAVE_DIR = path.join(REPO_ROOT, '.ai-hear', 'voice');
const DEFAULT_MP3_BITRATE = '64k';

function abortReason(signal, fallback) {
  if (signal && signal.aborted && signal.reason !== undefined) return signal.reason;
  return fallback;
}

function recordingBaseName(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `voice-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const bin = process.env.FFMPEG_PATH || 'ffmpeg';
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString();
    });
    child.on('error', (err) => done(reject, err));
    child.on('close', (code) => {
      if (code === 0) done(resolve);
      else done(reject, new Error(`ffmpeg 退出码 ${code}${stderr ? `：${stderr.trim().split('\n').pop()}` : ''}`));
    });
  });
}

/** 把 DSH 的 WAV 录音落盘并尽量转成 MP3；ffmpeg 不可用时保留 WAV。 */
async function saveRecording(audio, saveDir, bitrate) {
  await fs.mkdir(saveDir, { recursive: true });
  const base = recordingBaseName();
  const wavPath = path.join(saveDir, `${base}.wav`);
  const mp3Path = path.join(saveDir, `${base}.mp3`);
  const tmpWav = path.join(saveDir, `.${base}.wav`);
  await fs.writeFile(tmpWav, audio);
  try {
    await runFfmpeg([
      '-y',
      '-loglevel',
      'error',
      '-i',
      tmpWav,
      '-codec:a',
      'libmp3lame',
      '-b:a',
      bitrate,
      mp3Path,
    ]);
    await fs.unlink(tmpWav).catch(() => {});
    return { path: mp3Path, format: 'mp3' };
  } catch (err) {
    try {
      await fs.rename(tmpWav, wavPath);
    } catch {
      await fs.copyFile(tmpWav, wavPath).catch(() => {});
      await fs.unlink(tmpWav).catch(() => {});
    }
    return { path: wavPath, format: 'wav', error: err && err.message ? err.message : String(err) };
  }
}

function savedNote(saved) {
  if (!saved || !saved.path) return '';
  if (saved.format === 'mp3') return `[录音已保存：${saved.path}]`;
  return `[录音已保存：${saved.path}（未转成 MP3：${saved.error || 'ffmpeg 不可用'}）]`;
}

async function transcribeWithProsody(endpoint, input, signal, timeoutMs, appendProsody) {
  if (signal && signal.aborted) throw abortReason(signal, new Error('已取消'));

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(abortReason(signal, new Error('已取消')));
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`ai-hear 语气分析超时（${Math.round(timeoutMs / 1000)} 秒）`));
  }, timeoutMs);

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        audioBase64: Buffer.from(input.audio).toString('base64'),
        filename: 'voice.wav',
        asr: true,
        language: input.language || 'auto',
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (signal && signal.aborted) throw abortReason(signal, err);
    if (timedOut) throw controller.signal.reason ?? err;
    const code = err && err.cause && err.cause.code ? err.cause.code : null;
    const reason = code || (err && err.message ? err.message : String(err));
    throw new Error(`ai-hear 分析服务不可用（${endpoint}）：${reason}；请确认 8787 服务已启动`);
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    if (signal && signal.aborted) throw abortReason(signal, err);
    if (timedOut) throw controller.signal.reason ?? err;
    throw new Error(`ai-hear 返回了无法解析的响应（HTTP ${response.status}）`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  if (!response.ok || !data || data.ok === false) {
    const detail = data && data.error ? data.error : `HTTP ${response.status}`;
    throw new Error(`ai-hear 语气分析失败：${detail}`);
  }

  const transcript = ((data.asr && data.asr.text) || '').trim();
  if (!transcript) {
    if (data.asr && data.asr.error) throw new Error(`ai-hear 语音识别失败：${data.asr.error}`);
    return '';
  }

  const prosody = typeof data.text === 'string' ? data.text.trim() : '';
  if (!appendProsody || !prosody) return transcript;
  return `${transcript}\n\n[语气分析]\n${prosody}`;
}

export function apply(ctx, config = {}) {
  const endpoint = String(config.endpoint || process.env.AI_HEAR_PROSODY_URL || DEFAULT_ENDPOINT).replace(/\/$/, '');
  const providerId = config.providerId || 'ai-hear';
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const appendProsody = config.appendProsody !== false;
  const save = config.save !== false;
  const saveDir = path.resolve(config.saveDir || process.env.AI_HEAR_VOICE_DIR || DEFAULT_SAVE_DIR);
  const mp3Bitrate = config.mp3Bitrate || DEFAULT_MP3_BITRATE;
  const languages = Array.isArray(config.languages) && config.languages.length ? config.languages : ['auto', 'zh', 'en'];

  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info: {
        id: providerId,
        name: config.name || 'AI Hear (8787)',
        location: 'host-local',
        languages,
      },
      transcribe: async (input, signal) => {
        const startedAt = Date.now();
        if (signal && signal.aborted) throw abortReason(signal, new Error('已取消'));

        let saved = null;
        if (save) {
          try {
            saved = await saveRecording(input.audio, saveDir, mp3Bitrate);
          } catch (err) {
            saved = { error: err && err.message ? err.message : String(err) };
          }
        }

        let text;
        try {
          text = await transcribeWithProsody(endpoint, input, signal, timeoutMs, appendProsody);
        } catch (err) {
          const note = savedNote(saved);
          if (note) throw new Error(`${err && err.message ? err.message : String(err)}；${note}`);
          throw err;
        }

        const note = savedNote(saved);
        if (note) text = text ? `${text}\n\n${note}` : note;
        return {
          text,
          audioSeconds: input.audio.length / 32000,
          inferenceSeconds: (Date.now() - startedAt) / 1000,
        };
      },
    });
    return () => unregister();
  });
}
