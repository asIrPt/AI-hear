/**
 * 可选古文纠错：把 ASR 识别出的古诗文/文言文交给 OpenAI 兼容的 LLM 做保守校正。
 *
 * 只纠正同音字、形近字、生僻字、人名地名与篇名，不改写、不补写、不翻译；
 * 未配置 LLM 或请求失败时返回未应用，不影响正常分析结果。
 * 护栏：改动字数占原文超过 45%，或任意一行去标点后的长度变化超过 max(2, 30%)，
 * 视为 LLM 改偏，返回 applied: false 并退回原文。
 *
 * 环境变量：
 *   AI_HEAR_LLM_URL / CLASSICAL_CORRECT_URL   OpenAI 兼容地址（完整 /chat/completions 或 base URL）
 *   AI_HEAR_LLM_API_KEY / CLASSICAL_CORRECT_API_KEY
 *   未显式指定时，有 DEEPSEEK_API_KEY 用 DeepSeek，有 OPENAI_API_KEY 用 OpenAI
 *   AI_HEAR_LLM_MODEL / CLASSICAL_CORRECT_MODEL（默认 deepseek-chat 或 gpt-4o-mini）
 *   AI_HEAR_LLM_TIMEOUT_MS / CLASSICAL_CORRECT_TIMEOUT_MS（默认 30000）
 */

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_LINES_PER_CHUNK = 40;
const MAX_CHARS_PER_CHUNK = 4000;
// 纠错结果护栏：改动字数占比过高，或某一行长度变化过大，就判定 LLM 改偏了，退回原文
const MAX_CHANGED_CHAR_RATIO = 0.45;
const MAX_LINE_LENGTH_CHANGE_RATIO = 0.3;
const MIN_LINE_LENGTH_TOLERANCE = 2;

const SYSTEM_PROMPT = `你是古诗文/文言文转写校对助手。用户给的是语音识别（ASR）得到的文本，可能存在同音字、形近字、生僻字、人名地名和篇名的错字。
要求：
1. 只纠正明显听错/写错的字词，优先依据文言文常用词、成语、典故和上下文判断。
2. 保持原意、语序和句式，不要翻译、不要润色、不要扩写或缩写，不要补全原文没有的句子。
3. 拿不准的字保持原样，不要为了通顺而改写。
4. 如果输入不是文言文/古诗文，或没有明显错字，请原样返回。
5. 输出必须与输入行数完全相同，每行格式为「序号. 文本」，不要输出解释、Markdown 代码块或额外内容。`;

function readEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value && String(value).trim()) return String(value).trim();
  }
  return '';
}

function normalizeEndpoint(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const trimmed = value.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  // DeepSeek 的 base URL 直接接 /chat/completions；OpenAI 兼容服务通常是 /v1/chat/completions
  if (/deepseek\.com$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export function classicalCorrectionConfig() {
  const explicitUrl = normalizeEndpoint(readEnv('AI_HEAR_LLM_URL', 'CLASSICAL_CORRECT_URL'));
  const explicitKey = readEnv('AI_HEAR_LLM_API_KEY', 'CLASSICAL_CORRECT_API_KEY');
  const deepseekKey = readEnv('DEEPSEEK_API_KEY');
  const openaiKey = readEnv('OPENAI_API_KEY');

  let url = explicitUrl;
  let apiKey = explicitKey;
  let provider = 'llm';
  if (!url) {
    if (deepseekKey && !openaiKey) {
      url = 'https://api.deepseek.com/chat/completions';
      apiKey = apiKey || deepseekKey;
      provider = 'deepseek';
    } else if (openaiKey) {
      url = 'https://api.openai.com/v1/chat/completions';
      apiKey = apiKey || openaiKey;
      provider = 'openai';
    }
  }
  if (url && !apiKey) {
    apiKey = /deepseek/i.test(url) ? deepseekKey : openaiKey || deepseekKey;
  }
  const explicitModel = readEnv('AI_HEAR_LLM_MODEL', 'CLASSICAL_CORRECT_MODEL', 'OPENAI_MODEL', 'DEEPSEEK_MODEL');
  const model = explicitModel || (url && /deepseek/i.test(url) ? 'deepseek-chat' : 'gpt-4o-mini');
  const timeoutMs = Number(readEnv('AI_HEAR_LLM_TIMEOUT_MS', 'CLASSICAL_CORRECT_TIMEOUT_MS')) || DEFAULT_TIMEOUT_MS;
  return { url, apiKey, model, timeoutMs, provider };
}

function chunkLines(lines) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const line of lines) {
    if (current.length && (current.length >= MAX_LINES_PER_CHUNK || chars + line.length > MAX_CHARS_PER_CHUNK)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(line);
    chars += line.length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function buildUserPrompt(lines, { title = '', artist = '' } = {}) {
  const context = [];
  if (title) context.push(`篇名/标题：${title}`);
  if (artist) context.push(`作者/朗诵者：${artist}`);
  return [
    ...(context.length ? [context.join('\n'), ''] : []),
    '下面是用语音识别得到的文本，请逐行做保守校对：',
    ...lines.map((line, index) => `${index + 1}. ${line}`),
  ].join('\n');
}

function parseNumberedLines(content, expectedCount) {
  const text = String(content || '')
    .replace(/^```[a-zA-Z]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim();
  if (!text) return null;
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s*[.、．:：)]\s*(.*)$/);
    if (!match) continue;
    const index = Number(match[1]);
    if (index >= 1 && index <= expectedCount) map.set(index, match[2].trim());
  }
  if (map.size === expectedCount) {
    return Array.from({ length: expectedCount }, (_, index) => map.get(index + 1));
  }
  const plain = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (plain.length === expectedCount && !plain.some((line) => /^\d+\s*[.、．:：)]/.test(line))) {
    return plain;
  }
  return null;
}

function stripForCompare(text) {
  return String(text || '').replace(/[\s\p{P}\p{S}]/gu, '');
}

function editDistance(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  let previous = Array.from({ length: m + 1 }, (_, index) => index);
  for (let i = 1; i <= n; i += 1) {
    const current = [i];
    const ai = a[i - 1];
    for (let j = 1; j <= m; j += 1) {
      const cost = ai === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[m];
}

function evaluateCorrection(input, corrected) {
  const originalLines = input.map(stripForCompare);
  const correctedLines = corrected.map(stripForCompare);
  const originalText = originalLines.join('');
  const correctedText = correctedLines.join('');
  const originalChars = originalText.length;
  const changedChars = editDistance(originalText, correctedText);
  const changedRatio = originalChars > 0
    ? changedChars / Math.max(originalChars, correctedText.length)
    : correctedText.length > 0
      ? 1
      : 0;
  let badLine = -1;
  let badLineChange = 0;
  let badLineOriginalLength = 0;
  let badLineAllowed = 0;
  for (let index = 0; index < originalLines.length; index += 1) {
    const originalLength = originalLines[index].length;
    const diff = Math.abs(correctedLines[index].length - originalLength);
    const allowed = Math.max(MIN_LINE_LENGTH_TOLERANCE, Math.ceil(originalLength * MAX_LINE_LENGTH_CHANGE_RATIO));
    if (diff > allowed) {
      badLine = index;
      badLineChange = diff;
      badLineOriginalLength = originalLength;
      badLineAllowed = allowed;
      break;
    }
  }
  return { changedChars, originalChars, changedRatio, badLine, badLineChange, badLineOriginalLength, badLineAllowed };
}

async function requestChunk(config, lines, context) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(lines, context) },
        ],
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`LLM 请求失败（HTTP ${response.status}）：${raw.slice(0, 200)}`);
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('LLM 返回的不是 JSON');
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : null;
    const text = Array.isArray(content)
      ? content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
      : content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('LLM 响应缺少文本内容');
    const parsed = parseNumberedLines(text, lines.length);
    if (!parsed) throw new Error(`LLM 返回的行数与输入不一致（期望 ${lines.length} 行）`);
    return parsed;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`LLM 请求超时（${config.timeoutMs}ms）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const NON_SPEECH_RE = /[\s\p{P}\p{S}]/u;

function remapSegmentWords(segment, correctedText) {
  const words = Array.isArray(segment.words) ? segment.words : [];
  if (!words.length) return words;
  const originalChars = [];
  words.forEach((word, wordIndex) => {
    const chars = Array.from(String(word.word || '')).filter((ch) => !NON_SPEECH_RE.test(ch));
    if (!chars.length) return;
    const start = Number(word.start) || 0;
    const end = Number(word.end) || start;
    const span = Math.max(0, end - start);
    chars.forEach((ch, index) => {
      originalChars.push({
        ch,
        start: start + (span * index) / chars.length,
        end: start + (span * (index + 1)) / chars.length,
        wordIndex,
      });
    });
  });
  const correctedChars = Array.from(String(correctedText || '')).filter((ch) => !NON_SPEECH_RE.test(ch));
  if (!originalChars.length || !correctedChars.length) return words;

  const n = originalChars.length;
  const m = correctedChars.length;
  const mapping = new Array(m).fill(null);
  if (n === m) {
    for (let i = 0; i < m; i += 1) mapping[i] = originalChars[i];
  } else {
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i += 1) dp[i][0] = i;
    for (let j = 0; j <= m; j += 1) dp[0][j] = j;
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        const cost = originalChars[i - 1].ch === correctedChars[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0) {
        const cost = originalChars[i - 1].ch === correctedChars[j - 1] ? 0 : 1;
        if (dp[i][j] === dp[i - 1][j - 1] + cost) {
          mapping[j - 1] = originalChars[i - 1];
          i -= 1;
          j -= 1;
          continue;
        }
      }
      if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
        i -= 1;
        continue;
      }
      if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) {
        j -= 1;
        continue;
      }
      break;
    }
    for (let k = 0; k < m; k += 1) {
      if (mapping[k]) continue;
      let source = null;
      for (let distance = 1; distance < m; distance += 1) {
        if (k - distance >= 0 && mapping[k - distance]) {
          source = mapping[k - distance];
          break;
        }
        if (k + distance < m && mapping[k + distance]) {
          source = mapping[k + distance];
          break;
        }
      }
      const fallback = source || originalChars[0];
      mapping[k] = {
        ch: correctedChars[k],
        start: fallback.start,
        end: fallback.end,
        wordIndex: fallback.wordIndex,
      };
    }
  }

  const rebuilt = [];
  let current = null;
  for (let k = 0; k < m; k += 1) {
    const item = mapping[k];
    if (!item) continue;
    const ch = correctedChars[k];
    if (!current || current.wordIndex !== item.wordIndex) {
      if (current) rebuilt.push(current);
      current = { wordIndex: item.wordIndex, chars: [ch], start: item.start, end: item.end };
    } else {
      current.chars.push(ch);
      current.end = Math.max(current.end, item.end);
    }
  }
  if (current) rebuilt.push(current);
  return rebuilt
    .map((group) => {
      const original = words[group.wordIndex] || {};
      return {
        word: group.chars.join(''),
        start: group.start,
        end: group.end,
        confidence: original.confidence ?? 0,
      };
    })
    .filter((word) => word.word);
}

/** 用纠错后的分段文本替换 ASR 分段，并把词级时间戳映射到新文字上（供重音词重算） */
export function applyCorrectedSegmentTexts(asr, correctedLines) {
  if (!asr || !Array.isArray(asr.segments) || !Array.isArray(correctedLines)) return asr;
  const segments = asr.segments.map((segment, index) => {
    const text = String(correctedLines[index] ?? segment.text ?? '').trim();
    return {
      ...segment,
      text,
      words: remapSegmentWords(segment, text),
    };
  });
  return {
    ...asr,
    text: segments.map((segment) => String(segment.text || '')).join(''),
    segments,
  };
}

/**
 * /prosody 的古文纠错入口：classical 为 true 时纠错并替换 ASR 文本与词级文字，
 * 调用方再用返回的 asr 调用 buildProsody，characters / 语速 / 重音词与顶层 text 都会按纠错后文本重算。
 */
export async function correctProsodyAsr(asr, { classical = false, title = '' } = {}) {
  if (classical !== true) return { asr, correctedText: null, classicalCorrection: null };
  const segments = Array.isArray(asr && asr.segments) ? asr.segments : [];
  if (!segments.length) {
    return {
      asr,
      correctedText: null,
      classicalCorrection: {
        requested: true,
        applied: false,
        provider: null,
        model: null,
        changedLines: 0,
        totalLines: 0,
        changedChars: null,
        originalChars: null,
        changedRatio: null,
        reason: '没有 ASR 分段可纠错',
        error: null,
      },
    };
  }
  const correction = await correctClassicalLines(
    segments.map((segment) => String(segment.text || '').trim()),
    { title },
  );
  const classicalCorrection = {
    requested: true,
    applied: correction.applied === true,
    provider: correction.provider || null,
    model: correction.model || null,
    changedLines: correction.changedLines ?? null,
    totalLines: segments.length,
    changedChars: correction.changedChars ?? null,
    originalChars: correction.originalChars ?? null,
    changedRatio: correction.changedRatio ?? null,
    reason: correction.reason || null,
    error: correction.error || null,
  };
  if (
    correction.applied === true &&
    Array.isArray(correction.lines) &&
    correction.lines.length === segments.length
  ) {
    return {
      asr: applyCorrectedSegmentTexts(asr, correction.lines),
      correctedText: correction.lines.join(''),
      classicalCorrection,
    };
  }
  return { asr, correctedText: null, classicalCorrection };
}

/**
 * 对 ASR 文本行做古文纠错。
 * @param {string[]} lines ASR 分段文本
 * @param {{title?: string, artist?: string}} [context]
 * @returns {Promise<{applied: boolean, skipped?: boolean, lines: string[], changedLines?: number, totalLines?: number, model?: string|null, provider?: string|null, reason?: string, error?: string}>}
 */
export async function correctClassicalLines(lines, context = {}) {
  const input = (Array.isArray(lines) ? lines : []).map((line) => String(line == null ? '' : line).trim());
  if (!input.length) {
    return { applied: false, skipped: true, reason: '没有可校对的文本', lines: input };
  }
  const config = classicalCorrectionConfig();
  if (!config.url) {
    return {
      applied: false,
      skipped: true,
      reason: '未配置 LLM：请设置 AI_HEAR_LLM_URL / AI_HEAR_LLM_API_KEY / AI_HEAR_LLM_MODEL（或 DEEPSEEK_API_KEY / OPENAI_API_KEY）',
      lines: input,
      model: null,
      provider: null,
    };
  }
  try {
    const corrected = [];
    for (const chunk of chunkLines(input)) {
      const result = await requestChunk(config, chunk, context);
      corrected.push(...result);
    }
    let changedLines = 0;
    for (let i = 0; i < input.length; i++) {
      if ((corrected[i] || '') !== input[i]) changedLines += 1;
    }
    const metrics = evaluateCorrection(input, corrected);
    const ratio = Number(metrics.changedRatio.toFixed(3));
    if (metrics.badLine >= 0) {
      return {
        applied: false,
        lines: input,
        changedLines: 0,
        totalLines: input.length,
        model: config.model,
        provider: config.provider,
        changedChars: metrics.changedChars,
        originalChars: metrics.originalChars,
        changedRatio: ratio,
        reason: `LLM 改动过大：第 ${metrics.badLine + 1} 行长度变化 ${metrics.badLineChange} 字（原文 ${metrics.badLineOriginalLength} 字，允许最多 ${metrics.badLineAllowed} 字），已退回原文`,
      };
    }
    if (metrics.changedRatio > MAX_CHANGED_CHAR_RATIO) {
      return {
        applied: false,
        lines: input,
        changedLines: 0,
        totalLines: input.length,
        model: config.model,
        provider: config.provider,
        changedChars: metrics.changedChars,
        originalChars: metrics.originalChars,
        changedRatio: ratio,
        reason: `LLM 改动过大：改动 ${metrics.changedChars}/${metrics.originalChars} 字（${Math.round(metrics.changedRatio * 100)}%），超过 ${Math.round(MAX_CHANGED_CHAR_RATIO * 100)}% 阈值，已退回原文`,
      };
    }
    return {
      applied: true,
      lines: corrected,
      changedLines,
      totalLines: input.length,
      model: config.model,
      provider: config.provider,
      changedChars: metrics.changedChars,
      originalChars: metrics.originalChars,
      changedRatio: ratio,
    };
  } catch (err) {
    return {
      applied: false,
      lines: input,
      model: config.model || null,
      provider: config.provider || null,
      error: err && err.message ? err.message : String(err),
    };
  }
}
