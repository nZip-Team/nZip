import fs from 'fs'
import path from 'path'

import type { ServerWebSocket } from 'bun'

import Config from '../../Config'

import Log from '../Tools/Log'
import ClientActivity from '../Tools/ClientActivity'
import { startInterval } from '../Tools/Interval'
import { imageURL } from '../Tools/ImageURL'
import { archiveLookups, crawlerDetections, crawlerStartsQueued, downloadDuration, downloadFailures, downloadPages, downloadQueueWait, downloads, downloadsRefused } from '../Tools/Metrics'
import type { DownloadOutcome, FailureStage } from '../Tools/Metrics'
import { processID } from '../Runtime'
import type { DownloadResult } from '../Modules/Core'
import { OP_DOWNLOAD_ERROR, OP_PACK_ERROR, encodeError, encodePackStart, encodeProgress, warningPayload } from '../Protocol'

import type Broadcaster from './Broadcaster'
import { MISSING_PAGES_FILE } from './Broadcaster'
import { generateFilename } from './Filename'
import type RemoteFollower from './RemoteFollower'
import type SessionRegistry from './Session'
import type { DownloadSession, WSDeps } from './Session'

const LOCK_REFRESH_INTERVAL_MS = 30000

interface Waiting {
  id: string
  session: DownloadSession
  ip: string
  /** A detected crawler: behind every other start */
  low: boolean
  /** performance.now() when the start joined the line */
  queuedAt: number
}

/** Downloads a gallery under the shared lock, or follows the instance that holds it */
export default class DownloadFlow {
  constructor(
    private deps: WSDeps,
    private registry: SessionRegistry,
    private broadcaster: Broadcaster,
    private follower: RemoteFollower
  ) {}

  /** Sessions that hold a download slot of this instance, with the client that started them */
  private claims = new Map<DownloadSession, string>()
  /** Starts that wait for a slot, oldest first; those of detected crawlers come after all others */
  private waiting: Waiting[] = []
  /** Downloads started and galleries walked in order, per client, over the last hour */
  readonly activity = new ClientActivity()
  /** The client behind each joined socket */
  private clientIPs = new WeakMap<ServerWebSocket, string>()
  /** Sessions whose run was refused to the client that started it; another client of the session starts it next */
  private refused = new WeakSet<DownloadSession>()

  /** Starts that wait for a slot of this instance; entries whose clients left are dropped first */
  queueLength(): number {
    this.dropUnwaitable()
    return this.waiting.length
  }

  /** Notes the client of a socket that joined a session */
  noteClient(socket: ServerWebSocket, ip: string): void {
    this.clientIPs.set(socket, ip)
  }

  activeCount(): number {
    let count = 0
    for (const session of this.registry.values()) if (session.downloadPromise) count++
    return count
  }

  /**
   * Start the download of a session, unless it runs or is done already
   * @param requester The socket that asked, when a client did
   * @param retry The start was asked for before and tries again (a queued start whose slot freed, a takeover): the gallery is not noted a second time
   */
  async maybeStart(id: string, session: DownloadSession, ip: string, requester?: ServerWebSocket, retry = false): Promise<void> {
    if (session.downloadCompleted || session.downloadPromise || this.claims.has(session)) return

    if (this.deps.state.draining) {
      // Nothing here to join: the client reconnects to the instance that keeps serving
      if (requester && requester.readyState === 1) requester.close(1012, 'Service Restart')
      return
    }

    if (!retry && this.activity.noteGallery(ip, Number(id), Config.crawlerSequentialThreshold)) {
      crawlerDetections.inc()
      Log.info(`WS Crawler Detected: ${ip} - ${Config.crawlerSequentialThreshold} galleries in ascending order, last ${id}`)
    }

    // A download that another instance runs or has finished takes no slot here
    if (!this.hasRoom(ip) && (await this.followsElsewhere(id, session, ip))) return
    if (session.downloadCompleted || session.downloadPromise || this.claims.has(session)) return
    if (!this.hasRoom(ip)) {
      this.enqueue(id, session, ip)
      return
    }

    // The slot is taken before the first await, so starts that arrive together cannot all pass the limit
    this.claims.set(session, ip)
    this.dequeue(session)

    let started = false
    try {
      const lockAcquired = await this.deps.sessionStore.tryAcquireLock(session.hash, processID)

      // A second "start" may have started the flow while the lock was asked for
      if (session.downloadCompleted || session.downloadPromise) return

      if (!lockAcquired) {
        Log.info(`WS Flow Waiting: ${id} - ${ip} (another instance is downloading)`)
        this.follower.follow(id, session, ip)
        return
      }

      this.follower.stop(session)

      Log.info(`WS Flow Start: ${id} - ${ip} (lock acquired by ${processID})`)
      session.downloadPromise = this.run(id, session, ip)
        .catch((error) => Log.error(`WS Flow Error: ${id} - ${error}`))
        .then(() => this.finish(id, session))
        .catch((error) => Log.warn(`WS Flow Finish Error: ${id} - ${error}`))
        .finally(() => {
          this.release(session)
          if (this.refused.delete(session)) this.startNext(id, session)
        })
      started = true
    } finally {
      if (!started) this.release(session)
    }
  }

  private release(session: DownloadSession): void {
    this.claims.delete(session)
    this.startWaiting()
  }

  /** After a refused start, the next client of the session starts the download under its own limit */
  private startNext(id: string, session: DownloadSession): void {
    if (this.registry.get(session.hash) !== session) return
    for (const client of session.clients) {
      const ip = this.clientIPs.get(client)
      if (client.readyState !== 1 || ip === undefined) continue
      this.maybeStart(id, session, ip, client).catch((error) => Log.warn(`WS Flow Start Error: ${id} - ${error}`))
      return
    }
  }

  private async followsElsewhere(id: string, session: DownloadSession, ip: string): Promise<boolean> {
    const shared = await Promise.resolve(this.deps.sessionStore.get(session.hash)).catch(() => null)
    if (!shared || !(shared.downloadCompleted || (shared.isDownloading && shared.downloadingBy !== processID))) return false
    Log.info(`WS Flow Waiting: ${id} - ${ip} (another instance is downloading)`)
    this.follower.follow(id, session, ip)
    return true
  }

  /** Room for one more download of this client; an unknown client is not held to the per-client limit */
  private hasRoom(ip: string): boolean {
    const { maxActiveDownloads, maxDownloadsPerIP } = Config
    if (maxActiveDownloads > 0 && this.claims.size >= maxActiveDownloads) return false
    if (maxDownloadsPerIP > 0 && ip !== 'unknown') {
      let own = 0
      for (const owner of this.claims.values()) if (owner === ip) own++
      if (own >= maxDownloadsPerIP) return false
    }
    return true
  }

  /** The client keeps its connection and the page keeps its progress at the start; the download begins when a slot frees */
  private enqueue(id: string, session: DownloadSession, ip: string): void {
    this.waiting = this.waiting.filter((entry) => {
      const keep = entry.session === session || this.isWaitable(entry.session)
      if (!keep) entry.session.queuedPosition = undefined
      return keep
    })
    if (this.waiting.some((entry) => entry.session === session)) return

    const low = Config.crawlerSequentialThreshold > 0 && this.activity.isCrawler(ip)
    Log.info(`WS Flow Queued: ${id} - ${ip} (${this.claims.size} running, ${this.waiting.length} waiting${low ? ', crawler' : ''})`)
    if (low) {
      crawlerStartsQueued.inc()
      this.waiting.push({ id, session, ip, low, queuedAt: performance.now() })
    } else {
      const firstLow = this.waiting.findIndex((entry) => entry.low)
      this.waiting.splice(firstLow < 0 ? this.waiting.length : firstLow, 0, { id, session, ip, low, queuedAt: performance.now() })
    }
    this.announceQueue()
  }

  private dequeue(session: DownloadSession): void {
    const entry = this.waiting.find((waiting) => waiting.session === session)
    if (!entry) return
    downloadQueueWait.observe({}, (performance.now() - entry.queuedAt) / 1000)
    this.waiting = this.waiting.filter((waiting) => waiting !== entry)
    this.broadcaster.queued(session, 0)
    this.announceQueue()
  }

  /** Every queued client sees its place */
  private announceQueue(): void {
    this.waiting.forEach((entry, index) => this.broadcaster.queued(entry.session, index + 1))
  }

  /** A queued start still has a client, and nothing has started or finished it meanwhile */
  private isWaitable(session: DownloadSession): boolean {
    session.clients.forEach((client) => client.readyState !== 1 && session.clients.delete(client))
    return session.clients.size > 0 && !session.downloadCompleted && !session.downloadPromise && this.registry.get(session.hash) === session
  }

  /** Removes the starts that have no client left or were started or finished meanwhile */
  private dropUnwaitable(): void {
    const kept = this.waiting.filter((entry) => this.isWaitable(entry.session))
    if (kept.length === this.waiting.length) return
    for (const entry of this.waiting) if (!kept.includes(entry)) entry.session.queuedPosition = undefined
    this.waiting = kept
    this.announceQueue()
  }

  /** Starts the queued downloads that fit now, oldest first */
  private startWaiting(): void {
    if (this.deps.state.draining) {
      this.releaseWaiting()
      return
    }

    for (const entry of [...this.waiting]) {
      if (!this.isWaitable(entry.session)) {
        this.waiting = this.waiting.filter((other) => other !== entry)
        entry.session.queuedPosition = undefined
        this.announceQueue()
        continue
      }
      if (!this.hasRoom(entry.ip)) continue
      this.maybeStart(entry.id, entry.session, entry.ip, undefined, true).catch((error) => Log.warn(`WS Flow Start Error: ${entry.id} - ${error}`))
    }
  }

  /** Sends the queued clients to the instance that keeps serving */
  releaseWaiting(): void {
    const entries = this.waiting
    this.waiting = []
    for (const { session } of entries) {
      session.queuedPosition = undefined
      this.broadcaster.closeClients(session, 1012, 'Service Restart')
    }
  }

  private async finish(id: string, session: DownloadSession): Promise<void> {
    session.downloadPromise = undefined

    if (session.lockLost) {
      // The new owner serves the gallery; reconnecting clients follow it from a fresh session
      this.broadcaster.closeClients(session, 1012, 'Service Restart')
      this.registry.detach(session)
      return
    }

    if (session.downloadCompleted) {
      await this.deps.sessionStore.update(session.hash, { downloadCompleted: true })
      Log.info(`WS Lock Release: ${id} - downloadCompleted saved to store`)
    }
    await this.deps.sessionStore.releaseLock(session.hash, processID)
    Log.info(`WS Lock Released: ${id} - by ${processID}`)
  }

  private async run(id: string, session: DownloadSession, ip: string): Promise<void> {
    const hash = session.hash
    const started = performance.now()
    // Stays "stopped" when the run is cut off: the client left, the lock moved, or the instance shuts down
    let outcome: DownloadOutcome = 'stopped'

    session.lockRefreshTimer?.stop()
    session.lockRefreshTimer = startInterval(async () => {
      try {
        const refreshed = await this.deps.sessionStore.refreshLock(hash, processID)
        if (!refreshed && !session.isAborting) {
          // Another instance owns the gallery now; two downloads into one directory would corrupt it
          Log.warn(`WS Lock Lost: ${id} - ${hash}, stopping the download`)
          session.lockLost = true
          session.isAborting = true
          session.lockRefreshTimer?.stop()
          session.lockRefreshTimer = undefined
        }
      } catch (error) {
        Log.warn(`WS Lock Refresh Error: ${id} - ${hash} - ${error}`)
      }
    }, LOCK_REFRESH_INTERVAL_MS)

    try {
      Log.info(`Fetching gallery metadata: ${id}`)
      const response = await this.deps.nh.get(id)

      if (response.error) {
        session.isAborting = true
        Log.warn(`Gallery not found: ${id}`)
        outcome = 'not_found'
        this.broadcaster.broadcast(session, encodeError(OP_DOWNLOAD_ERROR))
        await new Promise((resolve) => setTimeout(resolve, 100))
        this.broadcaster.closeClients(session, 1008, 'Resource Not Found')
        this.registry.detach(session)
        return
      }

      // The API answers for the gallery that was asked for; another one would be stored under this one's link
      if (String(response.id) !== id) {
        Log.warn(`Gallery ID mismatch: asked for ${id}, got ${response.id}`)
        outcome = this.failRun(session, 'metadata', encodeError(OP_DOWNLOAD_ERROR, 'The gallery data does not match this doujinshi.'), 1011, 'Download Failed')
        return
      }

      if (response.pages.length > Config.maxGalleryPages) {
        downloadPages.observe({}, response.pages.length)
        Log.warn(`Gallery too large: ${id} - ${response.pages.length} pages (limit ${Config.maxGalleryPages})`)
        outcome = this.failRun(session, 'metadata', encodeError(OP_DOWNLOAD_ERROR, `This doujinshi has too many pages (${response.pages.length}, the limit is ${Config.maxGalleryPages}).`), 1008, 'Too Many Pages')
        return
      }

      const images: string[] = []
      for (const page of response.pages) {
        const url = imageURL(page.path, Config.imageHost)
        if (!url) {
          Log.warn(`Gallery image outside the image host: ${id} - ${JSON.stringify(page.path)}`)
          outcome = this.failRun(session, 'metadata', encodeError(OP_DOWNLOAD_ERROR, 'The gallery data points to images outside the image host.'), 1011, 'Download Failed')
          return
        }
        images.push(url)
      }

      Log.info(`WS Download Start: ${id} - ${ip}`)
      const downloadDir = path.join(this.deps.downloadDir, hash)
      fs.mkdirSync(downloadDir, { recursive: true })

      const filename = generateFilename(id, response.title)
      session.filename = filename
      // Touched, so eviction keeps an archive whose link is handed out now; an indexed one is taken as present, and the download asks the bucket itself
      const [archive] = await Promise.all([this.deps.archives.status(hash, filename, { touch: true, trustIndex: true, timeoutMs: Config.s3.lookupTimeoutMs }), this.deps.sessionStore.update(session.hash, { filename })])
      if (archive === 'exists') {
        this.deps.archives.touch(hash, filename)
        archiveLookups.inc({ result: 'hit' })
        Log.info(`WS Archive Hit: ${id} - ${ip}`)
        this.broadcaster.broadcast(session, encodeProgress(images.length, images.length), 'download')
        this.broadcaster.broadcast(session, encodePackStart(), 'pack')
        await this.broadcaster.broadcastLink(session, filename)
        outcome = 'archive_hit'
        return
      }
      archiveLookups.inc({ result: 'miss' })

      // Only a download that fetches images counts: serving a stored archive costs nothing
      if (!this.activity.tryStart(ip, Config.maxDownloadsPerIPHour)) {
        const minutes = Math.max(1, Math.ceil(this.activity.retryAfterSeconds(ip, Config.maxDownloadsPerIPHour) / 60))
        Log.warn(`WS Download Refused: ${id} - ${ip} (${Config.maxDownloadsPerIPHour} new downloads per hour)`)
        if (this.refuse(session, ip, encodeError(OP_DOWNLOAD_ERROR, `Too many new downloads from your network in the last hour. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`))) {
          downloadsRefused.inc({ reason: 'ip_hourly_cap' })
          outcome = 'refused'
        } else {
          outcome = 'stopped'
        }
        return
      }

      // After the refusal check: a refused run is recorded by the run of the next client
      downloadPages.observe({}, response.pages.length)

      let retry = 0
      let success = false
      let lastResult: DownloadResult = { success: false, errorCode: 0x01 }

      while (!success && retry < 3 && !session.isAborting) {
        lastResult = await this.deps.downloadManager.run({
          hash,
          images,
          filename,
          downloadDir,
          concurrentDownloads: Config.concurrentImageDownloads,
          debug: Config.development,
          onProgress: (completed, total) => this.broadcaster.progress(session, completed, total),
          onPackStart: () => this.broadcaster.broadcast(session, encodePackStart(), 'pack'),
          isAborting: () => session.isAborting
        })
        success = lastResult.success
        if (!success) {
          if (!lastResult.success && lastResult.errorCode === 0x03) break
          retry++
        }
      }

      if (session.isAborting) return

      if (success) {
        session.downloadCompleted = true
        Log.info(`WS Download End: ${id} - ${ip}`)

        const missingPages = lastResult.success ? (lastResult.missingPages ?? []) : []
        const missing = missingPages.length
        if (missing > 0) {
          Log.warn(`WS Download Incomplete: ${id} - ${missing} of ${images.length} pages unavailable`)
          fs.writeFileSync(path.join(downloadDir, MISSING_PAGES_FILE), warningPayload(missingPages, images.length))
          const warning = this.broadcaster.missingPagesWarning(hash)
          if (warning) this.broadcaster.broadcast(session, warning)
        }

        await this.broadcaster.broadcastLink(session, filename)
        outcome = missing > 0 ? 'partial' : 'completed'
        this.deps.downloadManager.cleanTempFiles(downloadDir, filename)
        // Missing pages may be recovered later, so incomplete archives stay out of the bucket
        if (missing === 0) {
          this.deps.archives.upload(hash, filename).catch((error) => Log.warn(`Failed to upload archive for ${id}: ${error}`))
        }
      } else {
        Log.error(`Failed to download gallery: ${id}`)
        const errorCode = !lastResult.success ? lastResult.errorCode : OP_DOWNLOAD_ERROR
        const buffer = errorCode === 0x03 ? encodeError(OP_DOWNLOAD_ERROR, 'None of the pages of this doujinshi are available anymore.') : encodeError(errorCode === OP_PACK_ERROR ? OP_PACK_ERROR : OP_DOWNLOAD_ERROR)
        outcome = this.failRun(session, errorCode === OP_PACK_ERROR ? 'pack' : 'images', buffer, 1011, 'Download Failed')
      }
    } catch (error) {
      if (this.deps.state.closing) {
        Log.info(`WS Flow Handed Over: ${id} - stopped by shutdown`)
        return
      }
      Log.error(`Error in WebSocket handler: ${error}`)
      outcome = this.failRun(session, 'internal', encodeError(OP_DOWNLOAD_ERROR), 1011, 'Internal Server Error')
    } finally {
      // A run handed to another instance (shutdown, lost lock) is counted there, with its result
      const handedOver = outcome === 'stopped' && (this.deps.state.closing || session.lockLost)
      if (!handedOver) downloads.inc({ result: outcome })
      if (outcome === 'completed' || outcome === 'partial' || outcome === 'archive_hit') downloadDuration.observe({}, (performance.now() - started) / 1000)
      session.lockRefreshTimer?.stop()
      session.lockRefreshTimer = undefined
    }
  }

  /**
   * Refuses the run to the client that started it: its sockets get the error and leave the session, which stays as it
   * was for the other clients, and one of them starts it next
   * @returns false when the session was cut off already and nothing was done
   */
  private refuse(session: DownloadSession, ip: string, buffer: Buffer): boolean {
    if (session.isAborting || this.deps.state.closing) return false
    this.refused.add(session)
    for (const client of Array.from(session.clients)) {
      if (this.clientIPs.get(client) !== ip) continue
      session.clients.delete(client)
      try {
        client.unsubscribe(session.hash)
        client.send(buffer)
        client.close(1008, 'Download Limit')
      } catch (error) {
        Log.warn(`Failed to refuse a client in session ${session.hash}: ${error}`)
      }
    }
    return true
  }

  /** Fails the run and counts the stage; a run that was cut off already counts as stopped */
  private failRun(session: DownloadSession, stage: FailureStage, buffer: Buffer, closeCode: number, reason: string): DownloadOutcome {
    if (!this.signalFailure(session, buffer, closeCode, reason)) return 'stopped'
    downloadFailures.inc({ stage })
    return 'failed'
  }

  /** @returns false when the session was cut off already and nothing was done */
  signalFailure(session: DownloadSession, buffer: Buffer, closeCode: number, reason: string): boolean {
    // Cut off by shutdown, not failed: another instance resumes from the same files
    if (session.isAborting || this.deps.state.closing) return false

    session.isAborting = true
    this.broadcaster.flushDownloadStatus(session).catch((error) => Log.warn(`Failed to flush download status for ${session.hash}: ${error}`))
    this.deps.sessionStore.update(session.hash, { isAborting: true }).catch((error) => {
      Log.warn(`Failed to persist abort status for ${session.hash}: ${error}`)
    })
    this.deps.sessionStore.releaseLock(session.hash, processID).catch((error) => {
      Log.warn(`Failed to release lock during failure for ${session.hash}: ${error}`)
    })

    this.broadcaster.broadcast(session, buffer)
    this.broadcaster.closeClients(session, closeCode, reason)

    const cleanUp = () => {
      this.registry.detach(session)
      this.registry.removeDir(session.hash)
      this.deps.sessionStore.delete(session.hash).catch((error) => {
        Log.warn(`Failed to delete session during failure cleanup for ${session.hash}: ${error}`)
      })
    }

    if (this.deps.downloadManager.hasActiveDownload(session.hash)) {
      this.deps.downloadManager
        .stopDownload(session.hash)
        .catch((error) => Log.warn(`Failed to stop downloader during failure for ${session.hash}: ${error}`))
        .then(cleanUp)
        .catch((error) => Log.warn(`Failure cleanup failed for ${session.hash}: ${error}`))
      return true
    }

    cleanUp()
    return true
  }
}
