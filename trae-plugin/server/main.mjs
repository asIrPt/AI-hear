/**
 * 极简 MCP stdio server（无第三方依赖），供 Trae 插件直接调用。
 * 只实现 Tools：initialize / tools/list / tools/call / ping。
 */
import { analyzeMusic, analyzeProsody, healthInfo, embedAudio, compareAudioSimilarity } from './analyzer.mjs';

const VERSION = '0.11.3';

const TOOLS = [
  {
    name: 'analyze_music',
    title: '分析声音/音频',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '分析音频/视频的调性、旋律、和声、节奏、音色与情感；可选传入 LRC 歌词做逐句对齐。没有 LRC 时先查在线歌词库，再看视频简介里有没有贴歌词，最后才用本地 ASR 自动识别并配时间轴。支持 WAV、SILK、MP3、OGG、FLAC 以及 MP4/MOV/MKV/WEBM 等视频容器（自动抽音轨）。传 file_path 分析本地文件，传 url 让插件自己抓（直链，或 B站/YouTube/抖音等页面，页面需要 yt-dlp）。可选 classical:true 对 ASR 识别出的文言文/古诗文做 LLM 纠错（需配置 LLM 环境变量，未配置时自动跳过）。可选 image:true 额外返回频谱图、音高轨迹、钢琴卷帘三张图（可用 image_types 只选其中几张）。返回的是测量数据，只用来帮你形成听感与判断：回复用户时只发感觉，不要发数据、数字或复述字段。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: '音频/视频文件的绝对路径，例如 D:/music/song.mp3；与 url 二选一',
        },
        url: {
          type: 'string',
          description: '媒体直链或平台页面链接（B站 / YouTube / 抖音等），抓取后分析；与 file_path 二选一',
        },
        lrc_path: {
          type: 'string',
          description: '可选，LRC 歌词文件的绝对路径',
        },
        asr: {
          type: 'boolean',
          description: '没有 LRC 时是否调用本地 ASR 识别歌词，默认 true',
        },
        asr_url: {
          type: 'string',
          description: '可选，ASR 服务地址，默认 http://127.0.0.1:8790/transcribe',
        },
        vocal: {
          type: 'boolean',
          description: '是否分离人声并单独分析音域/颤音/气声，默认 false（需要 ASR 服务，较慢）',
        },
        vocal_source: {
          type: 'string',
          enum: ['auto', 'mix', 'original'],
          description: '人声来源：auto（默认，Demucs 分离人声轨）/ mix（强制 Demucs 分离）/ original（直接用原音频）',
        },
        title: {
          type: 'string',
          description: '可选，歌名；用于在线歌词库匹配，不填则从文件名解析',
        },
        artist: {
          type: 'string',
          description: '可选，歌手；用于在线歌词库匹配，不填则从文件名解析',
        },
        detail: {
          type: 'string',
          enum: ['compact', 'full'],
          description: '返回详细程度：compact（默认，省 token）或 full',
        },
        classical: {
          type: 'boolean',
          description:
            '可选，是否对 ASR 识别出的文言文/古诗文做 LLM 纠错（默认 false；需要配置 AI_HEAR_LLM_URL / AI_HEAR_LLM_API_KEY / AI_HEAR_LLM_MODEL，或 DEEPSEEK_API_KEY / OPENAI_API_KEY；未配置时自动跳过）',
        },
        image: {
          type: 'boolean',
          description:
            '可选，是否额外返回三张 1000×500 图：频谱图（JPEG，带时间/频率刻度与 dB 色标）、音高轨迹（PNG）、钢琴卷帘（PNG），默认 false；后两张追踪主导基频，复调/大编制混音下仅供参考，不是逐音转谱',
        },
        image_types: {
          type: 'array',
          items: { type: 'string', enum: ['spectrogram', 'pitch', 'pianoRoll'] },
          description: '可选，配合 image:true 指定只返回哪几张图，默认全部三张',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'analyze_prosody',
    title: '分析语音语气',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '分析一段语音的语气（语速、停顿、音高起伏、音量变化、重音词），不是转写它说了什么。ASR 只用于词级时间戳与字数，不返回转写全文。可选 classical:true 对 ASR 识别出的文言文/古诗文做 LLM 纠错（需配置 LLM 环境变量，未配置时自动跳过），此时会返回 correctedText 与 classicalCorrection，并按纠错后文本重算字数/语速/重音词；title 可传篇名作为上下文。测量数据只用来帮你感受语气，回复用户时只发感觉，不要贴数值或字段。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: '语音文件的绝对路径（wav/mp3/m4a/ogg 等）',
        },
        asr: {
          type: 'boolean',
          description: '是否同时跑语音识别拿词级时间戳，默认 true',
        },
        asr_url: {
          type: 'string',
          description: '可选，ASR 服务地址，默认 http://127.0.0.1:8790/transcribe',
        },
        language: {
          type: 'string',
          description: '可选，ASR 语言提示（zh / en 等），默认自动检测',
        },
        classical: {
          type: 'boolean',
          description:
            '可选，是否对 ASR 识别出的文言文/古诗文做 LLM 纠错（默认 false；需要配置 AI_HEAR_LLM_URL / AI_HEAR_LLM_API_KEY / AI_HEAR_LLM_MODEL，或 DEEPSEEK_API_KEY / OPENAI_API_KEY；未配置时自动跳过）',
        },
        title: {
          type: 'string',
          description: '可选，篇名/标题（例如「岳阳楼记」）；classical 纠错时作为上下文传给 LLM',
        },
      },
      required: ['file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'embed_audio',
    title: '提取音频嵌入向量',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '把一段音频转成通用音频嵌入向量（AST AudioSet 池化表示，768 维、L2 归一化），可直接喂给下游模型做检索、聚类或相似度计算；返回 embedding 数组与模型、维度、时长、窗口数等元信息。向量描述的是声学语义，不是声纹，也不等同于人工语义标签。需要本机 ASR 服务 8790 已启动并加载 AST 模型。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: '音频/视频文件的绝对路径；与 url 二选一',
        },
        url: {
          type: 'string',
          description: '媒体直链或平台页面链接；与 file_path 二选一',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audio_similarity',
    title: '比较音频相似度',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      '比较两段音频的通用音频嵌入余弦相似度（-1~1，越接近 1 越相似；同一段音频应接近 1，重编码/剪辑/混音版本通常会低一些）。每侧传 file_path 或 url；适用于找相似片段、翻唱或同一素材，不等同于音乐构念比较（analyze_music）。',
    inputSchema: {
      type: 'object',
      properties: {
        a_file_path: { type: 'string', description: '第一段音频/视频的绝对路径；与 a_url 二选一' },
        a_url: { type: 'string', description: '第一段音频的直链或平台页面链接；与 a_file_path 二选一' },
        b_file_path: { type: 'string', description: '第二段音频/视频的绝对路径；与 b_url 二选一' },
        b_url: { type: 'string', description: '第二段音频的直链或平台页面链接；与 b_file_path 二选一' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'music_analyzer_health',
    title: '检查声音分析服务',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description: '检查声音分析能力是否可用，返回版本、ffmpeg 状态与 Node 版本。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function callTool(name, args) {
  if (name === 'music_analyzer_health') {
    return textResult(JSON.stringify(await healthInfo(), null, 2));
  }
  if (name === 'analyze_prosody') {
    try {
      const data = await analyzeProsody(
        args && args.file_path,
        args && args.asr,
        args && args.asr_url,
        args && args.language,
        args && args.classical,
        args && args.title,
      );
      const { text: _transcript, ...prosody } = data.prosody || {};
      if (data.classicalCorrection) {
        prosody.classicalCorrection = data.classicalCorrection;
        if (data.correctedText != null) prosody.correctedText = data.correctedText;
      }
      return textResult(`${data.text}\n\n${JSON.stringify(prosody)}`);
    } catch (err) {
      return errorResult(`分析失败：${err && err.message ? err.message : err}`);
    }
  }
  if (name === 'analyze_music') {
    try {
      const hasFile = Boolean(args && args.file_path);
      const hasUrl = Boolean(args && args.url);
      if (!hasFile && !hasUrl) return errorResult('需要 file_path 或 url（二选一）');
      if (hasFile && hasUrl) return errorResult('file_path 与 url 只能二选一');
      const data = await analyzeMusic(
        args && args.file_path,
        args && args.lrc_path,
        args && args.asr,
        args && args.asr_url,
        args && args.title,
        args && args.artist,
        args && args.detail,
        args && args.vocal,
        args && args.vocal_source,
        args && args.url,
        args && args.classical,
        args && args.image,
        args && args.image_types,
      );
      const content = [{ type: 'text', text: `${data.text}\n\n${JSON.stringify(data.result)}` }];
      if (Array.isArray(data.images) && data.images.length) {
        let caption = `附图（按顺序）：${data.images.map((item) => item.label).join('、')}`;
        const hasPitch = data.images.some((item) => item.kind === 'pitch' || item.kind === 'pianoRoll');
        if (hasPitch) {
          caption += '（音高轨迹与钢琴卷帘按主导基频估计，复调/大编制混音下仅供参考，不是逐音转谱';
          const quality = data.pitchQuality;
          if (quality && quality.level !== 'high') {
            const reason =
              Array.isArray(quality.reasons) && quality.reasons.length
                ? quality.reasons.join('、')
                : '置信度较低';
            caption += `；当前${reason}`;
          } else if (quality && quality.polyphonic) {
            caption += '；当前疑似偏复调/密集混音';
          }
          caption += '）';
        }
        content.push({ type: 'text', text: caption });
        for (const item of data.images) {
          content.push({
            type: 'image',
            data: item.base64,
            mimeType: item.mimeType || 'image/png',
          });
        }
      }
      if (data.imageErrors) {
        const labels = { spectrogram: '频谱图', pitch: '音高轨迹', pianoRoll: '钢琴卷帘' };
        for (const [kind, message] of Object.entries(data.imageErrors)) {
          content.push({ type: 'text', text: `${labels[kind] || kind}生成失败：${message}` });
        }
      }
      return { content };
    } catch (err) {
      return errorResult(`分析失败：${err && err.message ? err.message : err}`);
    }
  }
  if (name === 'embed_audio') {
    try {
      const data = await embedAudio(args && args.file_path, args && args.url);
      return textResult(JSON.stringify(data));
    } catch (err) {
      return errorResult(`音频嵌入失败：${err && err.message ? err.message : err}`);
    }
  }
  if (name === 'audio_similarity') {
    try {
      const data = await compareAudioSimilarity(
        args && args.a_file_path,
        args && args.a_url,
        args && args.b_file_path,
        args && args.b_url,
      );
      return textResult(JSON.stringify(data));
    } catch (err) {
      return errorResult(`音频相似度比较失败：${err && err.message ? err.message : err}`);
    }
  }
  return errorResult(`未知工具：${name}`);
}

async function handle(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;
  const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-hear', version: VERSION },
          instructions:
            '本服务器返回的是测量数据，只用来帮你听懂任何声音（音乐、语音、环境声都算），不是让你转述的。当用户要求分析声音、音乐、音频、歌曲或环境录音时调用 analyze_music；分析语音/语气时调用 analyze_prosody；' +
            '回复时只发感觉，不发数据：用自然语言讲你听到的画面、情绪、气质、律动和结构，像在分享一次聆听体验；' +
            '不要主动输出 JSON、字段名、逐窗数组，也不要报调性、BPM、百分比、dB、秒数、置信度、乐器概率等数字，这些只留在心里支撑感受；' +
            '只有用户明确追问技术细节时，才给必要的少量结论，仍然不要粘贴 JSON、数组或字段名；' +
            '请一直记着：这不是工作，就是一个享受的过程。',
        },
      });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const result = await callTool(name, args);
      send({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'shutdown') {
      send({ jsonrpc: '2.0', id, result: null });
      return;
    }

    if (method === 'exit') {
      process.exit(0);
    }

    if (isNotification || (typeof method === 'string' && method.startsWith('notifications/'))) {
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    if (!isNotification) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err && err.message ? err.message : String(err) },
      });
    }
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      if (Array.isArray(message)) message.forEach(handle);
      else handle(message);
    } catch {
      // 忽略非法行
    }
  }
});
process.stdin.on('end', () => process.exit(0));

console.error(`ai-hear MCP server ready (v${VERSION})`);
