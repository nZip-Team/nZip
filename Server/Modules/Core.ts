/**
 * Bridge between the server and the core: two Bun workers, one for session commands and one for
 * downloads and archive builds, so neither a busy database nor a big pack stalls the event loop.
 */

import fs from 'fs'
import path from 'path'
import Log from '../Tools/Log'
import { startInterval } from '../Tools/Interval'
import Config from '../../Config'
import { processID } from '../Runtime'
import { coreCallTimeouts, coreRestarts } from '../Tools/Metrics'
import { releaseThreadLocks } from '../Core/ArchiveLock'
import type { CoreCommand, CoreMessage, CoreResponse } from '../Core/Protocol'

// Answered as soon as the core reads them; a silent core must not leave callers waiting forever
const DEFAULT_CALL_TIMEOUT_MS = 30000
// Run for as long as the gallery or the archive takes
const UNTIMED_COMMANDS: ReadonlySet<string> = new Set(['download.start', 'download.packFormat', 'download.extractArchive'])
const RESTART_RETRY_MS = 5000
const PING_CACHE_MS = 1000

export interface DownloadConfig {
  hash: string
  images: string[]
  filename: string
  downloadDir: string
  concurrentDownloads: number
  debug?: boolean
  onProgress: (completed: number, total: number) => void
  onPackStart: () => void
  isAborting: () => boolean
}

export type DownloadResult =
  | { success: true; missingPages?: number[] }
  // 0x03: no page is available
  | { success: false; errorCode: 0x01 | 0x03 | 0x11 }

export interface IDownloadManager {
  run(config: DownloadConfig): Promise<DownloadResult>
  stopDownload(hash: string): Promise<void>
  hasActiveDownload(hash: string): boolean
  stopAll(): void
  cleanTempFiles(downloadDir: string, filename: string): void
  packFormat(downloadDir: string, filename: string, hash: string, format: string, images: string[]): Promise<void>
  extractArchive(downloadDir: string, filename: string): Promise<void>
}

export interface SharedSessionData {
  id: string
  hash: string
  downloadCompleted: boolean
  isDownloading: boolean
  downloadingBy?: string | null
  filename?: string | null
  downloadLink?: string | null
  lastDownloadStatus?: string | null
  lastPackStatus?: string | null
  lastLinkStatus?: string | null
  isAborting: boolean
  createdAt: number
  lastActivityAt: number
}

const NULLABLE_SESSION_KEYS: ReadonlySet<keyof SharedSessionData> = new Set(['downloadingBy', 'filename', 'downloadLink', 'lastDownloadStatus', 'lastPackStatus', 'lastLinkStatus'])

export interface ISessionStore {
  getOrCreate(id: string, hash: string): Promise<SharedSessionData>
  get(hash: string): SharedSessionData | null | Promise<SharedSessionData | null>
  update(hash: string, data: Partial<SharedSessionData>): Promise<void>
  touch(hash: string): Promise<void>
  delete(hash: string): Promise<void>
  exists(hash: string): Promise<boolean>
  tryAcquireLock(hash: string, processID: string): Promise<boolean>
  refreshLock(hash: string, processID: string): Promise<boolean>
  releaseLock(hash: string, processID: string): Promise<void>
  close(): Promise<void>
  getAll(): SharedSessionData[] | Promise<SharedSessionData[]>
}

type WorkerName = 'SessionWorker' | 'JobWorker'

interface PendingRequest {
  worker: WorkerName
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  onProgress?: (completed: number, total: number) => void
  onPackStart?: () => void
  timer?: ReturnType<typeof setTimeout>
}

interface CallOptions {
  onProgress?: PendingRequest['onProgress']
  onPackStart?: PendingRequest['onPackStart']
  /** 0 waits without a limit; the default depends on the command */
  timeoutMs?: number
}

interface CoreWorker {
  worker: Worker
  /** Resolves once the worker reports it finished after a shutdown command */
  closed: Promise<void>
}

/** The worker's script: inside a compiled executable, built next to Main.js in an image, the source in a checkout */
function workerScript(name: WorkerName): string {
  const source = path.join(import.meta.dir, '..', 'Core', `${name}.ts`)
  if (Bun.isStandaloneExecutable) return source
  const candidates = [path.join(process.cwd(), 'Workers', `${name}.js`), source]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[1]!
}

export class Core {
  private dbPath: string
  private workers = new Map<WorkerName, CoreWorker>()
  private pending = new Map<string, PendingRequest>()
  private reqCounter = 0
  private closing = false
  private restarting = new Set<WorkerName>()
  private pingOkUntil = 0
  private pinging: Promise<boolean> | null = null
  /** Shortened by tests */
  private restartRetryMs = RESTART_RETRY_MS

  readonly sessionStore: ISessionStore
  readonly downloadManager: CoreDownloadManager

  constructor() {
    const cwd = process.cwd()
    this.dbPath = path.join(cwd, fs.existsSync(path.join(cwd, 'Server')) ? 'Server' : '', 'Cache', 'sessions.db')
    this.sessionStore = new CoreSessionStore(this)
    this.downloadManager = new CoreDownloadManager(this)
  }

  async start(): Promise<void> {
    this.closing = false
    // Both at once: each spawn waits for its worker to answer
    await Promise.all((['SessionWorker', 'JobWorker'] as const).filter((name) => !this.workers.has(name)).map((name) => this.spawn(name)))
    Log.info('Core: workers started')
  }

  /** Starts one worker and waits until it answers */
  private async spawn(name: WorkerName): Promise<CoreWorker> {
    const worker = new Worker(workerScript(name), {
      env: { ...process.env, NZIP_VERSION: Config.version, NZIP_PROCESS_ID: processID, NZIP_SESSION_DB: this.dbPath }
    })

    // Bun reports it, the types do not; it reads -1 once the worker has closed
    const { threadId } = worker as Worker & { threadId: number }
    let markClosed!: () => void
    const closed = new Promise<void>((resolve) => (markClosed = resolve))
    const entry: CoreWorker = { worker, closed }

    worker.addEventListener('message', (event: MessageEvent<CoreMessage>) => {
      if (event.data.type === 'closed') markClosed()
      else this.handleResponse(event.data)
    })
    worker.addEventListener('error', (event) => {
      Log.error(`Core: ${name} error: ${event.message}`)
      this.failWorker(name, entry, 'worker error')
    })
    worker.addEventListener('close', () => {
      // Its descriptors outlive it, and with them the archive locks it held
      releaseThreadLocks(threadId)
      markClosed()
      if (!this.closing) this.failWorker(name, entry, 'worker exited')
    })

    this.workers.set(name, entry)
    try {
      await this.callStreaming({ cmd: 'ping' }, { timeoutMs: 10000 }, name)
    } catch (error) {
      // One that never answered is no worker: leaving it in the map would hide that nothing runs
      this.discard(name, entry, 'worker did not start')
      throw error
    }
    return entry
  }

  /** Stops a worker and fails the requests waiting on it, unless a replacement took its place */
  private discard(name: WorkerName, entry: CoreWorker, reason: string): void {
    entry.worker.terminate()
    if (this.workers.get(name) !== entry) return
    this.workers.delete(name)
    this.rejectAll(new Error(`Core: ${name} unavailable (${reason})`), name)
  }

  /** The worker's requests fail now, even while it is being replaced; it is replaced unless that is under way */
  private failWorker(name: WorkerName, entry: CoreWorker, reason: string): void {
    if (this.workers.get(name) !== entry) return
    this.rejectAll(new Error(`Core: ${name} unavailable (${reason})`), name)
    void this.restart(name, entry, reason)
  }

  /** Replaces a failed worker, trying again every few seconds until one starts or the core closes */
  private async restart(name: WorkerName, entry: CoreWorker, reason: string): Promise<void> {
    if (this.closing || this.restarting.has(name) || this.workers.get(name) !== entry) return
    this.restarting.add(name)
    this.pingOkUntil = 0
    coreRestarts.inc()
    Log.warn(`Core: ${name} ${reason} - restarting`)
    this.discard(name, entry, reason)

    try {
      while (!this.closing) {
        try {
          const started = await this.spawn(name)
          if (this.closing) this.discard(name, started, 'core closed')
          else Log.info(`Core: ${name} restarted`)
          return
        } catch (error) {
          Log.error(`Core: failed to restart ${name}: ${error}`)
        }
        // /healthz reports the core down meanwhile
        await Bun.sleep(this.restartRetryMs)
      }
    } finally {
      this.restarting.delete(name)
    }
  }

  /** Mark backend as entering shutdown to prevent auto-restart races. */
  prepareForShutdown(): void {
    this.closing = true
  }

  /**
   * Asks both workers to finish, then stops them
   * @param exitTimeoutMs How long the core may finish its jobs after acknowledging; it waits up to 60 s for them
   */
  async close(exitTimeoutMs = 65000): Promise<void> {
    this.closing = true
    await Promise.all(
      [...this.workers].map(async ([name, entry]) => {
        try {
          await this.callStreaming({ cmd: 'shutdown' }, { timeoutMs: 5000 }, name)
          await Promise.race([entry.closed, Bun.sleep(exitTimeoutMs)])
        } catch {
          // The worker is stopped below either way
        }
        entry.worker.terminate()
      })
    )
    this.workers.clear()
    this.rejectAll(new Error('Core: closed'))
  }

  /** Whether both workers run and none is being replaced */
  isAlive(): boolean {
    return this.restarting.size === 0 && this.workers.size === 2
  }

  /** Round trip through both workers' command loops; a success counts for a second, and callers share a ping in flight */
  async ping(timeoutMs = 2000): Promise<boolean> {
    if (!this.isAlive()) return false
    if (performance.now() < this.pingOkUntil) return true
    this.pinging ??= this.roundTrip(timeoutMs).finally(() => (this.pinging = null))
    return this.pinging
  }

  private async roundTrip(timeoutMs: number): Promise<boolean> {
    try {
      await Promise.all([this.callStreaming({ cmd: 'ping' }, { timeoutMs }, 'SessionWorker'), this.callStreaming({ cmd: 'ping' }, { timeoutMs }, 'JobWorker')])
      this.pingOkUntil = performance.now() + PING_CACHE_MS
      return true
    } catch {
      this.pingOkUntil = 0
      return false
    }
  }

  private rejectAll(error: Error, worker?: WorkerName): void {
    for (const [reqId, pending] of this.pending) {
      if (worker && pending.worker !== worker) continue
      if (pending.timer) clearTimeout(pending.timer)
      this.pending.delete(reqId)
      pending.reject(error)
    }
  }

  private settle(reqId: string): PendingRequest | undefined {
    const pending = this.pending.get(reqId)
    if (!pending) return undefined
    this.pending.delete(reqId)
    if (pending.timer) clearTimeout(pending.timer)
    return pending
  }

  call<T = unknown>(cmdFields: Omit<CoreCommand, 'reqId'>): Promise<T> {
    return this.callStreaming<T>(cmdFields)
  }

  /**
   * Sends a command to the worker that owns it and resolves on its result.
   * Progress and packStart messages go to the callbacks in opts.
   */
  callStreaming<T = unknown>(cmdFields: Omit<CoreCommand, 'reqId'>, opts?: CallOptions, target?: WorkerName): Promise<T> {
    return new Promise((resolve, reject) => {
      const cmd = cmdFields.cmd
      const name = target ?? (cmd.startsWith('session.') ? 'SessionWorker' : 'JobWorker')
      const entry = this.workers.get(name)
      if (!entry) {
        reject(new Error(this.closing ? 'Core: closed' : this.restarting.has(name) ? 'Core: restarting' : 'Core: not started'))
        return
      }

      const reqId = `r${++this.reqCounter}`
      const timeoutMs = opts?.timeoutMs ?? (UNTIMED_COMMANDS.has(cmd) ? 0 : DEFAULT_CALL_TIMEOUT_MS)
      const pending: PendingRequest = { worker: name, resolve: resolve as (value: unknown) => void, reject, onProgress: opts?.onProgress, onPackStart: opts?.onPackStart }
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending.get(reqId) !== pending) return
          this.pending.delete(reqId)
          coreCallTimeouts.inc({ cmd })
          reject(new Error(`Core: ${cmd} timed out after ${timeoutMs} ms`))
        }, timeoutMs)
      }
      this.pending.set(reqId, pending)
      DebugLog(`Core ->  [${reqId}] ${cmd}`)
      entry.worker.postMessage({ reqId, ...cmdFields })
    })
  }

  private handleResponse(resp: CoreResponse): void {
    const pending = this.pending.get(resp.reqId)
    if (!pending) {
      DebugLog(`Core <-  [${resp.reqId}] orphaned ${resp.type} (no pending request)`)
      return
    }

    if (resp.type === 'progress') {
      pending.onProgress?.(resp.completed ?? 0, resp.total ?? 0)
      return
    }

    if (resp.type === 'packStart') {
      pending.onPackStart?.()
      return
    }

    this.settle(resp.reqId)

    if (!resp.ok) {
      if (resp.errorCode !== undefined) {
        DebugLog(`Core <-  [${resp.reqId}] result error code=0x${resp.errorCode.toString(16)}`)
        // Download error - resolve with a typed failure object rather than reject.
        pending.resolve({ success: false, errorCode: resp.errorCode })
      } else {
        DebugLog(`Core <-  [${resp.reqId}] result error: ${resp.error}`)
        pending.reject(new Error(resp.error ?? 'Core: unknown error'))
      }
      return
    }

    // Scalar value (bool) or object data
    pending.resolve(resp.value !== undefined ? resp.value : (resp.data ?? null))
  }
}

class CoreSessionStore implements ISessionStore {
  constructor(private backend: Core) {}

  async getOrCreate(id: string, hash: string): Promise<SharedSessionData> {
    return this.backend.call<SharedSessionData>({ cmd: 'session.getOrCreate', hash, galleryId: id })
  }

  async get(hash: string): Promise<SharedSessionData | null> {
    return this.backend.call<SharedSessionData | null>({ cmd: 'session.get', hash })
  }

  async update(hash: string, data: Partial<SharedSessionData>): Promise<void> {
    const clean: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data) as Array<[keyof SharedSessionData, unknown]>) {
      if (value === undefined) {
        if (NULLABLE_SESSION_KEYS.has(key)) {
          clean[key] = null
        }
        continue
      }
      clean[key] = value
    }

    await this.backend.call({ cmd: 'session.update', hash, data: clean })
  }

  async touch(hash: string): Promise<void> {
    await this.backend.call({ cmd: 'session.touch', hash })
  }

  async delete(hash: string): Promise<void> {
    await this.backend.call({ cmd: 'session.delete', hash })
  }

  async exists(hash: string): Promise<boolean> {
    return this.backend.call<boolean>({ cmd: 'session.exists', hash })
  }

  async getAll(): Promise<SharedSessionData[]> {
    const result = await this.backend.call<SharedSessionData[] | null>({ cmd: 'session.getAll' })
    return result ?? []
  }

  async tryAcquireLock(hash: string, processID: string): Promise<boolean> {
    return this.backend.call<boolean>({ cmd: 'session.tryAcquireLock', hash, processId: processID })
  }

  async refreshLock(hash: string, processID: string): Promise<boolean> {
    return this.backend.call<boolean>({ cmd: 'session.refreshLock', hash, processId: processID })
  }

  async releaseLock(hash: string, processID: string): Promise<void> {
    await this.backend.call({ cmd: 'session.releaseLock', hash, processId: processID })
  }

  async close(): Promise<void> {
    // Backend shutdown is handled by Core.close()
  }
}

/**
 * Runs downloads in the job worker. Active hashes are tracked here,
 * so hasActiveDownload() stays synchronous.
 */
export class CoreDownloadManager implements IDownloadManager {
  /** Hashes of currently-running download.start requests. */
  private active = new Set<string>()

  constructor(private backend: Core) {}

  async run(config: DownloadConfig): Promise<DownloadResult> {
    DebugLog(`Core: download.start ${config.hash} (${config.images.length} images, concurrency=${config.concurrentDownloads})`)
    this.active.add(config.hash)

    // Poll config.isAborting() and forward abort signals to the worker
    let abortSent = false
    const pollInterval = startInterval(() => {
      if (!abortSent && config.isAborting()) {
        abortSent = true
        pollInterval.stop()
        DebugLog(`Core: abort signal forwarded for ${config.hash}`)
        this.stopDownload(config.hash).catch(() => {})
      }
    }, 200)

    try {
      const result = await this.backend.callStreaming<DownloadResult>(
        {
          cmd: 'download.start',
          hash: config.hash,
          images: config.images,
          downloadDir: config.downloadDir,
          filename: config.filename,
          concurrentDownloads: config.concurrentDownloads,
          debug: config.debug ?? false
        },
        {
          onProgress: config.onProgress,
          onPackStart: config.onPackStart
        }
      )
      DebugLog(`Core: download.start finished ${config.hash} success=${result.success}`)
      return result
    } finally {
      pollInterval.stop()
      this.active.delete(config.hash)
    }
  }

  async stopDownload(hash: string): Promise<void> {
    await this.backend.call({ cmd: 'download.stop', hash })
  }

  /** Synchronous check backed by local tracking of in-flight run() calls. */
  hasActiveDownload(hash: string): boolean {
    return this.active.has(hash)
  }

  stopAll(): void {
    this.backend.call({ cmd: 'download.stopAll' }).catch(() => {})
  }

  cleanTempFiles(downloadDir: string, filename: string): void {
    this.backend.call({ cmd: 'download.cleanTempFiles', downloadDir, filename }).catch((err) => Log.warn(`Core: cleanTempFiles error: ${err}`))
  }

  async packFormat(downloadDir: string, filename: string, hash: string, format: string, images: string[]): Promise<void> {
    await this.backend.call({ cmd: 'download.packFormat', downloadDir, filename, hash, format, images })
  }

  async extractArchive(downloadDir: string, filename: string): Promise<void> {
    await this.backend.call({ cmd: 'download.extractArchive', downloadDir, filename })
  }
}

function DebugLog(...args: unknown[]): void {
  if (process.env['NODE_ENV'] === 'development') {
    Log.debug(...args)
  }
}
