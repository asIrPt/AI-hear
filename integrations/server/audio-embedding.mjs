/**
 * 通用音频嵌入（「耳朵」）：把整段音频转成可喂给下游模型/检索器的向量。
 *
 * 向量由 ASR 服务（8790 /audio/embedding）用 AST 池化表示（768 维）提取，
 * L2 归一化后是单位向量，余弦相似度可直接当内积；这里是通用声学语义嵌入，
 * 不是声纹，也不等同于人工标注的语义标签。
 */
import { fetchMedia } from './download.mjs';

const EMBED_URL = process.env.AUDIO_EMBED_URL || 'http://127.0.0.1:8790/audio/embedding';
const EMBED_TIMEOUT_MS = Number(process.env.AUDIO_EMBED_TIMEOUT_MS) || 300000;
const MAX_AUDIO = 40 * 1024 * 1024;
const NOTE =
  '通用音频嵌入（AST 池化表示，768 维 L2 归一化），用于相似度检索/聚类/下游模型；不是声纹，也不等同于人工语义标签';

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return null;
  return dot / Math.sqrt(normA * normB);
}

/** 从请求里的 audioBase64 或 url 取出音频 Buffer；限制 40MB */
async function resolveAudio(input = {}, label = 'audio') {
  const audioBase64 = typeof input.audioBase64 === 'string' ? input.audioBase64 : '';
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!audioBase64 && !url) throw new Error(`缺少 ${label}（需要 audioBase64 或 url）`);
  if (audioBase64 && url) throw new Error(`${label} 的 audioBase64 与 url 只能二选一`);
  if (url) {
    const media = await fetchMedia(url);
    if (!media.buffer.length) throw new Error(`${label} 抓取到的媒体为空`);
    if (media.buffer.length > MAX_AUDIO) throw new Error(`${label} 媒体文件过大（音频/视频上限 40MB）`);
    return {
      buffer: media.buffer,
      filename:
        typeof input.filename === 'string' && input.filename ? input.filename : media.filename,
      source: { url, via: media.via },
    };
  }
  const buffer = Buffer.from(audioBase64, 'base64');
  if (!buffer.length) throw new Error(`${label} 媒体数据为空`);
  if (buffer.length > MAX_AUDIO) throw new Error(`${label} 媒体文件过大（音频/视频上限 40MB）`);
  return {
    buffer,
    filename: typeof input.filename === 'string' && input.filename ? input.filename : 'audio.bin',
    source: null,
  };
}

async function requestEmbedding({ buffer, filename }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
  try {
    const response = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename,
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      throw new Error(
        (data && data.error) ||
          `音频嵌入服务返回 ${response.status}（确认 ASR 服务 8790 已启动，且不是 Vosk 轻量安装缺依赖）`,
      );
    }
    if (!Array.isArray(data.embedding) || !data.embedding.length) {
      throw new Error('音频嵌入服务没有返回 embedding');
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`音频嵌入超时（${Math.round(EMBED_TIMEOUT_MS / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function pickResult(data, source = null) {
  return {
    ok: true,
    model: data.model || null,
    dim: data.dim || (Array.isArray(data.embedding) ? data.embedding.length : null),
    embedding: data.embedding,
    normalized: data.normalized !== false,
    durationSec: data.durationSec ?? null,
    windows: data.windows ?? null,
    windowSec: data.windowSec ?? null,
    device: data.device ?? null,
    source,
    note: data.note || NOTE,
  };
}

/** 取一段音频的通用嵌入向量 */
export async function embedAudio(input = {}) {
  const resolved = await resolveAudio(input);
  const data = await requestEmbedding(resolved);
  return pickResult(data, resolved.source);
}

/** 比较两段音频的通用嵌入余弦相似度 */
export async function compareAudio(inputA = {}, inputB = {}) {
  const [resolvedA, resolvedB] = await Promise.all([resolveAudio(inputA, 'a'), resolveAudio(inputB, 'b')]);
  const [dataA, dataB] = await Promise.all([requestEmbedding(resolvedA), requestEmbedding(resolvedB)]);
  if (dataA.model && dataB.model && dataA.model !== dataB.model) {
    throw new Error(`两段音频的嵌入模型不一致：${dataA.model} / ${dataB.model}`);
  }
  const similarity = cosineSimilarity(dataA.embedding, dataB.embedding);
  if (similarity == null) throw new Error('嵌入向量无效，无法计算相似度');
  return {
    ok: true,
    model: dataA.model || null,
    dim: dataA.dim || dataA.embedding.length,
    similarity: Number(similarity.toFixed(4)),
    distance: Number((1 - similarity).toFixed(4)),
    normalized: true,
    a: {
      filename: resolvedA.filename,
      durationSec: dataA.durationSec ?? null,
      windows: dataA.windows ?? null,
    },
    b: {
      filename: resolvedB.filename,
      durationSec: dataB.durationSec ?? null,
      windows: dataB.windows ?? null,
    },
    note: '余弦相似度：1 最接近，-1 最远；同一段音频应接近 1，重编码/剪辑/混音版本通常会低一些',
  };
}

export { NOTE as AUDIO_EMBEDDING_NOTE };
