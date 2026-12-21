/**
 * Messages between the server and the core workers.
 *
 * Request  → { reqId, cmd, ...args }
 * Response → { reqId, type: 'result', ok: true, data } | { ..., ok: true, value }
 *          | { reqId, type: 'result', ok: false, error } | { ..., ok: false, errorCode }
 *          | { reqId, type: 'progress', completed, total }
 *          | { reqId, type: 'packStart' }
 * A worker posts { type: 'closed' } once it has finished after a shutdown command.
 */

export interface CoreCommand {
  reqId: string
  cmd: string
  hash?: string
  galleryId?: string
  processId?: string
  data?: Record<string, unknown>
  images?: string[]
  downloadDir?: string
  filename?: string
  format?: string
  concurrentDownloads?: number
  debug?: boolean
}

export interface CoreResponse {
  reqId: string
  type: 'result' | 'progress' | 'packStart'
  ok?: boolean
  error?: string
  errorCode?: number
  data?: unknown
  value?: unknown
  completed?: number
  total?: number
}

export interface CoreClosed {
  type: 'closed'
}

export type CoreMessage = CoreResponse | CoreClosed

/** Posts core messages from inside a worker */
export function reply(message: CoreMessage): void {
  postMessage(message)
}

export function ok(reqId: string, data: unknown = null): void {
  reply({ reqId, type: 'result', ok: true, data })
}

export function okValue(reqId: string, value: unknown): void {
  reply({ reqId, type: 'result', ok: true, value })
}

export function fail(reqId: string, error: string): void {
  reply({ reqId, type: 'result', ok: false, error })
}

export function failCode(reqId: string, errorCode: number): void {
  reply({ reqId, type: 'result', ok: false, errorCode })
}

/**
 * Passes on at most one progress report per interval, so a 244-page gallery costs a handful of
 * messages and frames instead of 244. Reports are cumulative: a held one is superseded by the next,
 * and the final report (completed == total) goes out at once.
 */
export class ProgressThrottle {
  private lastSent = -Infinity
  private held: [number, number] | undefined
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private send: (completed: number, total: number) => void,
    private intervalMs = 100
  ) {}

  report(completed: number, total: number): void {
    this.held = [completed, total]
    const wait = this.lastSent + this.intervalMs - performance.now()
    if (completed >= total || wait <= 0) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), wait)
  }

  /** Sends the held report now */
  flush(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.held) return
    const [completed, total] = this.held
    this.held = undefined
    this.lastSent = performance.now()
    this.send(completed, total)
  }

  /** Drops the held report */
  cancel(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.held = undefined
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
