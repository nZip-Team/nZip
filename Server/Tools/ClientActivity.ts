const HOUR_MS = 60 * 60 * 1000
const MAX_CLIENTS = 20_000
/** At capacity, a full prune runs at most once per this many new clients; the others evict the least recently used one */
const PRUNE_EVERY_INSERTS = 1000
/** Starts kept per client; a cap above this could never trigger */
export const MAX_TRACKED_STARTS = 1000
const MAX_CHAINS = 16
const MAX_EXEMPT = 10_000
/** A gallery id this close above the last one of a run continues it, so a crawler that skips a missing id stays one run */
export const SEQUENTIAL_MAX_GAP = 10

interface Chain {
  /** Last gallery id of the run */
  last: number
  length: number
  /** When the run last grew */
  at: number
}

interface Client {
  /** When each download start that needed a real download happened, oldest first */
  starts: number[]
  chains: Chain[]
  /** Until when the client counts as a sequential crawler; 0 while it does not */
  crawlerUntil: number
}

/**
 * What each client did in the last hour, keyed by client tag: how many downloads it started that needed a real
 * download, and whether it walks gallery ids in order. Clients behind a private or unknown address are not tracked.
 */
export default class ClientActivity {
  private clients = new Map<string, Client>()
  private exempt = new Set<string>()
  private insertsSincePrune = 0

  constructor(private readonly now: () => number = Date.now) {
    const timer = setInterval(() => this.prune(), 10 * 60 * 1000)
    if (timer.unref) timer.unref()
  }

  /** A client behind a proxy without a client header is shared by everyone behind it: never counted, never limited */
  markExempt(key: string): void {
    if (this.exempt.has(key)) return
    if (this.exempt.size >= MAX_EXEMPT) this.exempt.clear()
    this.exempt.add(key)
  }

  isExempt(key: string): boolean {
    return !key || key === 'unknown' || this.exempt.has(key)
  }

  /** Download starts of the client within the last hour */
  count(key: string): number {
    const client = this.clients.get(key)
    if (!client) return 0
    this.expire(client, this.now())
    return client.starts.length
  }

  /** Seconds until the client has room for another start under `cap`; 0 when it has room now */
  retryAfterSeconds(key: string, cap: number): number {
    const client = this.clients.get(key)
    if (!client || cap <= 0) return 0
    const now = this.now()
    this.expire(client, now)
    if (client.starts.length < cap) return 0
    const frees = client.starts[client.starts.length - cap]!
    return Math.max(1, Math.ceil((frees + HOUR_MS - now) / 1000))
  }

  /** Counts a start that needs a real download; false (and not counted) when the client is at `cap`; 0 = no cap */
  tryStart(key: string, cap: number): boolean {
    if (this.isExempt(key)) return true
    const client = this.get(key)
    const now = this.now()
    this.expire(client, now)
    if (cap > 0 && client.starts.length >= cap) return false
    client.starts.push(now)
    if (client.starts.length > MAX_TRACKED_STARTS) client.starts.shift()
    return true
  }

  /**
   * Notes the gallery a client starts; a client that starts `threshold` galleries whose ids ascend in one run within an
   * hour is a crawler for the next hour. 0 = detection off.
   * @returns true when this start made the client one
   */
  noteGallery(key: string, id: number, threshold: number): boolean {
    if (threshold <= 0 || !Number.isFinite(id) || this.isExempt(key)) return false
    const client = this.get(key)
    const now = this.now()
    this.expire(client, now)

    const wasCrawler = client.crawlerUntil > now
    let chain = client.chains.find((entry) => id > entry.last && id - entry.last <= SEQUENTIAL_MAX_GAP)
    if (chain) {
      chain.last = id
      chain.length++
      chain.at = now
    } else if (client.chains.some((entry) => entry.last === id)) {
      return false
    } else {
      chain = { last: id, length: 1, at: now }
      client.chains.push(chain)
      if (client.chains.length > MAX_CHAINS) client.chains.shift()
    }

    if (chain.length >= threshold) client.crawlerUntil = now + HOUR_MS
    return !wasCrawler && client.crawlerUntil > now
  }

  isCrawler(key: string): boolean {
    const client = this.clients.get(key)
    return !!client && client.crawlerUntil > this.now()
  }

  /** For each threshold, how many clients started at least that many downloads in the last hour */
  clientsOver(thresholds: readonly number[]): Array<[number, number]> {
    const now = this.now()
    const counts = thresholds.map(() => 0)
    for (const client of this.clients.values()) {
      this.expire(client, now)
      thresholds.forEach((threshold, i) => {
        if (client.starts.length >= threshold) counts[i]!++
      })
    }
    return thresholds.map((threshold, i) => [threshold, counts[i]!])
  }

  get size(): number {
    return this.clients.size
  }

  /** The client of a key, created when new; the Map keeps the least recently used client first, so a touched one moves last */
  private get(key: string): Client {
    let client = this.clients.get(key)
    if (client) {
      this.clients.delete(key)
      this.clients.set(key, client)
      return client
    }
    if (this.clients.size >= MAX_CLIENTS) {
      if (++this.insertsSincePrune >= PRUNE_EVERY_INSERTS) this.prune()
      if (this.clients.size >= MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!)
    }
    client = { starts: [], chains: [], crawlerUntil: 0 }
    this.clients.set(key, client)
    return client
  }

  private expire(client: Client, now: number): void {
    let drop = 0
    while (drop < client.starts.length && now - client.starts[drop]! >= HOUR_MS) drop++
    if (drop > 0) client.starts.splice(0, drop)
    if (client.chains.length > 0) client.chains = client.chains.filter((chain) => now - chain.at < HOUR_MS)
  }

  prune(): void {
    this.insertsSincePrune = 0
    const now = this.now()
    for (const [key, client] of this.clients) {
      this.expire(client, now)
      if (client.starts.length === 0 && client.chains.length === 0 && client.crawlerUntil <= now) this.clients.delete(key)
    }
  }
}
