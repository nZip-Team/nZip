import path from 'path'
import type { Context, Hono } from 'hono'

import Config from '../../Config'

import { Page, type AppEnv } from '../Render'
import type ArchiveStore from '../Storage'
import type { ArchiveHandle } from '../Storage'
import { getIP } from '../Tools/ClientIP'
import Log from '../Tools/Log'
import { rateLimited } from '../Tools/Metrics'
import { getArchiveContentType, sanitizePath } from '../Tools/Paths'
import { ifRangeMatches, parseRangeHeader } from '../Tools/Range'
import RateLimiter from '../Tools/RateLimiter'

/** What a running Bun server offers: a request keeps its client address until the response has gone out */
type Host = { requestIP(request: Request): unknown }

let activeStreams = 0
let host: Host | null = null
// Requests whose body Bun sends itself (sendfile for files); there is no JS stream to watch
const sending = new Map<Request, string>()
// Open streams per client; 'unknown' is not counted
const streamsByIP = new Map<string, number>()
let pruneAt = 256

function isHost(value: unknown): value is Host {
  return typeof (value as Host | undefined)?.requestIP === 'function'
}

function hold(ip: string): void {
  if (ip !== 'unknown') streamsByIP.set(ip, (streamsByIP.get(ip) ?? 0) + 1)
}

function drop(ip: string): void {
  if (ip === 'unknown') return
  const left = (streamsByIP.get(ip) ?? 0) - 1
  if (left > 0) streamsByIP.set(ip, left)
  else streamsByIP.delete(ip)
}

/** The client has all the streams it may have; the count is checked against the live requests first */
function atStreamLimit(ip: string): boolean {
  const max = Config.maxStreamsPerIP
  if (max <= 0 || (streamsByIP.get(ip) ?? 0) < max) return false
  pruneSending()
  return (streamsByIP.get(ip) ?? 0) >= max
}

/** Forgets the requests whose response has gone out or whose client left */
function pruneSending(): void {
  if (!host) return
  for (const [request, ip] of sending) {
    if (host.requestIP(request)) continue
    sending.delete(request)
    drop(ip)
  }
  pruneAt = Math.max(256, sending.size * 2)
}

/** Archive downloads still sending; shutdown waits for them */
export function activeDownloads(): number {
  if (sending.size > 0) pruneSending()
  return activeStreams + sending.size
}

export async function waitForDownloads(deadline: number): Promise<void> {
  while (activeDownloads() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/** Counts the stream as active until it ends, fails or the client goes away */
function track(body: ReadableStream<Uint8Array>, ip: string): ReadableStream<Uint8Array> {
  activeStreams++
  hold(ip)
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    activeStreams--
    drop(ip)
  }

  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        finish()
        controller.error(error)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    }
  })
}

/**
 * The response body. Under Bun.serve the file or stream goes to Bun as it is (files leave through
 * sendfile, no chunk passes through JS) and the request counts as sending until Bun is done with it.
 * Without a server (tests, other runtimes) a wrapper stream does the counting.
 */
function body(archive: ArchiveHandle, request: Request, server: unknown, ip: string, start?: number, end?: number): BodyInit {
  const source = archive.stream(start, end)
  if (isHost(server)) {
    host = server
    if (sending.size >= pruneAt) pruneSending()
    sending.set(request, ip)
    hold(ip)
    return source
  }
  return track(source instanceof Blob ? source.stream() : source, ip)
}

function tooMany(c: Context<AppEnv>, head: boolean, retryAfter: number): Response | Promise<Response> {
  rateLimited.inc({ kind: 'download' })
  c.header('Retry-After', String(retryAfter))
  if (head) return new Response(null, { status: 429, headers: { 'Retry-After': String(retryAfter) } })
  c.status(429)
  return Page(c, 'Error', { error: 'Too many downloads from your network at once. Please wait a moment and try again.' })
}

export default function registerDownload(app: Hono<AppEnv>, deps: { archives: ArchiveStore; downloadDir: string }): void {
  // Each lookup of a name that is not an archive costs a request to the bucket; a client gets a few per minute
  const misses = Config.downloadMissLimit > 0 ? new RateLimiter(Config.downloadMissLimit, 60 * 1000) : null

  // Hono answers HEAD with this GET handler too
  app.get('/download/:hash/:file', async (c) => {
    const head = c.req.method === 'HEAD'
    const hash = c.req.param('hash')
    // Already decoded by Hono; decoding again breaks names with a literal "%"
    const fileName = c.req.param('file')

    // A name the filesystem rejects is not an archive: 404, not a failed lookup
    const contentType = !/[\u0000-\u001f\u007f]/.test(fileName) && Buffer.byteLength(fileName) <= 255 ? getArchiveContentType(fileName) : null
    const dirPath = contentType && /^[0-9a-f]{32}$/.test(hash) ? sanitizePath(hash, deps.downloadDir) : null
    const filePath = dirPath ? sanitizePath(fileName, path.join(deps.downloadDir, hash)) : null
    const valid = contentType && dirPath && filePath && path.basename(filePath) === fileName && path.basename(dirPath) === hash

    const ip = getIP(c)
    let archive: ArchiveHandle | null = null
    if (valid) {
      if (!head && atStreamLimit(ip)) return tooMany(c, head, 30)
      if (misses && ip !== 'unknown' && misses.getRetryAfterMs(ip) > 0) return tooMany(c, head, misses.getRetryAfterSeconds(ip) || 1)

      try {
        // A HEAD is not a download, so it does not keep the archive from eviction
        archive = await deps.archives.open(hash, fileName, { touch: !head })
      } catch (error) {
        Log.warn(`Download failed for ${hash}/${fileName}: ${error}`)
        if (head) return new Response(null, { status: 503, headers: { 'Retry-After': '30' } })
        c.status(503)
        c.header('Retry-After', '30')
        return Page(c, 'Error', { error: 'Something went wrong while fetching the doujinshi, please try again later or go back to <a href="/">home</a>.' })
      }
    }

    if (!archive || !contentType) {
      if (valid && misses && ip !== 'unknown') misses.allow(ip)
      if (head) return new Response(null, { status: 404 })
      const match = fileName.match(/^\[(\d+)\](.*?)\.(zip|cbz|pdf|epub)$/i)
      c.status(404)
      return Page(c, 'Error', {
        error: match ? 'The doujinshi with ID {id} is not available for download. You can go to <a href="/g/{id}">this page</a> and get a new link.' : 'That file does not exist. You can go back <a href="/">home</a> and get a new link.',
        id: match?.[1]
      })
    }

    const fileSize = archive.size
    // A resumed download of a rebuilt archive must start over, not mix two files
    const rangeHeader = ifRangeMatches(c.req.header('If-Range'), archive.etag, archive.lastModified) ? c.req.header('Range') : undefined
    const range = parseRangeHeader(rangeHeader, fileSize)

    // encodeURIComponent leaves !'()* alone; RFC 5987 does not allow ' ( ) * in a value
    const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    const headers: Record<string, string> = {
      'content-disposition': `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`,
      'content-type': contentType,
      'accept-ranges': 'bytes',
      etag: archive.etag,
      'last-modified': archive.lastModified.toUTCString()
    }

    if (range.unsatisfiable) {
      headers['content-range'] = `bytes */${fileSize}`
      return new Response(null, { status: 416, headers })
    }

    if (range.partial) {
      headers['content-range'] = `bytes ${range.start}-${range.end}/${fileSize}`
      headers['content-length'] = String(range.end - range.start + 1)
      return new Response(head ? null : body(archive, c.req.raw, c.env, ip, range.start, range.end + 1), { status: 206, headers })
    }

    headers['content-length'] = String(fileSize)
    return new Response(head ? null : body(archive, c.req.raw, c.env, ip), { headers })
  })
}
