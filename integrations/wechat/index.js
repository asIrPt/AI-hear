/**
 * 微信（Wechaty）适配：分析语音/音频/视频的调性、旋律、和声、节奏与情感。
 *
 * 前置：
 *   npm install
 *   安装并配置一个 Wechaty puppet（如 wechaty-puppet-wechat4u），
 *   并通过 WECHATY_PUPPET 环境变量指定。
 *   启动 integrations/server 的 HTTP 服务。
 *
 * 环境变量：
 *   MUSIC_ANALYZER_URL   默认 http://127.0.0.1:8787/analyze
 *   WECHAT_AUTO_VOICE    默认 true，是否自动分析所有语音消息
 *
 * 用法：
 *   直接发送语音（自动分析）
 *   或发送「/hear <音频/视频URL>」（别名「听歌 <URL>」）
 *
 * 注意：微信语音常见 SILK 格式，服务端需要能处理（ffmpeg 通常需额外转换）。
 */
import * as wechaty from 'wechaty';
import qrcodeTerminal from 'qrcode-terminal';

const { WechatyBuilder, ScanStatus } = wechaty;
const MessageType = wechaty.MessageType || { Audio: 2, Attachment: 1, Video: 6 };

const ENDPOINT = process.env.MUSIC_ANALYZER_URL || 'http://127.0.0.1:8787/analyze';
const AUTO_VOICE = (process.env.WECHAT_AUTO_VOICE || 'true').toLowerCase() !== 'false';
const MEDIA_EXT = /\.(mp3|wav|flac|m4a|ogg|oga|opus|aac|amr|silk|slk|mp4|m4v|mov|mkv|webm|avi|flv|ts|3gp)$/i;

const bot = WechatyBuilder.build({
  name: 'ai-hear',
  puppet: process.env.WECHATY_PUPPET || undefined,
});

bot.on('scan', (qrcode, status) => {
  if (status === ScanStatus.Waiting || status === ScanStatus.Timeout) {
    qrcodeTerminal.generate(qrcode, { small: true });
    console.log(`扫码登录：https://wechaty.js.org/qrcode/${encodeURIComponent(qrcode)}`);
  }
});

bot.on('login', (user) => {
  console.log(`微信机器人已登录：${user}`);
});

bot.on('message', async (msg) => {
  if (msg.self()) return;

  const text = (msg.text() || '').trim();
  const urlMatch = /^(?:\/hear|听歌)\s+(https?:\/\/\S+)/i.exec(text);

  try {
    if (urlMatch) {
      // 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），不能直接当音频下载
      const data = await analyze({ url: urlMatch[1], asr: true });
      await msg.say((data.text || '分析完成').slice(0, 1500));
      return;
    }

    const audio = await pickMedia(msg);
    if (!audio) return;
    if (msg.type() === MessageType.Audio && !AUTO_VOICE) return;

    const buffer = await audio.fileBox.toBuffer();
    const data = await analyze({
      audioBase64: buffer.toString('base64'),
      filename: audio.filename,
      asr: true,
    });
    await msg.say((data.text || '分析完成').slice(0, 1500));
  } catch (err) {
    await msg.say(`分析失败：${(err && err.message) || err}`);
  }
});

async function pickMedia(msg) {
  const type = msg.type();
  if (type !== MessageType.Audio && type !== MessageType.Attachment && type !== MessageType.Video) {
    return null;
  }

  const fileBox = await msg.toFileBox();
  const name = fileBox.name || '';

  if (type === MessageType.Audio) {
    return { fileBox, filename: name || 'voice.silk' };
  }
  if (type === MessageType.Video) {
    return { fileBox, filename: name || 'video.mp4' };
  }
  if (MEDIA_EXT.test(name)) {
    return { fileBox, filename: name };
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

bot.start().catch((err) => {
  console.error('微信机器人启动失败：', err);
  process.exit(1);
});
