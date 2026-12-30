import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function startMcpServer(script, cwd) {
  const child = spawn(process.execPath, [script], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let buffer = '';
  let nextId = 0;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message && message.id != null && pending.has(message.id)) {
        const { resolve, reject, timer } = pending.get(message.id);
        clearTimeout(timer);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
        else resolve(message.result);
      }
    }
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时：${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const close = () => {
    for (const item of pending.values()) clearTimeout(item.timer);
    pending.clear();
    child.kill();
  };
  return { request, close };
}

function assertToolAnnotations(tool) {
  assert.equal(typeof tool.name, 'string');
  assert.equal(typeof tool.title, 'string', `${tool.name} 缺少 title`);
  assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} 缺少 annotations`);
  for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
    assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.annotations.${key} 必须是布尔值`);
  }
}

const EXPECTED_HINTS = {
  music_analyzer_health: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  music_analyzer_start: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  analyze_music: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  analyze_prosody: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  query_analysis: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  compare_tracks: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  embed_audio: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  audio_similarity: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

// Trae 版完全本地运行：health 只检查本机 ffmpeg，不联网；嵌入工具直接调 ASR 服务，不写本地文件
const TRAE_EXPECTED_HINTS = {
  ...EXPECTED_HINTS,
  music_analyzer_health: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  embed_audio: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  audio_similarity: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

test('Trae MCP 工具都带 title 与 annotations，health 可调用', async () => {
  const session = startMcpServer('server/main.mjs', path.join(REPO_ROOT, 'trae-plugin'));
  try {
    const init = await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ai-hear-test', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'ai-hear');
    const { tools } = await session.request('tools/list');
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ['analyze_music', 'analyze_prosody', 'audio_similarity', 'embed_audio', 'music_analyzer_health'],
    );
    for (const tool of tools) {
      assertToolAnnotations(tool);
      assert.deepEqual(tool.annotations, TRAE_EXPECTED_HINTS[tool.name]);
    }
    const health = await session.request('tools/call', {
      name: 'music_analyzer_health',
      arguments: {},
    });
    assert.ok(health.content && health.content[0] && typeof health.content[0].text === 'string');
    const parsed = JSON.parse(health.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.version, 'string');
    assert.equal(typeof parsed.ffmpeg, 'boolean');
    assert.equal(typeof parsed.node, 'string');
  } finally {
    session.close();
  }
});

test('DSH MCP 工具都带 title 与 annotations', async () => {
  const session = startMcpServer('server.mjs', path.join(REPO_ROOT, 'integrations', 'deepseek-harness'));
  try {
    const init = await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ai-hear-test', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'ai-hear');
    const { tools } = await session.request('tools/list');
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        'analyze_music',
        'analyze_prosody',
        'audio_similarity',
        'compare_tracks',
        'embed_audio',
        'music_analyzer_health',
        'music_analyzer_start',
        'query_analysis',
      ],
    );
    for (const tool of tools) {
      assertToolAnnotations(tool);
      assert.deepEqual(tool.annotations, EXPECTED_HINTS[tool.name]);
    }
  } finally {
    session.close();
  }
});
