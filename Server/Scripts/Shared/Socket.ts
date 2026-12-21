// The gallery WebSocket with reconnects, shared by the download page and the search result buttons

import { QUICK_WINDOW_MS, RESTART_CODES, quickDelay, reconnectDelay } from './Backoff'
import { track } from './Track'

export function galleryWsUrl(id: string, search = ''): string {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/g/${id}${search}`
}

export interface GallerySocketHandlers {
  /** reconnected is true when an earlier connection of this session had opened */
  open: (reconnected: boolean) => void
  message: (data: string | ArrayBuffer) => void
  reconnecting?: (attempt: number) => void
  /** No more connections. opened is false when none ever opened: a refused upgrade, usually the rate limit */
  closed: (info: { opened: boolean; code: number }) => void
}

// The server rejects with 1008 (policy) and 1011 (error); trying again would get the same answer
const FINAL_CODES = [1008, 1011]
/** Failed tries with an unclear /healthz answer a quick window allows, below the server's block threshold for early retries */
const QUICK_FAILED_TRIES = 2

/**
 * 'up' only when the server itself answers that it is up, so a refused upgrade was refused on purpose; 'down' when
 * nothing answers or a proxy reports the server unreachable (5xx). Any other answer of the edge in front of the server
 * (a Cloudflare challenge is a 403) says nothing either way.
 */
async function serverState(): Promise<'up' | 'down' | 'unclear'> {
  try {
    const response = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(1500) })
    if (response.ok) return 'up'
    return response.status >= 500 ? 'down' : 'unclear'
  } catch {
    return 'down'
  }
}

/**
 * Reconnects only a connection that had opened. After a restart close (1012, 1001, or 1006 on an open connection) it retries every second for a
 * few seconds, as long as the server stays down; every other drop, and a try that the server answered but refused,
 * waits longer after each failed try (see reconnectDelay). A refused first upgrade (a 429 shows up as 1006) is
 * reported at once, since retrying it would spend more of the per-minute WebSocket limit.
 */
export class GallerySocket {
  private socket: WebSocket | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Reconnects since the last open, quick or not */
  private attempts = 0
  /** Slow reconnects since the last open: the step in reconnectDelay and the count against maxAttempts */
  private slowAttempts = 0
  /** Until when failed tries are retried quickly */
  private quickUntil = 0
  /** Failed tries in the current quick window */
  private quickFailures = 0
  private stopped = false
  public opened = false

  constructor(
    private readonly url: string,
    private readonly handlers: GallerySocketHandlers,
    private readonly maxAttempts = 10
  ) {}

  public start(): void {
    this.stopped = false
    this.connect()
  }

  /** Close for good; no handler runs after this */
  public stop(): void {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.socket?.close()
    this.socket = null
  }

  public send(command: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Connection is not open')
    this.socket.send(JSON.stringify(command))
  }

  private connect(): void {
    const socket = new WebSocket(this.url)
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    let connected = false

    // A replaced or stopped socket's late events must not reach the handlers
    const stale = () => this.stopped || this.socket !== socket

    socket.addEventListener('open', () => {
      if (stale()) return
      connected = true
      const reconnected = this.opened
      const attempt = this.attempts
      this.opened = true
      this.attempts = 0
      this.slowAttempts = 0
      if (reconnected) track('ws_reconnect', { attempt })
      this.handlers.open(reconnected)
    })

    socket.addEventListener('message', (event) => {
      if (stale()) return
      this.handlers.message(event.data as string | ArrayBuffer)
    })

    socket.addEventListener('close', async (event) => {
      if (stale()) return

      const retry = this.opened && !FINAL_CODES.includes(event.code)
      // Only a connection that was open counts: a 1006 on a try that never opened is a refused upgrade or no server
      if (retry && connected && RESTART_CODES.includes(event.code)) {
        this.quickUntil = Date.now() + QUICK_WINDOW_MS
        this.quickFailures = 0
      }
      let quick = Date.now() < this.quickUntil
      // A failed try during a restart keeps the quick pace only while the server is really down, and for a few tries:
      // a refusal behind an edge that hides /healthz looks the same, and the server blocks clients that keep retrying early
      if (retry && quick && !connected) {
        const state = await serverState()
        if (state === 'up' || (state === 'unclear' && ++this.quickFailures > QUICK_FAILED_TRIES)) quick = false
      }
      if (!quick) this.quickUntil = 0
      if (stale()) return

      if (retry && (quick || this.slowAttempts < this.maxAttempts)) {
        const delay = quick ? quickDelay() : reconnectDelay(this.slowAttempts++)
        this.attempts++
        this.handlers.reconnecting?.(this.attempts)
        this.timer = setTimeout(() => {
          this.timer = null
          if (!this.stopped) this.connect()
        }, delay)
        return
      }

      this.socket = null
      this.handlers.closed({ opened: this.opened, code: event.code })
    })
  }
}
