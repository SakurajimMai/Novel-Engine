import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  ALLOWED_OPS,
  DEFAULT_TIMEOUT_MS,
  createNovelBridge,
  defaultDbPath,
} from './bridge.js'
import { createNovelToolSpecs } from './tools.js'

export const name = 'novel-engine'
export const inject = ['tools']

export class NovelBridgeError extends HarnessError {
  constructor(message, code, options) {
    super(message, code, options)
    this.name = 'NovelBridgeError'
  }
}

export const Config = Schema.object({
  dbPath: Schema.string()
    .description('Optional absolute SQLite path (overrides NOVEL_DB; defaults to ~/.novel-engine/novel.sqlite).'),
  python: Schema.string()
    .description('Optional Python 3.10+ executable name or path (overrides NOVEL_PYTHON; defaults to python3).'),
  timeoutMs: Schema.number()
    .step(1)
    .min(1)
    .max(300_000)
    .default(DEFAULT_TIMEOUT_MS)
    .description('Per-invocation bridge timeout in milliseconds.'),
})

function readLaunchEnv(ctx) {
  const snapshot = typeof ctx.get === 'function' ? ctx.get('launchEnvironment') : undefined
  const env = { ...process.env }
  if (snapshot && typeof snapshot.get === 'function') {
    for (const key of ['NOVEL_DB', 'NOVEL_PYTHON', 'HOME']) {
      const entry = snapshot.get(key)
      if (entry && typeof entry.value === 'string') {
        env[key] = entry.value
      }
    }
  }
  return env
}

function normalizeConfigString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function apply(ctx, config = {}) {
  const env = readLaunchEnv(ctx)
  const dbPath = normalizeConfigString(config.dbPath)
  const python = normalizeConfigString(config.python)
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (dbPath !== undefined && !path.isAbsolute(dbPath)) {
    throw new NovelBridgeError(
      `Invalid novel-engine config: dbPath must be an absolute path (got ${JSON.stringify(dbPath)})`,
      'NOVEL_BRIDGE_CONFIG',
    )
  }

  let bridge
  try {
    bridge = createNovelBridge({
      env,
      ...(dbPath !== undefined ? { dbPath } : {}),
      ...(python !== undefined ? { python } : {}),
      timeoutMs,
    })
  } catch (error) {
    throw new NovelBridgeError(error.message, error.code ?? 'NOVEL_BRIDGE_CONFIG', { cause: error })
  }

  const specs = createNovelToolSpecs(bridge, {
    ArgsError: ToolArgsError,
    wrapBridgeError: (error) => new NovelBridgeError(error.message, error.code, { cause: error }),
  })

  for (const spec of specs) {
    ctx.tools.register(defineTool(spec))
  }
}

export { ALLOWED_OPS, createNovelBridge, createNovelToolSpecs, defaultDbPath }
