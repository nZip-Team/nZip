import Bun from 'bun'
import { Hono } from 'hono'
import { websocket } from '@hono/bun'
import { getPath } from 'hono/utils/url'

import fs from 'fs'
import path from 'path'

import WebSocketHandler from './WebSocket'

import Config from '../Config'

import NH from './Tools/nh'
import Log, { clientTag } from './Tools/Log'
import { createClientTagger, isInternalRequest } from './Tools/ClientIP'
import { loadTrustedProxies } from './Tools/TrustedProxy'
import Metrics, { httpRequests, routeLabel } from './Tools/Metrics'
import { buildContentSecurityPolicy, createResponseHeaders } from './Tools/SecurityHeaders'
import { PRECONNECT_LINK } from './Tools/Preconnect'

import Pages from './Modules/Pages'
import Languages, { languageDetector, matchLanguage } from './Modules/Language'
import Scripts from './Modules/Scripts'
import { Core } from './Modules/Core'
import LiveReload from './Modules/LiveReload'
import ArchiveStore from './Storage'
import Lease from './Storage/Lease'
import { processID } from './Runtime'

import { watchForReloads, type AppEnv } from './Render'
import registerPages from './Routes/Pages'
import registerSearch from './Routes/Search'
import registerDownload, { activeDownloads, waitForDownloads } from './Routes/Download'
import registerStatic, { createStaticServer } from './Routes/Static'
import registerWebSocket from './Routes/WS'

const appDir = path.join(process.cwd(), 'App')
// Decoded paths can carry newlines; the log gets them back in URL form so one request stays one line
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g

const downloadDir = path.join(process.cwd(), fs.existsSync(path.join(process.cwd(), 'Server')) ? 'Server' : '', 'Cache', 'Downloads')
if (!fs.existsSync(downloadDir)) {
  fs.mkdirSync(downloadDir, { recursive: true })
}

// Not worth a log line each: the load balancer and Prometheus poll these
const QUIET_PATHS = new Set(['/healthz', '/metrics'])
/** What a request leaves for the access log */
interface RequestLogEntry {
  method: string
  path: string
  status: number
  /** Address of the TCP peer */
  remote: string | undefined
  headers: Headers
}

// Download links run on after the drain, as long as the stop budget allows
const DOWNLOAD_GRACE_MS = 15000

/**
 * Start the server
 */
export default async (): Promise<() => Promise<void>> => {
  const nh = new NH(Config.apiHost)

  const core = new Core()
  await core.start()
  const sessionStore = core.sessionStore

  const cacheDir = path.dirname(downloadDir)
  const archives = new ArchiveStore(downloadDir, cacheDir)
  if (archives.remote) {
    Log.info(`Archives are stored in S3 bucket ${Config.s3.bucket} (retention ${Config.archiveRetentionDays || '∞'} days, cap ${Config.archiveMaxGB || '∞'} GB)`)
  }
  const lease = new Lease(cacheDir, processID)

  const WSHandler = new WebSocketHandler(nh, downloadDir, sessionStore, core.downloadManager, archives, lease)

  if (Config.development) watchForReloads(appDir)

  Metrics.gauge('nzip_build_info', 'Version of this instance', () => [[{ version: Config.version }, 1]])
  Metrics.gauge('nzip_ws_sessions', 'Download sessions held by this instance', () => WSHandler.stats().sessions)
  Metrics.gauge('nzip_ws_clients', 'Open download page sockets', () => WSHandler.stats().clients)
  Metrics.gauge('nzip_downloads_in_flight', 'Galleries this instance is downloading', () => WSHandler.stats().downloads)
  Metrics.gauge('nzip_download_queue_length', 'Download starts waiting for a slot of this instance (MAX_ACTIVE_DOWNLOADS or MAX_DOWNLOADS_PER_IP), detected crawlers included', () => WSHandler.stats().queued)
  Metrics.gauge('nzip_clients_over_downloads_hour', 'Clients that started at least `over` downloads that needed a real download in the last hour (no IPs; shows where a MAX_DOWNLOADS_PER_IP_HOUR would bite)', () => WSHandler.heavyClients())
  Metrics.gauge('nzip_formats_in_flight', 'Archive formats this instance is packing', () => WSHandler.stats().packing)
  Metrics.gauge('nzip_download_streams_active', 'Archive downloads being sent', () => activeDownloads())
  Metrics.gauge('nzip_draining', '1 while this instance shuts down', () => (WSHandler.isDraining() ? 1 : 0))
  Metrics.gauge('nzip_core_up', '1 while both core workers run', () => (core.isAlive() ? 1 : 0))

  const contentSecurityPolicy = buildContentSecurityPolicy({ apiHost: Config.apiHost, imageHost: Config.imageHost, analytics: Config.analytics, override: Config.contentSecurityPolicy })
  const https = Config.httpHost.startsWith('https:')

  const supportedLanguages = Languages.getAvailableLanguages().map((l) => l.code)
  if (!supportedLanguages.includes('en_us')) supportedLanguages.push('en_us')

  const app = new Hono<AppEnv>()

  app.use(
    languageDetector({
      supportedLanguages,
      fallbackLanguage: 'en_us',
      lookupQueryString: 'lang',
      lookupCookie: 'language',
      lookupFromHeaderKey: 'accept-language',
      convertDetectedLanguage: (lang) => matchLanguage(lang, supportedLanguages),
      cookieOptions: {
        sameSite: 'Lax',
        httpOnly: false,
        secure: false,
        maxAge: 365 * 24 * 60 * 60
      }
    })
  )

  // 503 while draining or without a working core, so the load balancer routes elsewhere
  app.get('/healthz', async (c) => {
    if (WSHandler.isDraining()) return c.text('draining', 503)
    if (!(await core.ping(1500))) return c.text('core unavailable', 503)
    return c.text('ok')
  })

  // Internal only: requests through Cloudflare never get it
  app.get('/metrics', (c) => {
    if (!isInternalRequest(c)) return c.text('Not Found', 404)
    return c.body(Metrics.render(), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
  })

  registerPages(app, { nh, appDir })
  registerSearch(app, { nh })
  const flushRejections = registerWebSocket(app, { handler: WSHandler })
  registerDownload(app, { archives, downloadDir })
  registerStatic(app, { appDir })

  app.notFound((c) => c.redirect('/error'))

  Log.info('Starting nZip Server...')

  const serveStatic = createStaticServer(appDir)
  const proxyRules = loadTrustedProxies(Config.trustedProxies, () => {})
  const requestLog: RequestLogEntry[] = []
  const visitorTag = createClientTagger({ trustXForwardedFor: Config.trustXForwardedFor, rules: proxyRules }, clientTag)

  const flushRequestLog = () => {
    const entries = requestLog.splice(0)
    Log.infoLines(entries.map((entry) => `${entry.method} ${entry.path.replace(CONTROL_CHARS, encodeURIComponent)} ${entry.status} - ${visitorTag(entry.remote, entry.headers)}`))
  }

  const decorate = createResponseHeaders({ https, contentSecurityPolicy, preconnectLink: PRECONNECT_LINK })

  /** The headers every response carries, the request counter and the access log line */
  const finish = (req: Request, path: string, res: Response, remote: string | undefined): Response => {
    try {
      decorate(res, req, path)
    } catch {
      // Headers of this response are read-only
      res = new Response(res.body, res)
      decorate(res, req, path)
    }

    httpRequests.inc({ route: routeLabel(path), method: req.method, status: String(res.status) })
    if (!QUIET_PATHS.has(path)) {
      if (requestLog.push({ method: req.method, path, status: res.status, remote, headers: req.headers }) === 1) setImmediate(flushRequestLog)
    }
    return res
  }

  const handle = async (req: Request, server: { requestIP(req: Request): { address: string } | null }): Promise<Response> => {
    const path = getPath(req)
    // Bun loses the connection info once the response is sent
    const remote = QUIET_PATHS.has(path) ? undefined : server.requestIP(req)?.address

    const asset = serveStatic(req, path)
    const served = asset ? await asset : null
    if (served) return finish(req, path, served, remote)

    return finish(req, path, await app.fetch(req, server), remote)
  }

  const server = Bun.serve({
    port: Config.httpPort,
    fetch: handle,
    // Clients only send small JSON commands
    websocket: { ...websocket, maxPayloadLength: 4096 },
    reusePort: true,
    development: false,
    // No route takes a request body
    maxRequestBodySize: 64 * 1024
  })

  Log.success(`nZip running on ${Config.httpHost}/`)

  return async () => {
    Log.info('Shutting down server...')

    const started = Date.now()
    const budgetEnd = started + Config.shutdownBudgetMs

    // New requests already go to the other instance (/healthz says draining); finish what runs here
    try {
      await Promise.all([WSHandler.drain(Config.drainTimeoutMs), waitForDownloads(Math.min(started + Config.drainTimeoutMs + DOWNLOAD_GRACE_MS, budgetEnd - 5000))])
      Log.info(`Running downloads drained (${activeDownloads()} file download(s) still open)`)
    } catch (error) {
      Log.error(`Error draining downloads: ${error}`)
    }

    core.prepareForShutdown()

    try {
      await WSHandler.close()
      Log.info('WebSocket handler closed')
    } catch (error) {
      Log.error(`Error closing WebSocket handler: ${error}`)
    }

    try {
      const remaining = Math.max(budgetEnd - 5000 - Date.now(), 1000)
      const stopped = await Promise.race([server.stop(false).then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), remaining))])
      if (!stopped) await server.stop(true)
      Log.info('Server stopped')
    } catch (error) {
      Log.error(`Error stopping server: ${error}`)
    }

    // Last: the core finishes its own jobs, within what is left of the budget
    try {
      await core.close(Math.min(65000, Math.max(budgetEnd - Date.now(), 3000)))
      Log.info('Core closed')
    } catch (error) {
      Log.error(`Error closing core: ${error}`)
    }

    try {
      await flushRejections()
    } catch (error) {
      Log.error(`Error flushing WebSocket rejection analytics: ${error}`)
    }

    try {
      await sessionStore.close()
      Log.info('Session store closed')
    } catch (error) {
      Log.error(`Error closing session store: ${error}`)
    }

    archives.close()
    lease.close()

    for (const [name, close] of [
      ['language watcher', () => Languages.shutdown()],
      ['page watcher', () => Pages.shutdown()],
      ['live reload channel', () => LiveReload.shutdown()],
      ['script watcher', () => Scripts.shutdown()]
    ] as const) {
      try {
        close()
      } catch (error) {
        Log.error(`Error closing ${name}: ${error}`)
      }
    }

    Log.success('Shutdown complete')
  }
}
