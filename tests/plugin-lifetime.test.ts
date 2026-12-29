import type { Context } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.js'
import { ensureMlxRuntime, type RuntimeHandle } from '../src/runtime.js'
import { startCcSwitchCompatibilityProxy, type CcSwitchProxyHandle } from '../src/cc-switch-proxy.js'

vi.mock('../src/runtime.js', async original => ({
  ...await original<typeof import('../src/runtime.js')>(),
  ensureMlxRuntime: vi.fn(),
}))
vi.mock('../src/cc-switch-proxy.js', async original => ({
  ...await original<typeof import('../src/cc-switch-proxy.js')>(),
  startCcSwitchCompatibilityProxy: vi.fn(),
}))

const runtime: RuntimeHandle = {
  mode: 'spawned', endpoint: 'http://127.0.0.1:19001/v1', dispose: vi.fn(async () => {}),
}
const proxy: CcSwitchProxyHandle = {
  endpoint: 'http://127.0.0.1:19002/v1', dispose: vi.fn(async () => {}),
}

type Stop = () => void | Promise<void>

// An async setup owns its returned disposer only once it has finished.
// Synchronous sibling effects can cancel it as soon as the owner goes away.
function mount() {
  const installed: (Stop | Promise<Stop | undefined>)[] = []
  const context = {
    effect: (setup: () => Stop | Promise<Stop | undefined>) => installed.push(setup()),
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as Context
  apply(context, { port: 19001, ccSwitchProxyPort: 19002 })
  return {
    ready: () => Promise.all(installed),
    stop: () => Promise.all(installed.map(async effect => {
      if (typeof effect === 'function') return effect()
      const dispose = await effect
      return dispose?.()
    })),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(ensureMlxRuntime).mockResolvedValue(runtime)
  vi.mocked(startCcSwitchCompatibilityProxy).mockResolvedValue(proxy)
})

describe('runtime and proxy ownership', () => {
  it('closes the managed runtime after proxy shutdown failure and reports the error', async () => {
    vi.mocked(proxy.dispose).mockRejectedValueOnce(new Error('proxy stop failed'))
    const owner = mount()
    await owner.ready()
    await expect(owner.stop()).rejects.toThrow(/proxy stop failed/)
    expect(runtime.dispose).toHaveBeenCalledOnce()
  })

  it('reclaims the runtime when the proxy cannot start', async () => {
    vi.mocked(startCcSwitchCompatibilityProxy).mockRejectedValueOnce(new Error('cannot start'))
    const owner = mount()
    await expect(owner.ready()).rejects.toThrow(/cannot start/)
    expect(runtime.dispose).toHaveBeenCalledOnce()
    expect(proxy.dispose).not.toHaveBeenCalled()
  })

  it('shares the same completed or in-flight shutdown across repeated calls', async () => {
    const owner = mount()
    await owner.ready()
    await Promise.all([owner.stop(), owner.stop()])
    expect(runtime.dispose).toHaveBeenCalledOnce()
    expect(proxy.dispose).toHaveBeenCalledOnce()
    expect(proxy.dispose).toHaveBeenCalledBefore(vi.mocked(runtime.dispose))
  })

  it('cancels during initial probing and never starts a proxy for a late runtime', async () => {
    let release!: (value: RuntimeHandle) => void
    let seen: AbortSignal | undefined
    vi.mocked(ensureMlxRuntime).mockImplementationOnce((_cfg, _log, _deps, signal) => {
      seen = signal
      return new Promise(resolve => { release = resolve })
    })
    const owner = mount()
    const done = owner.stop()
    const alreadyCancelled = seen?.aborted
    release(runtime)
    await done
    expect(alreadyCancelled).toBe(true)
    expect(runtime.dispose).toHaveBeenCalledOnce()
    expect(startCcSwitchCompatibilityProxy).not.toHaveBeenCalled()
  })

  it('reclaims both resources even if the proxy finishes setup after cancellation', async () => {
    let release!: (value: CcSwitchProxyHandle) => void
    let ready!: () => void
    const pending = new Promise<void>(resolve => { ready = resolve })
    vi.mocked(startCcSwitchCompatibilityProxy).mockImplementationOnce(() => new Promise(resolve => {
      ready()
      release = resolve
    }))
    const owner = mount()
    await pending
    const done = owner.stop()
    release(proxy)
    await done
    expect(proxy.dispose).toHaveBeenCalledOnce()
    expect(runtime.dispose).toHaveBeenCalledOnce()
  })
})
