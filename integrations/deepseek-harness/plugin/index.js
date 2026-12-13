/**
 * ai-hear 的 DeepSeek Harness 插件壳：一个 Host 插件，把 ai-hear 分析服务
 * 注册成当前 profile 的 MCP 服务器。
 *
 * 生命周期跟随插件：在插件列表里关掉这一行，MCP 服务器会被卸载、工具随之
 * 消失，所以插件列表里的开关就是 ai-hear 的总开关。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'ai-hear-mcp'

/** 注册服务器需要 mcpManager，等它就绪后这一行才会挂载。 */
export const inject = ['mcpManager']

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 仓库根目录（本文件位于 <repo>/integrations/deepseek-harness/plugin）；可用 AI_HEAR_REPO 覆盖 */
const REPO = (process.env.AI_HEAR_REPO ?? path.resolve(HERE, '..', '..', '..')).replace(/\\/g, '/')

const SERVER = `${REPO}/integrations/deepseek-harness/server.mjs`

/** 服务器名 `ai-hear`，工具名前缀即 mcp__ai-hear__。 */
export const SERVER_NAME = 'ai-hear'

export function apply(ctx) {
  ctx.mcpManager.register(SERVER_NAME, {
    transport: 'stdio',
    command: 'node',
    args: [SERVER],
    env: {
      MUSIC_ANALYZER_URL: process.env.MUSIC_ANALYZER_URL ?? 'http://127.0.0.1:8787/analyze',
      ASR_URL: process.env.ASR_URL ?? 'http://127.0.0.1:8790/transcribe',
    },
  })
  if (!existsSync(SERVER)) {
    ctx.logger?.warn?.(`ai-hear MCP server script not found: ${SERVER}; set AI_HEAR_REPO to the ai-hear checkout`)
  }
}
