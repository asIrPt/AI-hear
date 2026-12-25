/**
 * 音色记忆：用说话人声纹（ECAPA 等）记住/比较一个人的音色，不靠音高。
 *
 * 声纹嵌入由 ASR 服务（8790 /speaker/embedding）提取，有伴奏时默认先 Demucs 分离人声；
 * 这里负责记住声纹、算余弦相似度，并用谨慎措辞给出「像同一个人 / 不太像同一个人」。
 * 阈值默认 0.50：基于自标样本（同人长片段 0.62–0.91，异人 0.06–0.34）取中间值，
 * 可用 SPEAKER_MATCH_THRESHOLD 覆盖；短录音、唱与说、清唱与带伴奏都会拉低相似度。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fetchMedia } from './download.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const STATE_DIR = process.env.AI_HEAR_STATE_DIR || path.join(REPO_ROOT, '.ai-hear');
const MEMORY_FILE = process.env.VOICE_MEMORY_FILE || path.join(STATE_DIR, 'voice-memory.json');
const SPEAKER_URL = process.env.SPEAKER_URL || 'http://127.0.0.1:8790/speaker/embedding';
const SPEAKER_TIMEOUT_MS = Number(process.env.SPEAKER_TIMEOUT_MS) || 180000;
const MATCH_THRESHOLD = clampThreshold(process.env.SPEAKER_MATCH_THRESHOLD, 0.5);
const RELIABLE_SEC = Number(process.env.SPEAKER_RELIABLE_SEC) || 10;
const UNCERTAIN_MARGIN = Number(process.env.SPEAKER_UNCERTAIN_MARGIN) || 0.1;
const MAX_AUDIO = 40 * 1024 * 1024;
const NOTE =
  '声纹相似度只作参考，不代表身份确认；同一个人唱与说、清唱与带伴奏、录音长短都会影响相似度；有效人声较短或分数接近阈值时会标「拿不准」';

function clampThreshold(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number >= 1) return fallback;
  return number;
}

const round3 = (value) => (Number.isFinite(value) ? Number(value.toFixed(3)) : null);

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
    if (media.buffer.length > MAX_AUDIO) throw new Error(`${label} 媒体文件过大（音频/视频上限 40MB）`);
    return {
      buffer: media.buffer,
      filename: typeof input.filename === 'string' && input.filename ? input.filename : media.filename,
      source: input.source || 'auto',
    };
  }
  const buffer = Buffer.from(audioBase64, 'base64');
  if (!buffer.length) throw new Error(`${label} 媒体数据为空`);
  if (buffer.length > MAX_AUDIO) throw new Error(`${label} 媒体文件过大（音频/视频上限 40MB）`);
  return {
    buffer,
    filename: typeof input.filename === 'string' && input.filename ? input.filename : 'audio.bin',
    source: input.source || 'auto',
  };
}

async function requestEmbedding({ buffer, filename, source = 'auto' }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEAKER_TIMEOUT_MS);
  try {
    const response = await fetch(SPEAKER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: buffer.toString('base64'),
        filename,
        source,
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      throw new Error((data && data.error) || `声纹服务返回 ${response.status}`);
    }
    if (!Array.isArray(data.embedding) || !data.embedding.length) {
      throw new Error('声纹服务没有返回 embedding');
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`声纹提取超时（${Math.round(SPEAKER_TIMEOUT_MS / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function emptyMemory() {
  return { version: 1, model: null, threshold: MATCH_THRESHOLD, profiles: [] };
}

function loadMemory() {
  try {
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const profiles = Array.isArray(parsed.profiles)
      ? parsed.profiles.filter((item) => item && typeof item.name === 'string' && Array.isArray(item.embedding))
      : [];
    return {
      version: 1,
      model: parsed.model || null,
      threshold: MATCH_THRESHOLD,
      profiles,
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyMemory();
    throw new Error(`声纹记忆文件读取失败：${err && err.message ? err.message : err}`);
  }
}

function saveMemory(memory) {
  fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
  const payload = {
    version: 1,
    model: memory.model || null,
    threshold: MATCH_THRESHOLD,
    updatedAt: new Date().toISOString(),
    profiles: memory.profiles,
  };
  fs.writeFileSync(MEMORY_FILE, `${JSON.stringify(payload)}\n`, 'utf8');
}

function publicProfile(profile) {
  return {
    id: profile.id,
    name: profile.name,
    note: profile.note || '',
    createdAt: profile.createdAt || null,
    updatedAt: profile.updatedAt || null,
    model: profile.model || null,
    dim: profile.dim || (Array.isArray(profile.embedding) ? profile.embedding.length : null),
    source: profile.source || null,
    durationSec: profile.durationSec ?? null,
    activeSec: profile.activeSec ?? null,
    vocalShare: profile.vocalShare ?? null,
    warning: profile.warning || null,
  };
}

function queryMeta(data) {
  return {
    model: data.model || null,
    dim: data.dim || (Array.isArray(data.embedding) ? data.embedding.length : null),
    source: data.source || null,
    durationSec: data.durationSec ?? null,
    activeSec: data.activeSec ?? null,
    vocalShare: data.vocalShare ?? null,
    warning: data.warning || null,
  };
}

/**
 * 谨慎结论：≥ 阈值才是「像同一个人」；
 * 分数低于阈值但有效人声不足 10 秒，或落在阈值下方 0.1 的模糊区，统一标「拿不准」。
 */
function verdictFor(similarity, threshold = MATCH_THRESHOLD, options = {}) {
  if (similarity == null) return { verdict: '拿不准', uncertain: true };
  if (similarity >= threshold) return { verdict: '像同一个人', uncertain: false };
  const shortest = Math.min(
    Number.isFinite(options.queryActiveSec) ? options.queryActiveSec : Infinity,
    Number.isFinite(options.profileActiveSec) ? options.profileActiveSec : Infinity,
  );
  if (shortest < RELIABLE_SEC || similarity >= threshold - UNCERTAIN_MARGIN) {
    return { verdict: '拿不准', uncertain: true };
  }
  return { verdict: '不太像同一个人', uncertain: false };
}

/** 记住一个人的声纹；同名覆盖，保留原 id 和 createdAt */
export async function rememberVoice({ name, note = '', input, source = 'auto' } = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('缺少 name（要给这个人的音色起个名字）');
  if (cleanName.length > 80) throw new Error('name 太长（最多 80 个字符）');
  const audio = await resolveAudio({ ...input, source: input?.source || source }, '音频');
  const data = await requestEmbedding(audio);
  const memory = loadMemory();
  const now = new Date().toISOString();
  const index = memory.profiles.findIndex((item) => item.name === cleanName);
  const previous = index >= 0 ? memory.profiles[index] : null;
  const profile = {
    id: previous ? previous.id : randomUUID(),
    name: cleanName,
    note: String(note ?? previous?.note ?? '').trim(),
    createdAt: previous?.createdAt || now,
    updatedAt: now,
    model: data.model || null,
    dim: data.dim || data.embedding.length,
    source: data.source || null,
    durationSec: data.durationSec ?? null,
    activeSec: data.activeSec ?? null,
    vocalShare: data.vocalShare ?? null,
    warning: data.warning || null,
    embedding: data.embedding,
  };
  if (index >= 0) memory.profiles[index] = profile;
  else memory.profiles.push(profile);
  memory.model = data.model || memory.model;
  saveMemory(memory);
  return {
    ok: true,
    replaced: index >= 0,
    profile: publicProfile(profile),
    threshold: MATCH_THRESHOLD,
    note: NOTE,
  };
}

export function listVoiceMemory() {
  const memory = loadMemory();
  return {
    ok: true,
    threshold: MATCH_THRESHOLD,
    model: memory.model || null,
    memoryFile: MEMORY_FILE,
    profiles: memory.profiles.map(publicProfile),
    note: NOTE,
  };
}

export function forgetVoice({ name } = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('缺少 name');
  const memory = loadMemory();
  const before = memory.profiles.length;
  memory.profiles = memory.profiles.filter((item) => item.name !== cleanName);
  const removed = memory.profiles.length !== before;
  if (removed) saveMemory(memory);
  return { ok: true, removed, name: cleanName };
}

/** 用一段音频和记忆里的声纹比对；name 可选，只看某个人 */
export async function compareVoice({ input, source = 'auto', name = '', threshold } = {}) {
  const audio = await resolveAudio({ ...input, source: input?.source || source }, '音频');
  const data = await requestEmbedding(audio);
  const memory = loadMemory();
  const filterName = String(name ?? '').trim();
  const profiles = filterName
    ? memory.profiles.filter((item) => item.name === filterName)
    : memory.profiles;
  if (!profiles.length) {
    throw new Error(
      filterName
        ? `记忆里没有名为「${filterName}」的声纹`
        : '声纹记忆为空：先用 /voice-memory/remember 记住至少一个人的音色',
    );
  }
  const currentModel = data.model || null;
  const compatible = profiles.filter(
    (profile) => profile.model && currentModel && profile.model === currentModel,
  );
  const incompatible = profiles.filter(
    (profile) => !profile.model || !currentModel || profile.model !== currentModel,
  );
  if (!compatible.length) {
    const oldModels = [...new Set(incompatible.map((profile) => profile.model || '未知模型'))].join('、');
    throw new Error(
      `记忆里的声纹模型与当前不一致（记忆：${oldModels}，当前：${currentModel || '未知模型'}），请重新 remember 或切回原模型`,
    );
  }
  const effectiveThreshold = clampThreshold(threshold, MATCH_THRESHOLD);
  const matches = compatible
    .map((profile) => {
      const similarity = cosineSimilarity(data.embedding, profile.embedding);
      const result = verdictFor(similarity, effectiveThreshold, {
        queryActiveSec: data.activeSec,
        profileActiveSec: profile.activeSec,
      });
      return {
        name: profile.name,
        note: profile.note || '',
        similarity: round3(similarity),
        verdict: result.verdict,
        uncertain: result.uncertain,
      };
    })
    .filter((item) => item.similarity != null)
    .sort((a, b) => b.similarity - a.similarity);
  if (!matches.length) throw new Error('声纹向量维度不一致，无法比较');
  const top = matches[0];
  return {
    ok: true,
    verdict: top.verdict,
    uncertain: top.uncertain,
    similarity: top.similarity,
    matchedName: top.name,
    threshold: effectiveThreshold,
    reliableSec: RELIABLE_SEC,
    matches: matches.slice(0, 5),
    skippedProfiles: incompatible.map((profile) => profile.name),
    query: queryMeta(data),
    note: NOTE,
  };
}

/** 不经过记忆，直接比较两段音频的声纹 */
export async function compareVoicePair({ a, b, threshold } = {}) {
  if (!a || !b) throw new Error('需要 a 和 b 两段音频（各自包含 audioBase64 或 url）');
  const [audioA, audioB] = await Promise.all([resolveAudio(a, 'a'), resolveAudio(b, 'b')]);
  const [dataA, dataB] = await Promise.all([requestEmbedding(audioA), requestEmbedding(audioB)]);
  if (!dataA.model || !dataB.model || dataA.model !== dataB.model) {
    throw new Error(
      `两段音频使用的声纹模型不一致（a：${dataA.model || '未知'}，b：${dataB.model || '未知'}），无法比较`,
    );
  }
  const similarity = cosineSimilarity(dataA.embedding, dataB.embedding);
  if (similarity == null) throw new Error('声纹向量维度不一致，无法比较');
  const effectiveThreshold = clampThreshold(threshold, MATCH_THRESHOLD);
  const result = verdictFor(similarity, effectiveThreshold, {
    queryActiveSec: dataA.activeSec,
    profileActiveSec: dataB.activeSec,
  });
  return {
    ok: true,
    verdict: result.verdict,
    uncertain: result.uncertain,
    similarity: round3(similarity),
    threshold: effectiveThreshold,
    reliableSec: RELIABLE_SEC,
    a: queryMeta(dataA),
    b: queryMeta(dataB),
    note: NOTE,
  };
}
