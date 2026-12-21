import fs from 'fs'
import path from 'path'

import type { ServerWebSocket } from 'bun'

import Log from '../Tools/Log'
import { encodeLink, encodeProgress, encodeQueued, encodeWarning } from '../Protocol'

import type { DownloadSession, WSDeps } from './Session'

type StatusCacheKey = 'download' | 'pack' | 'link'
export type PrepareStatus = 'started' | 'ready' | 'error'

export const MISSING_PAGES_FILE = '.missing-pages.json'

const DOWNLOAD_STATUS_PERSIST_INTERVAL_MS = 1000
// A progress bar gains nothing from more frames; a finished image or two share one
const PROGRESS_INTERVAL_MS = 50

/** Sends frames to a session's clients and keeps the last of each kind for late joiners */
export default class Broadcaster {
  /** The warning file is written before its link frame exists, so it is read once per link frame instead of once per joining client */
  private warnings = new WeakMap<Buffer, Buffer | undefined>()

  constructor(private deps: WSDeps) {}

  /** Kept next to the archives, so every instance and a restarted one can replay it */
  missingPagesWarning(hash: string): Buffer | undefined {
    try {
      const warning = fs.readFileSync(path.join(this.deps.downloadDir, hash, MISSING_PAGES_FILE))
      return encodeWarning(warning)
    } catch {
      return undefined
    }
  }

  private persistDownloadStatus(session: DownloadSession): void {
    if (!session.lastDownloadBuffer) return

    session.lastDownloadPersistAt = Date.now()
    this.deps.sessionStore.update(session.hash, { lastDownloadStatus: session.lastDownloadBuffer.toString('base64') }).catch((error) => Log.warn(`Failed to persist download status for ${session.hash}: ${error}`))
  }

  async flushDownloadStatus(session: DownloadSession): Promise<void> {
    if (!session.lastDownloadBuffer) return

    session.lastDownloadPersistAt = Date.now()
    await this.deps.sessionStore.update(session.hash, {
      lastDownloadStatus: session.lastDownloadBuffer.toString('base64')
    })
  }

  /** The frames of a late joiner go out in one write */
  sendSnapshot(session: DownloadSession, ws: ServerWebSocket): void {
    if (ws.readyState !== 1) return

    ws.cork(() => {
      if (session.queuedPosition) ws.send(encodeQueued(session.queuedPosition))
      if (session.lastDownloadBuffer) ws.send(session.lastDownloadBuffer)
      if (session.lastPackBuffer) ws.send(session.lastPackBuffer)

      if (session.lastLinkBuffer) {
        if (!this.warnings.has(session.lastLinkBuffer)) this.warnings.set(session.lastLinkBuffer, this.missingPagesWarning(session.hash))
        const warning = this.warnings.get(session.lastLinkBuffer)
        if (warning) ws.send(warning)
        ws.send(session.lastLinkBuffer)
      }
    })
  }

  sendPrepareStatus(ws: ServerWebSocket, format: string, status: PrepareStatus, error?: string): void {
    if (ws.readyState !== 1) return

    try {
      ws.send(JSON.stringify({ type: 'prepare', format, status, ...(error ? { error } : {}) }))
    } catch (sendError) {
      Log.warn(`Failed to send prepare status for ${format}: ${sendError}`)
    }
  }

  /** Publishes to the topic of the session, so Bun frames the message once for every subscriber; the publisher itself is skipped by Bun */
  send(session: DownloadSession, buffer: Buffer | string): void {
    let publisher: ServerWebSocket | undefined
    for (const client of session.clients) {
      if (client.readyState === 1) {
        publisher = client
        break
      }
      session.clients.delete(client)
    }
    if (!publisher) return

    try {
      publisher.publish(session.hash, buffer)
      publisher.send(buffer)
    } catch (error) {
      Log.warn(`Failed to send buffer to client in session ${session.hash}: ${error}`)
      session.clients.delete(publisher)
    }
  }

  /** Tells the clients of a session their place in the start queue; 0 when it has left the queue */
  queued(session: DownloadSession, position: number): void {
    if ((session.queuedPosition ?? 0) === position) return
    session.queuedPosition = position || undefined
    this.send(session, encodeQueued(position))
  }

  /** Sends at most one progress frame per interval to the clients, the newest one last */
  progress(session: DownloadSession, completed: number, total: number): void {
    const wait = session.lastProgressAt + PROGRESS_INTERVAL_MS - Date.now()
    if (wait > 0 || session.progressTimer) {
      session.pendingProgress = { completed, total }
      session.progressTimer ??= setTimeout(() => this.flushProgress(session), Math.max(wait, 0))
      return
    }

    session.lastProgressAt = Date.now()
    this.broadcast(session, encodeProgress(completed, total), 'download')
  }

  /** Whatever waits for the timer goes out now: later frames must not overtake it */
  flushProgress(session: DownloadSession): void {
    const pending = session.pendingProgress
    clearTimeout(session.progressTimer)
    session.progressTimer = undefined
    session.pendingProgress = undefined
    if (!pending) return

    session.lastProgressAt = Date.now()
    this.broadcast(session, encodeProgress(pending.completed, pending.total), 'download')
  }

  broadcast(session: DownloadSession, buffer: Buffer, cache?: StatusCacheKey): void {
    if (session.pendingProgress) this.flushProgress(session)

    if (cache === 'download') {
      session.lastDownloadBuffer = buffer
      if (Date.now() - session.lastDownloadPersistAt >= DOWNLOAD_STATUS_PERSIST_INTERVAL_MS) {
        this.persistDownloadStatus(session)
      }
    } else if (cache === 'pack') {
      this.flushDownloadStatus(session).catch((error) => Log.warn(`Failed to flush download status for ${session.hash}: ${error}`))
      session.lastPackBuffer = buffer
      this.deps.sessionStore.update(session.hash, { lastPackStatus: buffer.toString('base64') }).catch((error) => Log.warn(`Failed to persist pack status for ${session.hash}: ${error}`))
    } else if (cache === 'link') {
      session.lastLinkBuffer = buffer
      this.deps.sessionStore.update(session.hash, { lastLinkStatus: buffer.toString('base64') }).catch((error) => Log.warn(`Failed to persist link status for ${session.hash}: ${error}`))
    }

    this.send(session, buffer)
  }

  /** Stores the finished download in one write, then sends its link */
  async broadcastLink(session: DownloadSession, filename: string): Promise<void> {
    this.flushProgress(session)
    const link = `/download/${session.hash}/${encodeURIComponent(filename)}`
    session.downloadLink = link
    const buffer = encodeLink(link)

    session.downloadCompleted = true
    session.lastDownloadPersistAt = Date.now()
    await this.deps.sessionStore.update(session.hash, {
      downloadCompleted: true,
      ...(session.lastDownloadBuffer ? { lastDownloadStatus: session.lastDownloadBuffer.toString('base64') } : {}),
      downloadLink: link,
      lastLinkStatus: buffer.toString('base64')
    })

    session.lastLinkBuffer = buffer
    this.send(session, buffer)
  }

  closeClients(session: DownloadSession, code = 1000, reason?: string): void {
    this.flushProgress(session)
    for (const client of Array.from(session.clients)) {
      try {
        client.close(code, reason)
      } catch (error) {
        Log.warn(`Failed to close client in session ${session.hash}: ${error}`)
      }
    }
  }
}
