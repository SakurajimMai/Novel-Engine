import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONTRACT_VERSION = 1

export const ALLOWED_OPS = Object.freeze([
  'hello',
  'list',
  'create',
  'open',
  'search',
  'propose',
  'draft',
  'start',
  'checkpoint',
  'submit',
  'pause',
  'resume',
  'cancel',
])

export const ALLOWED_OP_SET = new Set(ALLOWED_OPS)

export const ALLOWED_TOP_KEYS = new Set(['contract', 'op', 'book', 'base', 'key', 'params'])

export const MAX_REQUEST_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024
export const DEFAULT_TIMEOUT_MS = 30_000

const DEFAULT_BRIDGE_PATH = fileURLToPath(new URL('../dsh_bridge.py', import.meta.url))
const KILL_GRACE_MS = 500

export class BridgeError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'BridgeError'
    this.code = code
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === 'string' && reason.length > 0
      ? reason
      : 'Novel-Engine bridge call aborted'
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined)
  err.name = 'AbortError'
  return err
}

export function defaultDbPath(env = process.env) {
  const home = isNonEmptyString(env?.HOME) ? env.HOME : os.homedir()
  return path.join(home, '.novel-engine', 'novel.sqlite')
}

export function resolveBridgeConfig(options = {}) {
  const env = options.env ?? process.env
  const bridgePath = options.bridgePath ?? DEFAULT_BRIDGE_PATH
  if (!isNonEmptyString(bridgePath) || !path.isAbsolute(bridgePath)) {
    throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'bridgePath must be an absolute path')
  }

  let dbPath
  if (options.dbPath !== undefined) {
    if (!isNonEmptyString(options.dbPath) || !path.isAbsolute(options.dbPath)) {
      throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'dbPath must be an absolute path')
    }
    dbPath = options.dbPath
  } else if (env?.NOVEL_DB !== undefined) {
    dbPath = env.NOVEL_DB
  } else {
    dbPath = defaultDbPath(env)
  }

  let python = 'python3'
  if (options.python !== undefined) {
    if (!isNonEmptyString(options.python)) {
      throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'python must be a non-empty executable name or path')
    }
    python = options.python.trim()
  } else if (isNonEmptyString(env?.NOVEL_PYTHON)) {
    python = env.NOVEL_PYTHON.trim()
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'timeoutMs must be a positive integer')
  }

  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
  if (!Number.isInteger(maxStdoutBytes) || maxStdoutBytes <= 0) {
    throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'maxStdoutBytes must be a positive integer')
  }

  return {
    bridgePath,
    dbPath,
    python,
    timeoutMs,
    maxStdoutBytes,
    env,
  }
}

export function validateBridgeRequest(request) {
  if (!isPlainObject(request)) {
    throw new BridgeError('NOVEL_BRIDGE_INVALID_REQUEST', 'Request must be a plain JSON object')
  }
  if (request.contract !== CONTRACT_VERSION) {
    throw new BridgeError('NOVEL_BRIDGE_CONTRACT', `Unsupported contract version: ${String(request.contract)}`)
  }
  if (typeof request.op !== 'string' || !ALLOWED_OP_SET.has(request.op)) {
    throw new BridgeError(
      'NOVEL_BRIDGE_DENIED',
      `Operation "${String(request.op)}" is not permitted by the DSH plugin`,
    )
  }
  for (const key of Object.keys(request)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new BridgeError('NOVEL_BRIDGE_DENIED', `Top-level field "${key}" is not permitted`)
    }
  }
  if (request.params !== undefined && !isPlainObject(request.params)) {
    throw new BridgeError('NOVEL_BRIDGE_INVALID_REQUEST', 'params must be a plain JSON object')
  }

  let serialized
  try {
    serialized = JSON.stringify(request)
  } catch (error) {
    throw new BridgeError('NOVEL_BRIDGE_INVALID_REQUEST', 'Request is not JSON-serializable', { cause: error })
  }
  if (typeof serialized !== 'string') {
    throw new BridgeError('NOVEL_BRIDGE_INVALID_REQUEST', 'Request is not JSON-serializable')
  }
  const bytes = Buffer.from(serialized, 'utf8')
  if (bytes.byteLength > MAX_REQUEST_BYTES) {
    throw new BridgeError('NOVEL_BRIDGE_TOO_LARGE', `Request exceeds ${MAX_REQUEST_BYTES} bytes`)
  }
  return bytes
}

function terminateChild(child) {
  let killTimer
  const killNow = () => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    } catch {
      // Child already exited.
    }
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      killTimer = setTimeout(killNow, KILL_GRACE_MS)
      killTimer.unref?.()
    }
  } catch {
    // Child already exited.
  }
  return () => {
    if (killTimer !== undefined) clearTimeout(killTimer)
  }
}

export function createNovelBridge(options = {}) {
  const resolved = resolveBridgeConfig(options)

  async function call(request, callOptions = {}) {
    const signal = callOptions.signal
    if (signal?.aborted) {
      throw createAbortError(signal.reason)
    }

    const payload = validateBridgeRequest(request)
    const timeoutMs = callOptions.timeoutMs ?? resolved.timeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new BridgeError('NOVEL_BRIDGE_CONFIG', 'timeoutMs must be a positive integer')
    }

    const childEnv = {
      ...resolved.env,
      NOVEL_DB: resolved.dbPath,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    }

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      let abortedByCaller = false
      let timedOut = false
      let stdoutTooLarge = false
      let cancelKillTimer = () => {}
      let timeoutTimer

      const stdoutChunks = []
      let stdoutBytes = 0
      const stderrChunks = []
      let stderrBytes = 0

      let child
      try {
        child = spawn(resolved.python, ['-B', resolved.bridgePath], {
          cwd: path.dirname(resolved.bridgePath),
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        rejectPromise(new BridgeError('NOVEL_BRIDGE_SPAWN', `Failed to spawn ${resolved.python}: ${error.message}`, { cause: error }))
        return
      }

      const cleanup = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        cancelKillTimer()
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const finish = (err, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) rejectPromise(err)
        else resolvePromise(value)
      }

      const onAbort = () => {
        abortedByCaller = true
        cancelKillTimer = terminateChild(child)
      }

      if (signal) {
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true
        cancelKillTimer = terminateChild(child)
      }, timeoutMs)
      timeoutTimer.unref?.()

      child.on('error', (error) => {
        if (abortedByCaller) {
          finish(createAbortError(signal?.reason))
          return
        }
        finish(new BridgeError('NOVEL_BRIDGE_SPAWN', `Failed to launch ${resolved.python}: ${error.message}`, { cause: error }))
      })

      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits early; exit/close handler reports the outcome.
      })

      child.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.byteLength
        if (stdoutBytes > resolved.maxStdoutBytes) {
          stdoutTooLarge = true
          cancelKillTimer = terminateChild(child)
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= DEFAULT_MAX_STDERR_BYTES) return
        const remaining = DEFAULT_MAX_STDERR_BYTES - stderrBytes
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
        stderrChunks.push(slice)
        stderrBytes += slice.byteLength
      })

      child.on('close', (code, exitSignal) => {
        if (abortedByCaller) {
          finish(createAbortError(signal?.reason))
          return
        }
        if (timedOut) {
          finish(new BridgeError('NOVEL_BRIDGE_TIMEOUT', `dsh_bridge.py timed out after ${timeoutMs}ms`))
          return
        }
        if (stdoutTooLarge) {
          finish(new BridgeError('NOVEL_BRIDGE_TOO_LARGE', `dsh_bridge.py output exceeded ${resolved.maxStdoutBytes} bytes`))
          return
        }

        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
        if (code !== 0 || exitSignal !== null) {
          const detail = stderrText ? `: ${stderrText}` : ''
          const status = exitSignal ? `signal ${exitSignal}` : `exit code ${code}`
          finish(new BridgeError('NOVEL_BRIDGE_EXIT', `dsh_bridge.py failed with ${status}${detail}`))
          return
        }

        const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim()
        if (!stdoutText) {
          finish(new BridgeError('NOVEL_BRIDGE_INVALID_JSON', 'dsh_bridge.py produced empty stdout'))
          return
        }

        let parsed
        try {
          parsed = JSON.parse(stdoutText)
        } catch (error) {
          finish(new BridgeError('NOVEL_BRIDGE_INVALID_JSON', 'dsh_bridge.py returned invalid JSON', { cause: error }))
          return
        }

        if (!isPlainObject(parsed) || parsed.contract !== CONTRACT_VERSION || typeof parsed.status !== 'string') {
          finish(new BridgeError('NOVEL_BRIDGE_INVALID_JSON', 'dsh_bridge.py response did not match contract 1 envelope'))
          return
        }

        finish(null, parsed)
      })

      child.stdin.end(payload)
    })
  }

  return Object.freeze({
    config: Object.freeze({
      bridgePath: resolved.bridgePath,
      dbPath: resolved.dbPath,
      python: resolved.python,
      timeoutMs: resolved.timeoutMs,
      maxStdoutBytes: resolved.maxStdoutBytes,
    }),
    call,
  })
}
