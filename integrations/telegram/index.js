/**
 * Telegram（grammY）适配：分析语音/音频/视频的调性、旋律、和声、节奏与情感。
 *
 * 前置：启动 integrations/server 的 HTTP 服务。
 * 环境变量：
 *   TELEGRAM_BOT_TOKEN   必填
 *   MUSIC_ANALYZER_URL   默认 http://127.0.0.1:8787/analyze
 *
 * 用法：
 *   /hear                 （回复一条语音/音频/视频）
 *   听歌 <音频/视频URL>
 *   发送语音/音频/视频并附带说明「听歌」
 */
import { Bot } from 'grammy';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ENDPOINT = process.env.MUSIC_ANALYZER_URL || 'http://127.0.0.1:8787/analyze';
const MEDIA_EXT = /\.(mp3|wav|flac|m4a|ogg|oga|opus|aac|amr|silk|mp4|m4v|mov|mkv|webm|avi|flv|ts|3gp)$/i;

if (!TOKEN) {
  console.error('缺少 TELEGRAM_BOT_TOKEN');
  process.exit(1);
}

function filenameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || 'audio.mp3';
  } catch {
    return 'audio.mp3';
  }
}

function pickMedia(message) {
  if (!message) return null;
  if (message.voice) return { fileId: message.voice.file_id, filename: 'voice.ogg' };
  if (message.audio) {
    return { fileId: message.audio.file_id, filename: message.audio.file_name || 'audio.mp3' };
  }
  if (message.video) {
    return { fileId: message.video.file_id, filename: message.video.file_name || 'video.mp4' };
  }
  if (message.document) {
    const name = message.document.file_name || '';
    const mime = message.document.mime_type || '';
    if (mime.startsWith('audio/') || mime.startsWith('video/') || MEDIA_EXT.test(name)) {
      return { fileId: message.document.file_id, filename: name || 'audio.mp3' };
    }
  }
  return null;
}

async function analyze(payload) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!data.ok) throw new Error(data.error || '分析服务返回异常');
  return data;
}

const bot = new Bot(TOKEN);

async function handle(ctx, arg) {
  const urlMatch = /https?:\/\/\S+/.exec(arg || '');
  let media = null;

  if (!urlMatch) {
    media = pickMedia(ctx.message?.reply_to_message) || pickMedia(ctx.message);
    if (!media) {
      return ctx.reply('请发送语音/音频/视频，或用 /hear 回复一条语音，也可以 /hear <音频/视频链接>');
    }
  }

  try {
    let payload;

    if (urlMatch) {
      // 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），不能直接当音频下载
      payload = { url: urlMatch[0], asr: true };
    } else {
      const file = await ctx.api.getFile(media.fileId);
      const response = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`);
      if (!response.ok) throw new Error(`下载音频失败：HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      payload = { audioBase64: buffer.toString('base64'), filename: media.filename, asr: true };
    }

    const data = await analyze(payload);
    await ctx.reply((data.text || '分析完成').slice(0, 4000));
  } catch (err) {
    await ctx.reply(`分析失败：${(err && err.message) || err}`);
  }
}

bot.command('hear', (ctx) => handle(ctx, ctx.match));
bot.hears(/^听歌(?:\s+(.+))?$/, (ctx) => handle(ctx, ctx.match ? ctx.match[1] : ''));
bot.catch((err) => console.error('bot error:', err));

bot.start();
