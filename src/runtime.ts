import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { onceDispose } from './dispose.js'
import type { ResolvedConfig } from './config.js'

const HEALTH_POLL_MS = 250
const STOP_GRACE_MS = 5_000
const HEALTH_TIMEOUT_MS = 1_000
const MAX_IDENTITY_BYTES = 64 * 1024

export type ModelIdentityStatus = 'matched' | 'mismatched' | 'unavailable'

export interface RuntimeLogger {
  info(message: string): void
  warn(message: string): void
}

export interface RuntimeHandle {
  readonly mode: 'disabled' | 'reused' | 'spawned'
  readonly endpoint: string
  readonly pid?: number
  dispose(): Promise<void>
}

export interface RuntimeDependencies {
  readonly platform: NodeJS.Platform
  readonly arch: string
  inspectModel(modelPath: string): Promise<void>
  isHealthy(url: string, signal?: AbortSignal): Promise<boolean>
  verifyModel(endpoint: string, modelPath: string, signal?: AbortSignal): Promise<ModelIdentityStatus>
  isPortOpen(host: string, port: number, signal?: AbortSignal): Promise<boolean>
  spawnProcess(executable: string, args: readonly string[], env: NodeJS.ProcessEnv): ChildProcess
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>
  now(): number
  makeCacheDirectory(path: string): Promise<void>
}

export function endpointFor(config: ResolvedConfig): string {
  return `http://${config.host}:${String(config.port)}/v1`
}

export function healthUrlFor(config: ResolvedConfig): string {
  return `http://${config.host}:${String(config.port)}/health`
}

export function buildServerArgs(config: ResolvedConfig): string[] {
  if (config.modelPath === undefined) {
    throw new Error('dsh-llm-mlx: cannot build server arguments without modelPath')
  }
  if (config.serverEngine === 'mlx-vlm') {
    const args = [
      '-m', 'mlx_vlm.server',
      '--model', config.modelPath,
      '--host', config.host,
      '--port', String(config.port),
      '--max-tokens', String(config.maxTokens),
      '--log-level', config.logLevel,
    ]
    if (config.maxNumSeqs !== undefined) {
      args.push('--max-num-seqs', String(config.maxNumSeqs))
    }
    if (!config.disableThinking) args.push('--enable-thinking')
    return args
  }
  const args = [
    '-m', 'mlx_lm', 'server',
    '--model', config.modelPath,
    '--host', config.host,
    '--port', String(config.port),
    '--max-tokens', String(config.maxTokens),
    '--temp', String(config.temperature),
    '--top-p', String(config.topP),
    '--top-k', String(config.topK),
    '--log-level', config.logLevel,
  ]
  if (config.disableThinking) {
    args.push('--chat-template-args', '{"enable_thinking":false}')
  }
  return args
}

async function inspectModel(modelPath: string): Promise<void> {
  const details = await stat(modelPath)
  if (!details.isDirectory()) {
    throw new Error('dsh-llm-mlx: modelPath must point to a local model directory')
  }
  const files = new Set(await readdir(modelPath))
  for (const required of ['config.json', 'tokenizer_config.json']) {
    if (!files.has(required)) {
      throw new Error(`dsh-llm-mlx: modelPath is missing ${required}`)
    }
    await access(join(modelPath, required))
  }
  if (![...files].some(file => file.endsWith('.safetensors'))) {
    throw new Error('dsh-llm-mlx: modelPath contains no .safetensors weights')
  }
}

async function isHealthy(url: string, signal?: AbortSignal): Promise<boolean> {
  return isHealthyPayload(await readIdentityJson(url, signal))
}

async function readIdentityJson(url: string, owner?: AbortSignal): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  try {
    const signal = owner ? AbortSignal.any([owner, controller.signal]) : controller.signal
    const response = await fetch(url, { signal, redirect: 'error' })
    if (!response.ok || response.body === null) return undefined
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > MAX_IDENTITY_BYTES) return undefined
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

async function canonicalModelPath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path))
}

function modelIds(body: unknown): string[] | undefined {
  if (typeof body !== 'object' || body === null || !('data' in body) || !Array.isArray(body.data)) return undefined
  const ids: string[] = []
  for (const item of body.data) {
    if (typeof item !== 'object' || item === null || !('id' in item) ||
        typeof item.id !== 'string' || item.id.length === 0 || /[\0\r\n]/.test(item.id)) return undefined
    ids.push(item.id)
  }
  return ids
}

/** Check declared model identity, without generating text or loading a model. */
export async function verifyModelIdentity(endpoint: string, modelPath: string, signal?: AbortSignal): Promise<ModelIdentityStatus> {
  let base: URL
  try {
    base = new URL(endpoint)
    if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' ||
        !['/v1', '/v1/'].includes(base.pathname) || base.username || base.password || base.search || base.hash ||
        !isAbsolute(modelPath)) return 'unavailable'
  } catch {
    return 'unavailable'
  }
  const [health, models, expected] = await Promise.all([
    readIdentityJson(new URL('/health', base).href, signal),
    readIdentityJson(new URL('/v1/models', base).href, signal),
    canonicalModelPath(modelPath),
  ])
  const ids = modelIds(models)
  if (!isHealthyPayload(health) || ids === undefined) return 'unavailable'
  const paths = new Set(await Promise.all(ids.filter(isAbsolute).map(canonicalModelPath)))
  // MLX-VLM lists cached downloads as well as loaded models. Prefer its
  // explicit active model; a downloaded alternative is not proof of reuse.
  if (typeof health === 'object' && health !== null && 'loaded_model' in health) {
    const loaded = health.loaded_model
    if (typeof loaded !== 'string' || !isAbsolute(loaded) || /[\0\r\n]/.test(loaded)) return 'unavailable'
    if (await canonicalModelPath(loaded) !== expected) return 'mismatched'
    return paths.has(expected) ? 'matched' : 'unavailable'
  }
  // MLX-LM advertises cached Hub repo IDs plus the absolute path of its
  // configured local default. Multiple local paths leave that default unknown.
  if (paths.size !== 1) return 'unavailable'
  return paths.has(expected) ? 'matched' : 'mismatched'
}

/** Accept the health payloads used by both supported local server packages. */
export function isHealthyPayload(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const status = (body as { status?: unknown }).status
  return status === 'ok' || status === 'healthy'
}

async function isPortOpen(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port, signal })
    const finish = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(HEALTH_TIMEOUT_MS)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

const defaultDependencies: RuntimeDependencies = {
  platform: process.platform,
  arch: process.arch,
  inspectModel,
  isHealthy,
  verifyModel: verifyModelIdentity,
  isPortOpen,
  spawnProcess(executable, args, env) {
    return spawn(executable, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
  },
  sleep: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
  now: () => performance.now(),
  makeCacheDirectory: path => mkdir(path, { recursive: true, mode: 0o700 }).then(() => undefined),
}

interface ExitState {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly error?: Error
}

function observeExit(child: ChildProcess): { promise: Promise<ExitState>, exited: () => boolean } {
  let settled = false
  const promise = new Promise<ExitState>(resolve => {
    child.on('error', error => {
      // A failed spawn never owned a process. After spawn, an error may
      // instead mean a signal could not be delivered. Wait for actual exit.
      if (child.pid !== undefined) return
      settled = true
      resolve({ code: null, signal: null, error })
    })
    child.once('exit', (code, signal) => {
      settled = true
      resolve({ code, signal })
    })
  })
  return { promise, exited: () => settled }
}

type ObservedExit = ReturnType<typeof observeExit>

/** A losing grace timer must not keep the process alive after a prompt exit. */
async function waitForExit(exit: ObservedExit, sleep: RuntimeDependencies['sleep'], graceMs: number): Promise<void> {
  const waiting = new AbortController()
  try {
    await Promise.race([exit.promise, sleep(graceMs, waiting.signal)])
  } finally {
    waiting.abort()
  }
}

async function terminate(child: ChildProcess, exit: ObservedExit, sleep: RuntimeDependencies['sleep']): Promise<void> {
  if (exit.exited()) return
  child.kill('SIGTERM')
  await waitForExit(exit, sleep, STOP_GRACE_MS)
  if (!exit.exited()) {
    child.kill('SIGKILL')
    await waitForExit(exit, sleep, 1_000)
  }
  if (!exit.exited()) throw new Error('dsh-llm-mlx: could not confirm managed server shutdown')
}

/** Also interrupt waits on injected probes which ignore the optional signal. */
function interruptible<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    const detach = () => signal.removeEventListener('abort', abort)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    pending.then(value => { detach(); resolve(value) }, error => { detach(); reject(error) })
  })
}

function exitDescription(state: ExitState): string {
  if (state.error !== undefined) return state.error.message
  if (state.signal !== null) return `signal ${state.signal}`
  return `exit code ${String(state.code)}`
}

/** Reuse a healthy loopback server or start and own one local MLX server process. */
export async function ensureMlxRuntime(
  config: ResolvedConfig,
  logger: RuntimeLogger,
  dependencies: RuntimeDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<RuntimeHandle> {
  signal?.throwIfAborted()
  const endpoint = endpointFor(config)
  const healthUrl = healthUrlFor(config)
  const healthy = await interruptible(dependencies.isHealthy(healthUrl, signal), signal)
  signal?.throwIfAborted()
  if (healthy) {
    if (config.modelPath !== undefined) {
      const identity = await interruptible(dependencies.verifyModel(endpoint, config.modelPath, signal), signal)
      signal?.throwIfAborted()
      if (identity !== 'matched') {
        throw new Error(identity === 'mismatched'
          ? `dsh-llm-mlx: healthy server at ${endpoint} reports a different model; existing process was not changed`
          : `dsh-llm-mlx: cannot verify configured modelPath at ${endpoint}; existing process was not changed`)
      }
    }
    logger.info(`dsh-llm-mlx: reusing healthy loopback server at ${endpoint}`)
    return { mode: 'reused', endpoint, dispose: async () => undefined }
  }

  if (!config.autoStart) {
    logger.warn(`dsh-llm-mlx: no healthy server at ${endpoint}; configure one or enable managed startup`)
    return { mode: 'disabled', endpoint, dispose: async () => undefined }
  }
  if (dependencies.platform !== 'darwin' || dependencies.arch !== 'arm64') {
    throw new Error('dsh-llm-mlx: managed MLX startup requires Apple-silicon macOS')
  }
  if (config.modelPath === undefined) {
    throw new Error('dsh-llm-mlx: modelPath is required for managed startup')
  }
  const occupied = await interruptible(dependencies.isPortOpen(config.host, config.port, signal), signal)
  signal?.throwIfAborted()
  if (occupied) {
    throw new Error(`dsh-llm-mlx: loopback port ${String(config.port)} is occupied by a non-healthy service`)
  }

  await interruptible(dependencies.inspectModel(config.modelPath), signal)
  signal?.throwIfAborted()
  const cacheDirectory = join(tmpdir(), 'dsh-llm-mlx-hf-cache')
  await interruptible(dependencies.makeCacheDirectory(cacheDirectory), signal)
  signal?.throwIfAborted()
  const child = dependencies.spawnProcess(config.pythonExecutable, buildServerArgs(config), {
    ...process.env,
    HF_HUB_CACHE: process.env.HF_HUB_CACHE ?? cacheDirectory,
  })
  child.stderr?.resume()
  const exit = observeExit(child)
  const dispose = onceDispose(() => terminate(child, exit, dependencies.sleep))
  const deadline = dependencies.now() + config.startupTimeoutMs
  const timeout = new Error(`dsh-llm-mlx: ${config.serverEngine} server did not become healthy with the configured model within ${String(config.startupTimeoutMs)} ms`)
  const stopped = (state: ExitState) => new Error(
    `dsh-llm-mlx: ${config.serverEngine} server stopped during startup (${exitDescription(state)})`,
  )
  const startup = new AbortController()
  const checking = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal
  const alarm = setTimeout(() => startup.abort(timeout), config.startupTimeoutMs)
  void exit.promise.then(state => { if (!startup.signal.aborted) startup.abort(stopped(state)) })

  // A queued timer may run after an already-resolved network callback.
  // Check the clock after each stage, including the final identity lookup.
  const remaining = (): number => {
    checking.throwIfAborted()
    const ms = deadline - dependencies.now()
    if (ms <= 0) throw timeout
    return ms
  }
  try {
    while (true) {
      remaining()
      const healthy = await interruptible(dependencies.isHealthy(healthUrl, checking), checking)
      remaining()
      if (healthy) {
        const identity = await interruptible(dependencies.verifyModel(endpoint, config.modelPath, checking), checking)
        remaining()
        if (exit.exited()) throw stopped(await exit.promise)
        if (identity === 'mismatched') {
          throw new Error(`dsh-llm-mlx: server at ${endpoint} reports a different model during managed startup`)
        }
        if (identity === 'matched') {
          logger.info(`dsh-llm-mlx: managed loopback server is healthy with the configured model at ${endpoint}`)
          return { mode: 'spawned', endpoint, ...(child.pid === undefined ? {} : { pid: child.pid }), dispose }
        }
      }
      const wait = Math.min(HEALTH_POLL_MS, remaining())
      await interruptible(dependencies.sleep(wait, checking), checking)
    }
  } catch (error) {
    const reason = checking.aborted ? checking.reason : error
    startup.abort()
    await dispose()
    throw reason
  } finally {
    clearTimeout(alarm)
    startup.abort()
  }
}
