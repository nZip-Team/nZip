import './env'
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'

import { quickDelay } from '../Server/Scripts/Shared/Backoff'
import { GallerySocket } from '../Server/Scripts/Shared/Socket'

type Listener = (event: { code?: number; data?: string }) => void

class FakeSocket {
  static OPEN = 1
  static instances: FakeSocket[] = []
  readyState = 0
  binaryType = ''
  private listeners = new Map<string, Listener[]>()

  constructor(public readonly url: string) {
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {}
  send(): void {}

  emit(type: string, event: { code?: number; data?: string } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

interface Timer {
  run: () => void
  ms: number
}

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realFetch = globalThis.fetch
const realWebSocket = globalThis.WebSocket
let timers: Timer[]
let serverStatus: number | 'down'

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  setSystemTime(new Date('2026-01-01T00:00:00Z'))
  FakeSocket.instances = []
  timers = []
  serverStatus = 'down'
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  globalThis.setTimeout = ((run: () => void, ms: number) => {
    timers.push({ run, ms })
    return timers.length
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = (() => {}) as typeof clearTimeout
  globalThis.fetch = (async () => {
    if (serverStatus === 'down') throw new TypeError('Failed to fetch')
    return new Response('x', { status: serverStatus })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  globalThis.fetch = realFetch
  globalThis.WebSocket = realWebSocket
  setSystemTime()
})

/** A started socket with its first connection open; returns the helpers to drive it */
function openSocket() {
  const log = { reconnecting: [] as number[], closed: [] as number[], opens: [] as boolean[] }
  const session = new GallerySocket('ws://x/ws/g/1', {
    open: (reconnected) => log.opens.push(reconnected),
    message: () => {},
    reconnecting: (attempt) => log.reconnecting.push(attempt),
    closed: ({ code }) => log.closed.push(code)
  })
  session.start()
  const current = () => FakeSocket.instances[FakeSocket.instances.length - 1]!
  current().emit('open')

  /** The current connection closes, then the pending timer fires; returns the wait it had */
  const drop = async (code: number): Promise<number> => {
    current().emit('close', { code })
    await flush()
    const timer = timers.pop()
    if (!timer) throw new Error('no reconnect scheduled')
    timer.run()
    return timer.ms
  }
  return { log, current, drop, session }
}

describe('quickDelay', () => {
  test('is a second with up to 10% jitter', () => {
    expect(quickDelay(() => 0)).toBe(1000)
    expect(quickDelay(() => 0.5)).toBe(1050)
    expect(quickDelay(() => 0.999)).toBeLessThanOrEqual(1100)
  })
})

describe('GallerySocket reconnect pace', () => {
  test('a restart close retries every second until the server is back', async () => {
    const { log, current, drop } = openSocket()
    const waits = [await drop(1012)]
    // The server is down for three more tries, then answers
    for (let i = 0; i < 3; i++) waits.push(await drop(1006))
    current().emit('open')

    expect(waits).toHaveLength(4)
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(1000)
      expect(wait).toBeLessThanOrEqual(1100)
    }
    expect(log.opens).toEqual([false, true])
    expect(log.closed).toEqual([])
  })

  test('going away (1001) is a restart too', async () => {
    const { drop } = openSocket()
    expect(await drop(1001)).toBeLessThanOrEqual(1100)
  })

  test('after the quick window failed tries use the slow schedule', async () => {
    const { drop } = openSocket()
    expect(await drop(1012)).toBeLessThanOrEqual(1100)
    setSystemTime(new Date(Date.now() + 11_000))
    const first = await drop(1006)
    const second = await drop(1006)
    expect(first).toBeGreaterThanOrEqual(1000)
    expect(first).toBeLessThanOrEqual(1250)
    expect(second).toBeGreaterThanOrEqual(5000)
    expect(second).toBeLessThanOrEqual(6250)
  })

  test('a try the server answered but refused ends the quick pace', async () => {
    const { drop } = openSocket()
    expect(await drop(1012)).toBeLessThanOrEqual(1100)
    serverStatus = 200
    const first = await drop(1006)
    const second = await drop(1006)
    expect(first).toBeGreaterThanOrEqual(1000)
    expect(first).toBeLessThanOrEqual(1250)
    expect(second).toBeGreaterThanOrEqual(5000)
  })

  test('a proxy error page during the restart keeps the quick pace', async () => {
    const { drop } = openSocket()
    await drop(1012)
    serverStatus = 502
    for (let i = 0; i < 3; i++) expect(await drop(1006)).toBeLessThanOrEqual(1100)
  })

  test('a challenge of the edge on /healthz (Cloudflare answers 403) keeps the quick pace', async () => {
    const { drop } = openSocket()
    await drop(1012)
    serverStatus = 403
    for (let i = 0; i < 2; i++) expect(await drop(1006)).toBeLessThanOrEqual(1100)
  })

  test('a quick window allows two failed tries, then the slow schedule takes over', async () => {
    const { drop } = openSocket()
    await drop(1012)
    serverStatus = 403
    const waits = []
    for (let i = 0; i < 4; i++) waits.push(await drop(1006))
    expect(waits[0]).toBeLessThanOrEqual(1100)
    expect(waits[1]).toBeLessThanOrEqual(1100)
    expect(waits[2]).toBeLessThanOrEqual(1250)
    expect(waits[3]).toBeGreaterThanOrEqual(5000)
  })

  test('a connection that drops without a close frame (1006, as WebKit reports a restart) retries quickly too', async () => {
    const { drop } = openSocket()
    for (let i = 0; i < 4; i++) expect(await drop(1006)).toBeLessThanOrEqual(1100)
  })

  test('any other close keeps the existing schedule', async () => {
    const { drop } = openSocket()
    const waits = [await drop(1000)]
    for (let i = 0; i < 2; i++) waits.push(await drop(1006))
    expect(waits[0]).toBeLessThanOrEqual(1250)
    expect(waits[1]).toBeGreaterThanOrEqual(5000)
    expect(waits[2]).toBeGreaterThanOrEqual(10_000)
  })

  test('a server error close is final', async () => {
    const { current, log } = openSocket()
    current().emit('close', { code: 1011 })
    await flush()
    expect(timers).toHaveLength(0)
    expect(log.closed).toEqual([1011])
  })

  test('a connection that never opened is reported without retries', async () => {
    const log: number[] = []
    const session = new GallerySocket('ws://x/ws/g/1', { open: () => {}, message: () => {}, closed: ({ code }) => log.push(code) })
    session.start()
    FakeSocket.instances[0]!.emit('close', { code: 1006 })
    await flush()
    expect(timers).toHaveLength(0)
    expect(log).toEqual([1006])
  })
})
