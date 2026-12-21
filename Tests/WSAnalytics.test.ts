import './env'
import { expect, test } from 'bun:test'

import Config from '../Config'
import { trackerUserAgent, wsRejectionTracker } from '../Server/Tools/WSAnalytics'

const website = '42a5d2b4-7481-4d19-9ff5-222dbaec75cb'
const site = 'https://nzip.example.test'

test('WebSocket rejection analytics use the configured collector and count both rejection reasons', async () => {
  const received = Promise.withResolvers<{ method: string; path: string; userAgent: string | null; body: unknown }>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      received.resolve({ method: req.method, path: new URL(req.url).pathname, userAgent: req.headers.get('user-agent'), body: await req.json() })
      return Response.json({})
    }
  })

  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) nZip/${Config.version}`
  try {
    const track = wsRejectionTracker(`<script defer src="${server.url}script.js" data-website-id='${website}'></script>`, site, 10)!
    track('rate_limit')
    track('rate_limit')
    track('blocked')
    expect(await received.promise).toEqual({
      method: 'POST',
      path: '/api/send',
      userAgent,
      body: { type: 'event', payload: { website, userAgent, hostname: 'nzip.example.test', url: '/ws/g', tag: 'server', name: 'ws_rejected', data: { count: 3, rate_limited: 2, blocked: 1 } } }
    })
  } finally {
    await server.stop()
  }
})

test('WebSocket rejection analytics require a compatible script snippet', () => {
  expect(wsRejectionTracker('', site)).toBeUndefined()
  expect(wsRejectionTracker('<script src="https://tracker.example.test/script.js"></script>', site)).toBeUndefined()
  expect(wsRejectionTracker(`<script src="data:text/javascript,script" data-website-id="${website}"></script>`, site)).toBeUndefined()
})

test('the analytics user agent is one the collector accepts', () => {
  // The collector drops agents that isbot() matches; this string was checked against it in the nZip API tree
  expect(trackerUserAgent('1.2.3')).toBe('Mozilla/5.0 (X11; Linux x86_64) nZip/1.2.3')
})

test('flush sends the pending counts at once and only when there are some', async () => {
  const bodies: { data: unknown }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      bodies.push({ data: ((await req.json()) as { payload: { data: unknown } }).payload.data })
      return Response.json({})
    }
  })

  try {
    const track = wsRejectionTracker(`<script src="${server.url}script.js" data-website-id="${website}"></script>`, site, 60_000)!
    await track.flush()
    expect(bodies).toEqual([])
    track('blocked')
    track('rate_limit')
    await track.flush()
    expect(bodies).toEqual([{ data: { count: 2, rate_limited: 1, blocked: 1 } }])
    await track.flush()
    expect(bodies).toHaveLength(1)
  } finally {
    await server.stop()
  }
})
