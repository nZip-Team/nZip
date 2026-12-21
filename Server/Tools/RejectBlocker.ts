import { subscriberKey } from './TrustedProxy'

interface Rejects {
  /** When each recent early retry happened, oldest first */
  rejects: number[]
  /** Until when the client was told to wait; 0 while it was told nothing */
  waitUntil: number
  /** When the block ends; 0 while there is none */
  until: number
}

const MAX_CLIENTS = 50_000

/**
 * Blocks a client that ignores the wait it was given: every refusal tells the client how long to wait, and `limit`
 * refusals within `windowMs` that came before that wait had passed start a block of `blockMs`, during which the caller
 * answers it without doing any work. Clients are told apart by `subscriberKey`: the address for IPv4, the /64 for IPv6, so
 * rotating through the addresses of one /64 does not escape a block. A client that waits as told is never blocked, however often it is refused.
 */
export default class RejectBlocker {
  private store = new Map<string, Rejects>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly blockMs: number,
    private readonly now: () => number = Date.now
  ) {
    const timer = setInterval(() => this.cleanup(), windowMs)
    if (timer.unref) timer.unref()
  }

  /** Seconds left of the client's block; 0 when it is not blocked */
  public blockedSeconds(address: string): number {
    const record = this.store.get(subscriberKey(address))
    if (!record || record.until <= this.now()) return 0
    return Math.ceil((record.until - this.now()) / 1000)
  }

  /** Records a refusal that told the client to wait `retryAfterSeconds`; true when it started a block */
  public reject(address: string, retryAfterSeconds: number): boolean {
    if (this.limit <= 0) return false
    const key = subscriberKey(address)
    const now = this.now()
    let record = this.store.get(key)
    if (!record) {
      if (this.store.size >= MAX_CLIENTS) this.store.delete(this.store.keys().next().value!)
      record = { rejects: [], waitUntil: 0, until: 0 }
      this.store.set(key, record)
    }
    if (record.until > now) return false

    const early = now < record.waitUntil
    record.waitUntil = Math.max(record.waitUntil, now + retryAfterSeconds * 1000)
    if (!early) return false

    record.rejects = record.rejects.filter((time) => now - time < this.windowMs)
    record.rejects.push(now)
    if (record.rejects.length < this.limit) return false

    record.rejects = []
    record.until = now + this.blockMs
    return true
  }

  private cleanup(): void {
    const now = this.now()
    for (const [key, record] of this.store) {
      if (record.until <= now && record.waitUntil <= now && record.rejects.every((time) => now - time >= this.windowMs)) this.store.delete(key)
    }
  }
}
