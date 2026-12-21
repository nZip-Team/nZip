import fs from 'fs'
import fsp from 'fs/promises'
import dns from 'dns/promises'
import net from 'net'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'

import Log from '../Tools/Log'

import { abortReason } from './Async'
import { archiveExists, archiveSiblingName, commitArchiveFile, createTemp } from './ArchiveLock'
import { isCompleteImageFile, isImageContent } from './Image'
import { MAX_IMAGE_BYTES, packArchives, pageFileName } from './Pack'
import StreamZip from './StreamZip'

export interface DownloadJob {
  hash: string
  images: string[]
  downloadDir: string
  filename: string
  concurrentDownloads: number
  /** Pages that may fail for other reasons than 404/410; 0 = max(2, 2% of the gallery) */
  maxMissingPages?: number
  onProgress: (completed: number, total: number) => void
  onPackStart: () => void
}

export type DownloadOutcome = { success: true; missingPages: number[] } | { success: false; errorCode: 0x01 | 0x03 | 0x11; missingPages?: number[] }

export const DEFAULT_CONCURRENT_DOWNLOADS = 3
const MAX_ATTEMPTS = 4
const SNIFF_LENGTH = 512
/** A page with a declared size up to this many bytes is read whole; anything else streams to disk */
const BUFFERED_BODY_BYTES = 8 << 20
/** Readable by replicas running as another user, whatever the umask */
const PAGE_MODE = 0o644
/** An image host that sends a page elsewhere gets this many hops */
const MAX_REDIRECTS = 3

/** Shortened by tests */
export const timing = {
  responseHeaderMs: 10000,
  retryBaseMs: 500,
  retryMaxMs: 30000,
  maxRetryAfterMs: 30000,
  /** Resets on every chunk, so slow hosts can still deliver a large page */
  bodyIdleMs: 15000,
  attemptMs: 5 * 60000
}

/** Galleries can lose images, so a 404/410 page is skipped without limit */
class PageMissingError extends Error {}

/** A failure retrying cannot fix */
class PermanentError extends Error {}

class HTTPStatusError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly retryAfterMs = 0
  ) {
    super(`HTTP ${status} for ${url}`)
  }
}

export function userAgent(): string {
  return `nZip/${process.env['NZIP_VERSION']?.trim() || 'dev'} (+https://github.com/nZip-Team/nZip)`
}

export function parseRetryAfter(value: string | null, now = Date.now()): number {
  const text = value?.trim()
  if (!text) return 0
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const date = Date.parse(text)
  return Number.isNaN(date) ? 0 : Math.max(0, date - now)
}

/** Exponential backoff with jitter, stretched to a server's Retry-After */
export function retryDelay(attempt: number, lastError: unknown): number {
  let delay = Math.min(timing.retryBaseMs * 2 ** (attempt - 1), timing.retryMaxMs)
  if (lastError instanceof HTTPStatusError && lastError.retryAfterMs > delay) delay = Math.min(lastError.retryAfterMs, timing.maxRetryAfterMs)
  return delay + Math.floor(Math.random() * (delay / 2 + 1))
}

/** Anything but a 4xx other than 408/425/429, or a failure marked permanent */
function isTemporaryError(error: unknown): boolean {
  if (error instanceof PermanentError) return false
  if (error instanceof HTTPStatusError && error.status >= 400 && error.status < 500) return error.status === 408 || error.status === 425 || error.status === 429
  return true
}

/**
 * Passes the body through while checking it: the first bytes must sniff as an image,
 * the total stays under the size cap, and every chunk restarts the idle timer.
 */
function checkedBody(rawURL: string, onChunk: () => void): TransformStream<Uint8Array, Uint8Array> {
  const head: Uint8Array[] = []
  let headLength = 0
  let total = 0
  let sniffed = false

  const sniff = (controller: TransformStreamDefaultController<Uint8Array>) => {
    const first = Buffer.concat(head)
    if (first.length === 0) throw new Error(`${rawURL}: empty response body`)
    if (!isImageContent(first.subarray(0, SNIFF_LENGTH))) throw new Error(`${rawURL} is not an image`)
    sniffed = true
    controller.enqueue(first)
  }

  return new TransformStream({
    transform(chunk, controller) {
      onChunk()
      total += chunk.length
      // One byte past the limit is enough to know
      if (total > MAX_IMAGE_BYTES) throw new PermanentError(`image ${rawURL} exceeds the ${MAX_IMAGE_BYTES} byte limit`)
      if (sniffed) return controller.enqueue(chunk)

      head.push(chunk)
      headLength += chunk.length
      if (headLength >= SNIFF_LENGTH) sniff(controller)
    },
    flush(controller) {
      if (!sniffed) sniff(controller)
    }
  })
}

/** Reads a whole body into memory, checking it like checkedBody does; every chunk restarts the idle timer */
async function readBody(rawURL: string, body: ReadableStream<Uint8Array>, onChunk: () => void): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of body) {
    onChunk()
    total += chunk.length
    if (total > MAX_IMAGE_BYTES) throw new PermanentError(`image ${rawURL} exceeds the ${MAX_IMAGE_BYTES} byte limit`)
    chunks.push(chunk)
  }
  if (total === 0) throw new Error(`${rawURL}: empty response body`)
  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
  if (!isImageContent(bytes.subarray(0, SNIFF_LENGTH))) throw new Error(`${rawURL} is not an image`)
  return bytes
}

/** Loopback, private, link-local and reserved addresses: where only this server's own network can reach */
export function isPrivateAddress(address: string): boolean {
  const version = net.isIP(address)
  if (version === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224
  }
  if (version === 6) {
    const lower = address.toLowerCase()
    if (lower.startsWith('::ffff:')) {
      const rest = lower.slice(7)
      if (rest.includes('.')) return isPrivateAddress(rest)
      const [high = '0', low = '0'] = rest.split(':')
      const first = Number.parseInt(high, 16)
      return isPrivateAddress(`${first >> 8}.${first & 255}.${Number.parseInt(low, 16) >> 8}.${Number.parseInt(low, 16) & 255}`)
    }
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)
  }
  return false
}

/** A redirect must not lead into the network around this server */
async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) throw new PermanentError(`redirect to ${host} refused`)
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((entry) => entry.address)
  if (addresses.some(isPrivateAddress)) throw new PermanentError(`redirect to ${host} (${addresses.join(', ')}) refused`)
}

/** Fetches an http(s) URL; a redirect to another host is followed only when that host is public */
async function fetchImage(rawURL: string, signal: AbortSignal): Promise<Response> {
  const first = new URL(rawURL)
  let url = first
  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PermanentError(`${rawURL}: only http and https image URLs are fetched`)
    if (url !== first && url.host !== first.host) await assertPublicHost(url)
    const response = await fetch(url, { headers: { 'User-Agent': userAgent() }, signal, redirect: 'manual' })
    const location = response.headers.get('Location')
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
    void response.body?.cancel()
    if (hop >= MAX_REDIRECTS) throw new PermanentError(`${rawURL}: too many redirects`)
    url = new URL(location, url)
  }
}

/**
 * One attempt: fetches rawURL into a temp file next to dest and renames it in.
 * Returns the page's bytes when they were read whole, so the caller need not read the file back.
 */
async function fetchFile(rawURL: string, dest: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
  // Headers, then each body chunk, must arrive in time; the whole attempt is bounded too
  const idle = new AbortController()
  let idleTimer = setTimeout(() => idle.abort(new Error(`${rawURL}: timeout awaiting response headers`)), timing.responseHeaderMs)
  const restartIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idle.abort(new Error(`${rawURL}: response body stalled`)), timing.bodyIdleMs)
  }
  const attemptSignal = AbortSignal.any([signal, idle.signal, AbortSignal.timeout(timing.attemptMs)])
  const temp = path.join(path.dirname(dest), `.${path.basename(dest)}.${Bun.randomUUIDv7()}.tmp`)
  let bytes: Uint8Array | undefined

  try {
    // Only a malformed URL is permanent: a refused or reset connection is a TypeError too, and a retry can get through
    if (!URL.canParse(rawURL)) throw new PermanentError(`invalid image URL ${JSON.stringify(rawURL)}`)
    const response = await fetchImage(rawURL, attemptSignal)
    restartIdle()

    if (response.status < 200 || response.status >= 300) {
      void response.body?.cancel()
      const retryAfter = response.status === 429 || response.status === 503 ? parseRetryAfter(response.headers.get('Retry-After')) : 0
      throw new HTTPStatusError(response.status, rawURL, retryAfter)
    }

    const length = Number(response.headers.get('Content-Length') ?? NaN)
    if (length > MAX_IMAGE_BYTES) {
      void response.body?.cancel()
      throw new PermanentError(`image ${rawURL} is ${length} bytes, over the ${MAX_IMAGE_BYTES} byte limit`)
    }
    if (!response.body) throw new Error(`${rawURL}: empty response body`)

    // A page is cheap to fetch again, so it is renamed in without a sync; the rename keeps a page cut off by a crashed process from carrying its final name
    if (length <= BUFFERED_BODY_BYTES && !response.headers.has('Content-Encoding')) {
      bytes = await readBody(rawURL, response.body, restartIdle)
      await Bun.write(temp, bytes)
    } else {
      await Bun.write(temp, new Response(response.body.pipeThrough(checkedBody(rawURL, restartIdle))))
    }
    // Bun.write takes no mode, and reading the umask to skip this would clear it for every thread for a moment
    await fsp.chmod(temp, PAGE_MODE)
    await fsp.rename(temp, dest)
    return bytes
  } catch (error) {
    await fsp.rm(temp, { force: true })
    // An attempt aborted by its own timers reports why; the run's own abort passes through
    if (attemptSignal.aborted && !signal.aborted) throw abortReason(attemptSignal)
    throw error
  } finally {
    clearTimeout(idleTimer)
  }
}

/** Fetches rawURL into dest, retrying transient errors; returns the page's bytes when they were read whole */
async function downloadFileWithRetry(rawURL: string, dest: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
  // Skip if already downloaded; an older build may have saved a challenge page here, and a crash can leave a renamed page cut short
  if (await isCompleteImageFile(dest)) return undefined

  let lastError: unknown
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal.aborted) throw abortReason(signal)
    if (attempt > 0) await sleep(retryDelay(attempt, lastError), undefined, { signal })
    try {
      return await fetchFile(rawURL, dest, signal)
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      if (error instanceof HTTPStatusError && (error.status === 404 || error.status === 410)) throw new PageMissingError(`${path.basename(dest)}: page not available`)
      lastError = error
      if (!isTemporaryError(error)) throw error
    }
  }
  throw new Error(`gave up after ${MAX_ATTEMPTS} attempts: ${lastError instanceof Error ? lastError.message : lastError}`)
}

/** The 1-based pages that are complete in the download directory, e.g. from the instance that was stopped */
async function pagesOnDisk(job: DownloadJob): Promise<Set<number>> {
  const found = new Set<number>()
  const total = job.images.length
  for (let start = 1; start <= total; start += 32) {
    const batch = Array.from({ length: Math.min(32, total - start + 1) }, (_, offset) => start + offset)
    // A page that cannot be named fails in its own turn below
    const complete = await Promise.all(
      batch.map((page) => {
        try {
          return isCompleteImageFile(path.join(job.downloadDir, pageFileName(page, job.images[page - 1]!)))
        } catch {
          return false
        }
      })
    )
    batch.forEach((page, index) => complete[index] && found.add(page))
  }
  return found
}

/**
 * The 1-based pages left out; throws on abort, or when more pages failed than the budget allows (404/410 don't count).
 * Every page that arrives, and every one left out, is reported to `zip` when there is one.
 */
async function downloadImages(job: DownloadJob, signal: AbortSignal, zip?: StreamZip): Promise<number[]> {
  const total = job.images.length
  if (total === 0) return []

  const overBudget = new AbortController()
  const runSignal = AbortSignal.any([signal, overBudget.signal])
  const budget = job.maxMissingPages && job.maxMissingPages > 0 ? job.maxMissingPages : Math.max(2, Math.floor((total * 2) / 100))
  const missing: number[] = []
  let failed = 0
  let next = 0
  // Pages that are on disk count from the start, so a resumed download does not restart its bar
  const onDisk = await pagesOnDisk(job)
  let completed = onDisk.size
  if (completed > 0) job.onProgress(completed, total)

  const worker = async () => {
    while (next < total && !runSignal.aborted) {
      const page = ++next
      const url = job.images[page - 1]!
      if (onDisk.has(page)) {
        zip?.add(page, path.join(job.downloadDir, pageFileName(page, url)))
        continue
      }
      try {
        const file = path.join(job.downloadDir, pageFileName(page, url))
        const bytes = await downloadFileWithRetry(url, file, runSignal)
        zip?.add(page, file, bytes)
      } catch (error) {
        if (runSignal.aborted) return
        const gone = error instanceof PageMissingError
        if (!gone) Log.error(`Download page ${page} (${url}): ${error instanceof Error ? error.message : error}`)
        missing.push(page)
        zip?.skip(page)
        if (!gone && ++failed > budget) {
          overBudget.abort(new Error(`${failed} of ${total} pages failed, over the limit of ${budget}`))
          return
        }
      }
      job.onProgress(++completed, total)
    }
  }

  await Promise.all(Array.from({ length: Math.min(job.concurrentDownloads > 0 ? job.concurrentDownloads : DEFAULT_CONCURRENT_DOWNLOADS, total) }, worker))
  if (runSignal.aborted) throw abortReason(runSignal)

  missing.sort((a, b) => a - b)
  if (missing.length > 0 && missing.length < total) Log.warn(`Download ${job.hash}: continuing without ${missing.length} of ${total} page(s): ${missing.join(', ')}`)
  return missing
}

/** The zip of a download, written while its pages arrive */
interface PageStream {
  zip: StreamZip
  /** Completes the zip and returns the pages it left out; undefined when it could not be completed and the pages need packing from their files */
  finish(job: DownloadJob, signal: AbortSignal): Promise<number[] | undefined>
  discard(): Promise<void>
}

/** None when the archive exists already or the job has no page list to name the entries after */
async function openStream(job: DownloadJob): Promise<PageStream | undefined> {
  const zipPath = path.join(job.downloadDir, job.filename)
  if (job.images.length === 0 || archiveExists(zipPath)) return undefined

  let temp: Awaited<ReturnType<typeof createTemp>>
  try {
    temp = await createTemp(job.downloadDir, archiveSiblingName(zipPath), true)
  } catch (error) {
    Log.warn(`Download ${job.hash}: no temp file for the zip, packing after the download: ${error instanceof Error ? error.message : error}`)
    return undefined
  }

  const zip = new StreamZip(temp.handle)
  const discard = async () => {
    await temp.handle.close().catch(() => {})
    await fsp.rm(temp.path, { force: true })
  }
  return {
    zip,
    discard,
    async finish(job, signal) {
      try {
        const empty = await zip.finish(job.images.length)
        const created = await commitArchiveFile(temp, zipPath, signal)
        if (created) Log.info(`Pack archives: created ${path.basename(zipPath)}`)
        return empty
      } catch (error) {
        await discard()
        if (signal.aborted) throw abortReason(signal)
        Log.warn(`Pack ${job.hash}: streamed zip failed, packing from the files: ${error instanceof Error ? error.message : error}`)
        return undefined
      }
    }
  }
}

/** In-flight downloads; runs of the same hash can overlap, so each is tracked on its own */
export default class DownloadManager {
  private runs = new Map<string, Set<AbortController>>()

  /** Downloads the pages, then packs the download archive */
  async run(job: DownloadJob, parent: AbortSignal): Promise<DownloadOutcome> {
    const stop = new AbortController()
    const signal = AbortSignal.any([parent, stop.signal])
    const runs = this.runs.get(job.hash) ?? new Set()
    runs.add(stop)
    this.runs.set(job.hash, runs)

    try {
      try {
        fs.mkdirSync(job.downloadDir, { recursive: true })
      } catch (error) {
        Log.error(`Create directory ${job.downloadDir}: ${error}`)
        return { success: false, errorCode: 0x01 }
      }

      const stream = await openStream(job)
      let missing: number[]
      try {
        missing = await downloadImages(job, signal, stream?.zip)
      } catch (error) {
        await stream?.discard()
        // Stopped on purpose: a handover, a shutdown or a failure handled elsewhere
        if (signal.aborted) Log.info(`Download ${job.hash}: ${error instanceof Error ? error.message : error}`)
        else Log.error(`Download ${job.hash}: ${error instanceof Error ? error.message : error}`)
        return { success: false, errorCode: 0x01 }
      }

      if (missing.length > 0 && missing.length >= job.images.length) {
        await stream?.discard()
        Log.warn(`Download ${job.hash}: none of the ${missing.length} page(s) are available`)
        return { success: false, errorCode: 0x03, missingPages: missing }
      }

      job.onPackStart()
      let skipped: number[]
      try {
        skipped = (await stream?.finish(job, signal)) ?? (await packArchives(job, signal))
      } catch (error) {
        Log.error(`Pack ${job.hash}: ${error instanceof Error ? error.message : error}`)
        return { success: false, errorCode: 0x11 }
      }

      // A page the packer had to leave out makes the archive partial, same as a failed download
      return { success: true, missingPages: [...new Set([...missing, ...skipped])].sort((a, b) => a - b) }
    } finally {
      runs.delete(stop)
      if (runs.size === 0) this.runs.delete(job.hash)
    }
  }

  /** Cancels the active downloads for hash */
  stop(hash: string): void {
    for (const controller of this.runs.get(hash) ?? []) controller.abort(new Error('download stopped'))
  }

  stopAll(): void {
    for (const hash of [...this.runs.keys()]) this.stop(hash)
  }

  hasActive(hash: string): boolean {
    return (this.runs.get(hash)?.size ?? 0) > 0
  }
}
