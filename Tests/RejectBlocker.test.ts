import './env'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Hono } from 'hono'

import type { AppEnv } from '../Server/Render'
import type WebSocketHandler from '../Server/WebSocket'
import { reconnectDelay } from '../Server/Scripts/Shared/Backoff'
import registerWebSocket from '../Server/Routes/WS'
import { wsClientsBlocked, wsUpgradeRejected } from '../Server/Tools/Metrics'
import RejectBlocker from '../Server/Tools/RejectBlocker'

describe('RejectBlocker', () => {
  test('blocks a client that retries before its wait is over, for the block time', () => {
    let now = 1_000_000
    const blocker = new RejectBlocker(3, 60_000, 600_000, () => now)
    // The first refusal only hands out the wait; the next ones came too early
    expect(blocker.reject('a', 6)).toBe(false)
    now += 1000
    expect(blocker.reject('a', 6)).toBe(false)
    now += 1000
    expect(blocker.reject('a', 6)).toBe(false)
    expect(blocker.blockedSeconds('a')).toBe(0)
    now += 1000
    expect(blocker.reject('a', 6)).toBe(true)
    expect(blocker.blockedSeconds('a')).toBe(600)
    expect(blocker.blockedSeconds('b')).toBe(0)

    now += 100_000
    expect(blocker.blockedSeconds('a')).toBe(500)
    now += 500_000
    expect(blocker.blockedSeconds('a')).toBe(0)
  })

  test('a client that waits as told is never blocked, however often it is refused', () => {
    let now = 0
    const blocker = new RejectBlocker(2, 60_000, 600_000, () => now)
    for (let i = 0; i < 200; i++) {
      expect(blocker.reject('a', 6)).toBe(false)
      now += 6000
    }
    expect(blocker.blockedSeconds('a')).toBe(0)
  })

  test('early retries spread over more than the window do not add up', () => {
    let now = 0
    const blocker = new RejectBlocker(3, 60_000, 600_000, () => now)
    for (let i = 0; i < 10; i++) {
      expect(blocker.reject('a', 60)).toBe(false)
      now += 30_000
    }
    expect(blocker.blockedSeconds('a')).toBe(0)
  })

  test('a block does not extend while it lasts and starts counting again after it', () => {
    let now = 0
    const blocker = new RejectBlocker(2, 60_000, 600_000, () => now)
    blocker.reject('a', 6)
    blocker.reject('a', 6)
    expect(blocker.reject('a', 6)).toBe(true)
    now += 10_000
    expect(blocker.reject('a', 6)).toBe(false)
    expect(blocker.blockedSeconds('a')).toBe(590)
    now += 600_000
    expect(blocker.reject('a', 6)).toBe(false)
    expect(blocker.reject('a', 6)).toBe(false)
    expect(blocker.reject('a', 6)).toBe(true)
  })

  test('every address of one IPv6 /64 is one client, so rotating addresses does not escape a block', () => {
    let now = 0
    const blocker = new RejectBlocker(3, 60_000, 600_000, () => now)
    expect(blocker.reject('2001:db8:1:2::1', 6)).toBe(false)
    expect(blocker.reject('2001:db8:1:2:aaaa::2', 6)).toBe(false)
    expect(blocker.reject('2001:db8:1:2:bbbb:cccc::3', 6)).toBe(false)
    expect(blocker.reject('2001:db8:1:2:dddd::4', 6)).toBe(true)
    expect(blocker.blockedSeconds('2001:db8:1:2:eeee::5')).toBe(600)
    expect(blocker.blockedSeconds('2001:db8:1:3::1')).toBe(0)
  })

  test('IPv4 clients stay one per address', () => {
    let now = 0
    const blocker = new RejectBlocker(1, 60_000, 600_000, () => now)
    blocker.reject('203.0.113.7', 6)
    expect(blocker.reject('203.0.113.7', 6)).toBe(true)
    expect(blocker.blockedSeconds('203.0.113.7')).toBe(600)
    expect(blocker.blockedSeconds('203.0.113.8')).toBe(0)
  })

  test('a limit of 0 never blocks', () => {
    const blocker = new RejectBlocker(0, 60_000, 600_000)
    for (let i = 0; i < 20; i++) expect(blocker.reject('a', 6)).toBe(false)
  })
})

/** A fresh /ws/g/:id route (own limiter and blocker); each request comes from `address` unless it names another */
function wsRoute(address: string): (path: string, from?: string) => Promise<Response> {
  const hono = new Hono<AppEnv>()
  hono.use(async (c, next) => {
    c.set('language', 'en_us')
    await next()
  })
  registerWebSocket(hono, { handler: { handle: () => ({}) } as unknown as WebSocketHandler })
  return async (path, from = address) => hono.request(path, undefined, { upgrade: () => false, requestIP: () => ({ address: from, family: from.includes(':') ? 'IPv6' : 'IPv4', port: 40000 }) })
}

const retryAfter = (response: Response) => Number(response.headers.get('retry-after'))

describe('/ws/g/:id rejects', () => {
  afterEach(() => setSystemTime())

  test('refused upgrades carry Retry-After, and a client that ignores it is blocked for ten minutes', async () => {
    const ask = wsRoute('198.51.100.7')
    const blockedBefore = wsClientsBlocked.get()
    const limitedBefore = wsUpgradeRejected.get({ reason: 'rate_limit' })
    const blockedRejectsBefore = wsUpgradeRejected.get({ reason: 'blocked' })

    // Ten upgrades fit the limit; whatever they answer, they are not 429
    for (let i = 0; i < 10; i++) expect((await ask('/ws/g/123')).status).not.toBe(429)

    // The next five are refused with the wait for the next token; the first hands it out, the other four ignore it
    for (let i = 0; i < 5; i++) {
      const refused = await ask('/ws/g/123')
      expect(refused.status).toBe(429)
      expect(retryAfter(refused)).toBeGreaterThan(0)
      expect(retryAfter(refused)).toBeLessThanOrEqual(60)
    }
    const last = await ask('/ws/g/123')
    expect(last.status).toBe(429)
    expect(retryAfter(last)).toBe(600)

    const again = await ask('/ws/g/123')
    expect(again.status).toBe(429)
    expect(retryAfter(again)).toBeGreaterThan(595)

    expect(wsClientsBlocked.get() - blockedBefore).toBe(1)
    expect(wsUpgradeRejected.get({ reason: 'rate_limit' }) - limitedBefore).toBe(6)
    expect(wsUpgradeRejected.get({ reason: 'blocked' }) - blockedRejectsBefore).toBe(1)
  })

  test('a client that waits for Retry-After before every retry is never blocked', async () => {
    setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const ask = wsRoute('198.51.100.20')
    const blockedBefore = wsClientsBlocked.get()
    for (let i = 0; i < 10; i++) await ask('/ws/g/123')

    let refusals = 0
    for (let i = 0; i < 60; i++) {
      const response = await ask('/ws/g/123')
      if (response.status !== 429) continue
      refusals++
      expect(retryAfter(response)).toBeLessThanOrEqual(60)
      setSystemTime(new Date(Date.now() + retryAfter(response) * 1000))
    }
    expect(refusals).toBeGreaterThan(0)
    expect(wsClientsBlocked.get() - blockedBefore).toBe(0)
  })

  test('15 gallery tabs opened within a minute are not blocked and connect after the wait', async () => {
    // All at once, then one a second; the limit refills a token every 6 seconds
    for (const [gap, refusedTabs] of [
      [0, 5],
      [1000, 3]
    ] as const) {
      setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const ask = wsRoute(`198.51.100.${30 + gap / 1000}`)
      const blockedBefore = wsClientsBlocked.get()
      const refused: Response[] = []
      for (let tab = 0; tab < 15; tab++) {
        setSystemTime(new Date(Date.now() + gap))
        const response = await ask('/ws/g/123')
        if (response.status === 429) refused.push(response)
      }
      expect(refused.length).toBe(refusedTabs)
      for (const response of refused) expect(retryAfter(response)).toBeLessThanOrEqual(60)

      // Each refused tab retries after its wait and gets in
      setSystemTime(new Date(Date.now() + 60_000))
      for (let tab = 0; tab < refusedTabs; tab++) expect((await ask('/ws/g/123')).status).not.toBe(429)
      expect(wsClientsBlocked.get() - blockedBefore).toBe(0)
    }
  })

  test('a neighbour in the same /24 using up the limit does not get you blocked, and only the one ignoring the wait is', async () => {
    setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const ask = wsRoute('198.51.100.40')
    const blockedBefore = wsClientsBlocked.get()
    const neighbour = '198.51.100.41'

    // The neighbour takes every token the moment it refills, so we are refused each time we ask and wait as told
    for (let i = 0; i < 12; i++) await ask('/ws/g/123', neighbour)
    let refusals = 0
    for (let i = 0; i < 40; i++) {
      const response = await ask('/ws/g/123')
      expect(response.status).toBe(429)
      refusals++
      expect(retryAfter(response)).toBeLessThanOrEqual(60)
      setSystemTime(new Date(Date.now() + retryAfter(response) * 1000))
      await ask('/ws/g/123', neighbour)
    }
    expect(refusals).toBe(40)
    expect(wsClientsBlocked.get() - blockedBefore).toBe(0)

    // A neighbour that ignores the wait is the one that gets blocked
    for (let i = 0; i < 12; i++) await ask('/ws/g/123', neighbour)
    expect(wsClientsBlocked.get() - blockedBefore).toBe(1)
    expect(retryAfter(await ask('/ws/g/123', neighbour))).toBeGreaterThan(500)
    setSystemTime(new Date(Date.now() + 10_000))
    const own = await ask('/ws/g/123')
    if (own.status === 429) expect(retryAfter(own)).toBeLessThanOrEqual(60)
  })

  test('a proxy address that came without a client header is rate limited but never blocked, so one visitor cannot lock out the rest', async () => {
    for (const address of ['10.1.2.3', 'fd12::5']) {
      const ask = wsRoute(address)
      const blockedBefore = wsClientsBlocked.get()
      for (let i = 0; i < 10; i++) expect((await ask('/ws/g/123')).status).not.toBe(429)
      for (let i = 0; i < 10; i++) {
        const refused = await ask('/ws/g/123')
        expect(refused.status).toBe(429)
        expect(retryAfter(refused)).toBeLessThanOrEqual(60)
      }
      expect(wsClientsBlocked.get() - blockedBefore).toBe(0)
    }
  })
})

describe('reconnectDelay', () => {
  test('starts quick, grows and stays at a minute', () => {
    const none = () => 0
    expect([0, 1, 2, 3, 4, 5, 6, 50].map((attempt) => reconnectDelay(attempt, none))).toEqual([1000, 5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000])
  })

  test('spreads tabs by up to a quarter and never waits less than the step', () => {
    expect(reconnectDelay(1, () => 0.999)).toBeLessThanOrEqual(6250)
    expect(reconnectDelay(1, () => 0.5)).toBe(5625)
    expect(reconnectDelay(-3, () => 0)).toBe(1000)
  })

  test('refused reconnects of one tab stay under the block threshold in a minute', () => {
    let at = 0
    const times: number[] = []
    for (let attempt = 0; attempt < 8; attempt++) {
      at += reconnectDelay(attempt, () => 0)
      times.push(at)
    }
    expect(times.filter((time) => time < 60_000).length).toBeLessThan(5)
  })
})

describe('/ws/g/:id client', () => {
  /** The client tag the route hands to the download handler for an upgrade from `address` */
  async function tagOf(address: string): Promise<string> {
    let tag = ''
    const hono = new Hono<AppEnv>()
    registerWebSocket(hono, {
      handler: {
        handle: (_id: string, ip: string) => {
          tag = ip
          return {}
        }
      } as unknown as WebSocketHandler
    })
    await hono.request('/ws/g/123', { headers: { upgrade: 'websocket' } }, { upgrade: () => false, requestIP: () => ({ address, family: address.includes(':') ? 'IPv6' : 'IPv4', port: 40000 }) })
    return tag
  }

  test('every address of one IPv6 /64 is one client, so the hourly cap and the per-client limits hold across rotation', async () => {
    const tag = await tagOf('2001:db8:1:2::a')
    expect(tag).not.toBe('')
    expect(await tagOf('2001:db8:1:2:ffff:1:2:3')).toBe(tag)
    expect(await tagOf('2001:db8:1:3::a')).not.toBe(tag)
  })

  test('IPv4 clients stay one per address', async () => {
    expect(await tagOf('198.51.100.7')).not.toBe(await tagOf('198.51.100.8'))
  })
})
