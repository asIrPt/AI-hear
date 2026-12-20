/**
 * Yunzai-Bot / Miao-Yunzai 插件：分析语音/音频/视频。
 *
 * 安装：把本文件放到 Yunzai 的 plugins 目录下（例如 plugins/ai-hear/ai-hear.js）。
 * 前置：启动 integrations/server 的 HTTP 服务。
 *
 * 指令：
 *   /hear              （附带语音/音频/视频；别名 /听歌、#听歌）
 *   /hear <音频/视频直链>
 */
import plugin from '../../lib/plugins/plugin.js';

const ENDPOINT = process.env.MUSIC_ANALYZER_URL || 'http://127.0.0.1:8787/analyze';

function filenameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || 'audio.mp3';
  } catch {
    return 'audio.mp3';
  }
}

function findAudioUrl(e, text) {
  const direct = (text || '').match(/https?:\/\/\S+/i);
  if (direct) return { url: direct[0], link: true };

  const msg = e.msg || '';
  const cq = /\[CQ:(?:record|audio|video|file)[^\]]*?(?:url|file)=([^,\]]+)/i.exec(msg);
  if (cq && /^https?:\/\//i.test(cq[1])) return { url: cq[1], link: false };

  if (e.video && e.video.url) return { url: e.video.url, link: false };
  if (e.file && e.file.url) return { url: e.file.url, link: false };
  if (e.audio && e.audio.url) return { url: e.audio.url, link: false };
  return null;
}

async function download(url) {
  if (typeof fetch !== 'function') throw new Error('当前 Node 版本不支持 fetch，请升级到 Node 18+');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载音频失败：HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function analyze(payload) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!data.ok) throw new Error(data.error || '分析服务返回异常');
  return data.text;
}

export class AiHear extends plugin {
  constructor() {
    super({
      name: '听歌分析',
      dsc: '分析音频/视频的调性、旋律、和声、节奏与情感',
      event: 'message',
      priority: 5000,
      rule: [{ reg: '^[/#]?(?:hear|听歌)(?:\\s|$)', fnc: 'handle' }],
    });
  }

  async handle() {
    const text = (this.e.msg || '').replace(/^[/#]?(?:hear|听歌)\s*/i, '').trim();
    const audio = findAudioUrl(this.e, text);

    if (!audio) {
      return this.reply('请发送语音/音频/视频，或使用「/hear <音频/视频链接>」');
    }

    try {
      // 用户发的链接交给服务端解析（B站/YouTube 等需要 yt-dlp），附件才由 bot 自己下载
      const payload = audio.link
        ? { url: audio.url, asr: true }
        : {
            audioBase64: (await download(audio.url)).toString('base64'),
            filename: filenameFromUrl(audio.url),
            asr: true,
          };
      const textResult = await analyze(payload);
      return this.reply(textResult);
    } catch (err) {
      logger.error(`[ai-hear] ${err && err.message ? err.message : err}`);
      return this.reply(`分析失败：${(err && err.message) || err}`);
    }
  }
}
