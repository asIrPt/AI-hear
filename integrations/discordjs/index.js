/**
 * Discord.js 适配：分析语音/音频/视频的调性、旋律、和声、节奏与情感。
 *
 * 前置：启动 integrations/server 的 HTTP 服务。
 * 环境变量：
 *   DISCORD_TOKEN        必填
 *   MUSIC_ANALYZER_URL   默认 http://127.0.0.1:8787/analyze
 *   AI_HEAR_PREFIX       默认 "!hear"（同时始终接受别名 "!听歌"；可用逗号分隔多个）
 *
 * 指令：
 *   /hear link:<音频/视频链接>  或 /hear audio:<附件>   （Discord 斜杠指令）
 *   !hear [链接] / !听歌 [链接]                       （前缀指令，可回复带音频的消息）
 *
 * 注意：需要在 Discord Developer Portal 开启 Message Content Intent。
 */
import { Client, GatewayIntentBits, Events, ApplicationCommandOptionType, MessageFlags } from 'discord.js';

const TOKEN = process.env.DISCORD_TOKEN;
const ENDPOINT = process.env.MUSIC_ANALYZER_URL || 'http://127.0.0.1:8787/analyze';
const PREFIXES = (() => {
  const raw = String(process.env.AI_HEAR_PREFIX || '!hear')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...raw, '!hear', '!听歌'])].sort((a, b) => b.length - a.length);
})();
const MEDIA_EXT = /\.(mp3|wav|flac|m4a|ogg|oga|opus|aac|amr|silk|mp4|m4v|mov|mkv|webm|avi|flv|ts|3gp)$/i;
const COMMAND_DEF = {
  name: 'hear',
  description: '分析音频/视频的调性、旋律、和声、节奏与情感',
  options: [
    { type: ApplicationCommandOptionType.String, name: 'link', description: '音频/视频直链（可选）', required: false },
    { type: ApplicationCommandOptionType.Attachment, name: 'audio', description: '音频/视频附件（可选）', required: false },
  ],
};

if (!TOKEN) {
  console.error('缺少 DISCORD_TOKEN');
  process.exit(1);
}

function filenameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || 'audio.mp3';
  } catch {
    return 'audio.mp3';
  }
}

function pickAudio(message) {
  for (const attachment of message.attachments.values()) {
    const type = attachment.contentType || '';
    const name = attachment.name || '';
    if (type.startsWith('audio/') || type.startsWith('video/') || MEDIA_EXT.test(name)) {
      return { url: attachment.url, filename: name || 'audio.mp3' };
    }
  }
  return null;
}

function pickAttachment(attachment) {
  if (!attachment) return null;
  const type = attachment.contentType || '';
  const name = attachment.name || '';
  if (type.startsWith('audio/') || type.startsWith('video/') || MEDIA_EXT.test(name)) {
    return { url: attachment.url, filename: name || 'audio.mp3' };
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

async function analyzeAudio(audio) {
  // 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），附件才由 bot 自己下载
  let payload;
  if (audio.link) {
    payload = { url: audio.url, asr: true };
  } else {
    const response = await fetch(audio.url);
    if (!response.ok) throw new Error(`下载音频失败：HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    payload = { audioBase64: buffer.toString('base64'), filename: audio.filename, asr: true };
  }
  const data = await analyze(payload);
  return data.text || '分析完成';
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`ai-hear bot logged in as ${c.user.tag}`);
  try {
    await c.application.commands.create(COMMAND_DEF);
    console.log('已注册斜杠指令 /hear');
  } catch (err) {
    console.error('注册全局 /hear 失败:', (err && err.message) || err);
  }
  // 同时给已加入的服务器注册一份，斜杠指令可立即生效
  for (const guild of c.guilds.cache.values()) {
    try {
      await guild.commands.create(COMMAND_DEF);
    } catch (err) {
      console.warn(`在服务器 ${guild.id} 注册 /hear 失败:`, (err && err.message) || err);
    }
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'hear') return;

  const link = interaction.options.getString('link');
  const urlMatch = link ? /https?:\/\/\S+/.exec(link) : null;
  const audio = urlMatch
    ? { url: urlMatch[0], filename: filenameFromUrl(urlMatch[0]), link: true }
    : pickAttachment(interaction.options.getAttachment('audio'));

  if (!audio) {
    await interaction
      .reply({
        content: '请提供音频/视频附件或链接，例如：/hear link:<音频/视频链接>',
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => {});
    return;
  }

  await interaction.deferReply();
  try {
    const text = await analyzeAudio(audio);
    await interaction.editReply({ content: text.slice(0, 1900) });
  } catch (err) {
    await interaction.editReply({ content: `分析失败：${(err && err.message) || err}` });
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const content = (message.content || '').trim();
  const prefix = PREFIXES.find((p) => content === p || content.startsWith(`${p} `));
  if (!prefix) return;

  const arg = content.slice(prefix.length).trim();
  const urlMatch = /https?:\/\/\S+/.exec(arg);
  let audio = urlMatch
    ? { url: urlMatch[0], filename: filenameFromUrl(urlMatch[0]), link: true }
    : pickAudio(message);

  // 支持回复一条带音频的消息后发送指令
  if (!audio && message.reference) {
    try {
      const referenced = await message.fetchReference();
      audio = pickAudio(referenced);
    } catch {
      // 原消息可能已被删除，忽略
    }
  }

  if (!audio) {
    await message.reply({
      content: `请附带音频/视频文件，或回复一条音频/视频，或使用 /hear link:<音频/视频链接>（前缀 ${prefix} 同样可用）`,
      allowedMentions: { repliedUser: false },
    });
    return;
  }

  try {
    const text = await analyzeAudio(audio);
    await message.reply({
      content: text.slice(0, 1900),
      allowedMentions: { repliedUser: false },
    });
  } catch (err) {
    await message.reply({
      content: `分析失败：${(err && err.message) || err}`,
      allowedMentions: { repliedUser: false },
    });
  }
});

client.login(TOKEN);
