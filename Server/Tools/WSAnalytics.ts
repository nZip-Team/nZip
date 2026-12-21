import Config from '../../Config'

import Log from './Log'

const FLUSH_MS = 60_000
const REQUEST_TIMEOUT_MS = 5_000
const WEBSITE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

type Rejection = 'rate_limit' | 'blocked'
export type RejectionTracker = ((reason: Rejection) => void) & { flush: () => Promise<void> }

// The collector drops user agents that isbot() matches, so the agent starts like a browser
export function trackerUserAgent(version: string): string {
  return `Mozilla/5.0 (X11; Linux x86_64) nZip/${version}`
}

function trackerTarget(snippet: string, site: URL): { endpoint: URL; website: string } | undefined {
  for (const [script] of snippet.matchAll(/<script\b[^>]*>/gi)) {
    const attr = (name: string) => new RegExp(String.raw`\s${name}\s*=\s*(["'])(.*?)\1`, 'i').exec(script)?.[2]
    const website = attr('data-website-id')
    const src = attr('src')
    if (!website || !WEBSITE_ID.test(website) || !src) continue

    const host = attr('data-host-url')
    const base = host ? new URL(host, site).href.replace(/\/+$/, '') : new URL(src, site).origin
    const endpoint = new URL(`${base}/api/send`)
    if (endpoint.protocol === 'https:' || endpoint.protocol === 'http:') return { endpoint, website }
  }
}

/** Sends upgrade counts through the same collector as the browser tracker. */
export function wsRejectionTracker(snippet: string, origin: string, flushMs = FLUSH_MS): RejectionTracker | undefined {
  if (!snippet) return
  let site: URL
  let target: ReturnType<typeof trackerTarget>
  try {
    site = new URL(origin)
    target = trackerTarget(snippet, site)
  } catch {
    return
  }
  if (!target) return
  const { endpoint, website } = target
  let rateLimited = 0
  let blocked = 0
  const userAgent = trackerUserAgent(Config.version)
  let timer: ReturnType<typeof setTimeout> | undefined

  const flush = async () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (rateLimited + blocked === 0) return
    const data = { count: rateLimited + blocked, rate_limited: rateLimited, blocked }
    rateLimited = blocked = 0
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
        body: JSON.stringify({ type: 'event', payload: { website, userAgent, hostname: site.hostname, url: '/ws/g', tag: 'server', name: 'ws_rejected', data } }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      await response.body?.cancel()
      if (!response.ok) Log.warn(`WebSocket rejection analytics: HTTP ${response.status}`)
    } catch {
      Log.warn('WebSocket rejection analytics: collector unavailable')
    }
  }

  const track = (reason: Rejection) => {
    if (reason === 'rate_limit') rateLimited++
    else blocked++
    timer ??= setTimeout(() => void flush(), flushMs).unref()
  }
  return Object.assign(track, { flush })
}
