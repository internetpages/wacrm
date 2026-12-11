import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hook-level test without a DOM: a minimal React stand-in runs the hook the
// way React does (state by call order, effects after render when their deps
// change, cleanups before re-run). Enough to pin the re-check triggers.

type Effect = { deps: unknown[] | undefined; cleanup?: void | (() => void) }

const r = vi.hoisted(() => ({
  states: [] as unknown[],
  effects: [] as { deps: unknown[] | undefined; cleanup?: void | (() => void) }[],
  pending: [] as { index: number; fn: () => void | (() => void); deps: unknown[] | undefined }[],
  cursor: 0,
  effectCursor: 0,
  rerender: () => {},
}))

vi.mock('react', () => {
  const changed = (a: unknown[] | undefined, b: unknown[] | undefined) =>
    !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))
  return {
    useState: <T,>(init: T | (() => T)) => {
      const i = r.cursor++
      if (!(i in r.states)) r.states[i] = typeof init === 'function' ? (init as () => T)() : init
      const set = (next: T | ((prev: T) => T)) => {
        const value = typeof next === 'function' ? (next as (p: T) => T)(r.states[i] as T) : next
        if (Object.is(value, r.states[i])) return
        r.states[i] = value
        r.rerender()
      }
      return [r.states[i] as T, set]
    },
    useRef: <T,>(init: T) => {
      const i = r.cursor++
      if (!(i in r.states)) r.states[i] = { current: init }
      return r.states[i]
    },
    useCallback: <T,>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const i = r.effectCursor++
      const prev = r.effects[i] as Effect | undefined
      if (!prev || changed(prev.deps, deps)) r.pending.push({ index: i, fn, deps })
    },
  }
})

const h = vi.hoisted(() => ({
  config: null as Record<string, unknown> | null,
  configReads: 0,
}))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-conn-1' } } } }) },
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = () => b
      b.maybeSingle = async () => {
        if (table === 'profiles') return { data: { account_id: 'acc-conn-1' }, error: null }
        h.configReads += 1
        return { data: h.config, error: null }
      }
      return b
    },
  }),
}))

import { useWhatsappConnection } from './use-whatsapp-connection'
import { OPENWA_RECHECK_MS } from '@/lib/inbox/whatsapp-connection'

// Called from the fake renderer below, which plays React's role.
const runHook = useWhatsappConnection
let props = { resyncToken: 0 }
let result: ReturnType<typeof useWhatsappConnection>

function render() {
  r.cursor = 0
  r.effectCursor = 0
  result = runHook(props.resyncToken)
  const run = r.pending.splice(0)
  for (const e of run) {
    const prev = r.effects[e.index]
    if (prev && typeof prev.cleanup === 'function') prev.cleanup()
    r.effects[e.index] = { deps: e.deps, cleanup: e.fn() }
  }
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  r.states = []
  r.effects = []
  r.pending = []
  r.rerender = () => render()
  props = { resyncToken: 0 }
  h.configReads = 0
})

afterEach(() => {
  for (const e of r.effects) if (e && typeof e.cleanup === 'function') e.cleanup()
  vi.useRealTimers()
})

describe('useWhatsappConnection', () => {
  it('shows the OpenWA banner once a session drops after load, on the resync trigger', async () => {
    h.config = { status: 'disconnected', channel: 'openwa', openwa_status: 'ready' }
    render()
    await flush()
    expect(result).toMatchObject({ channel: 'openwa', connected: true })

    // The session drops mid-day; the tab comes back into view.
    h.config = { ...h.config, openwa_status: 'disconnected' }
    props = { resyncToken: 1 }
    render()
    await flush()

    expect(result.connected).toBe(false)
  })

  it('re-checks an OpenWA account periodically while the tab stays open', async () => {
    h.config = { status: 'disconnected', channel: 'openwa', openwa_status: 'ready' }
    render()
    await flush()
    const reads = h.configReads

    h.config = { ...h.config, openwa_status: 'disconnected' }
    await vi.advanceTimersByTimeAsync(OPENWA_RECHECK_MS)
    await flush()

    expect(h.configReads).toBeGreaterThan(reads)
    expect(result.connected).toBe(false)
  })

  it('marks the number not connected when a send reports not_connected', async () => {
    h.config = { status: 'disconnected', channel: 'openwa', openwa_status: 'ready' }
    render()
    await flush()

    result.markNotConnected()

    expect(result.connected).toBe(false)
  })

  it('keeps the Meta banner check once-per-mount (no re-check on resync, no polling)', async () => {
    h.config = { status: 'connected', channel: 'meta', openwa_status: null }
    render()
    await flush()
    expect(result).toMatchObject({ channel: 'meta', connected: true })
    expect(h.configReads).toBe(1)

    props = { resyncToken: 1 }
    render()
    await vi.advanceTimersByTimeAsync(OPENWA_RECHECK_MS * 3)
    await flush()

    expect(h.configReads).toBe(1)
  })
})
