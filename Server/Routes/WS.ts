import type { Hono } from 'hono'
import { upgradeWebSocket } from '@hono/bun'

import Config from '../../Config'

import LiveReload from '../Modules/LiveReload'
import type { AppEnv } from '../Render'
import type WebSocketHandler from '../WebSocket'
import { getIP, getRemoteAddress } from '../Tools/ClientIP'
import { canonicalGalleryID } from '../Tools/GalleryID'
import { clientTag } from '../Tools/Log'
import { rateLimited, wsClientsBlocked, wsUpgradeRejected } from '../Tools/Metrics'
import RateLimiter from '../Tools/RateLimiter'
import RejectBlocker from '../Tools/RejectBlocker'
import { wsRejectionTracker } from '../Tools/WSAnalytics'
import { isLoopbackAddress, isPrivateAddress, subscriberKey } from '../Tools/TrustedProxy'

export default function registerWebSocket(app: Hono<AppEnv>, deps: { handler: WebSocketHandler }): () => Promise<void> {
  if (Config.development) {
    app.get(
      '/dev/livereload',
      upgradeWebSocket(() => ({
        onOpen: (_evt, ws) => {
          if (ws.raw) LiveReload.add(ws.raw)
        },
        onClose: (_evt, ws) => {
          if (ws.raw) LiveReload.remove(ws.raw)
        }
      }))
    )
  }

  const trackRejection = wsRejectionTracker(Config.analytics, Config.httpHost)
  const limiter = Config.rateLimit > 0 ? new RateLimiter(Config.rateLimit, 60 * 1000) : null
  const blocker = limiter && Config.wsBlockRejects > 0 ? new RejectBlocker(Config.wsBlockRejects, 60 * 1000, Config.wsBlockSeconds * 1000) : null

  app.get(
    '/ws/g/:id',
    async (c, next) => {
      // The decoded param goes into an API path: /ws/g/..%2F..%2Fx must never get that far
      const id = canonicalGalleryID(c.req.param('id'))
      if (!id) return c.text('Bad Request', 400)

      // Local test clients, in development only: in production every request arrives from the proxy
      if (limiter && !(Config.development && isLoopbackAddress(getRemoteAddress(c)))) {
        const ip = getIP(c)
        // A private address is a proxy that came without a client header, shared by everyone behind it: limited, never blocked
        const block = ip === 'unknown' || isPrivateAddress(ip) ? null : blocker
        // A blocked client costs one map lookup per try
        const blocked = block?.blockedSeconds(ip) ?? 0
        if (blocked > 0) {
          wsUpgradeRejected.inc({ reason: 'blocked' })
          trackRejection?.('blocked')
          c.header('Retry-After', String(blocked))
          return c.text('Too Many Requests', 429)
        }
        if (!limiter.allow(ip)) {
          rateLimited.inc({ kind: 'ws_upgrade' })
          wsUpgradeRejected.inc({ reason: 'rate_limit' })
          trackRejection?.('rate_limit')
          // The limit is shared by the whole /24 or /64, so only a client that retries before this wait is over counts toward a block
          const wait = limiter.getRetryAfterSeconds(ip) || 60
          if (block?.reject(ip, wait)) wsClientsBlocked.inc()
          c.header('Retry-After', String(block?.blockedSeconds(ip) || wait))
          return c.text('Too Many Requests', 429)
        }
      }
      await next()
    },
    upgradeWebSocket((c) => {
      const ip = getIP(c)
      // One client per /64, as in the rate limit: the per-client download limits must not reset with each IPv6 address
      return deps.handler.handle(canonicalGalleryID(c.req.param('id'))!, clientTag(subscriberKey(ip)), ip === 'unknown' || isPrivateAddress(ip))
    })
  )

  return async () => void (await trackRejection?.flush())
}
