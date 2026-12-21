import './env'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { upgradeWebSocket, websocket } from '@hono/bun'
import { Hono } from 'hono'

import Config, { sequentialThreshold } from '../Config'
import type { DownloadConfig, ISessionStore, SharedSessionData } from '../Server/Modules/Core'
import { OP_DOWNLOAD_ERROR, OP_DOWNLOAD_LINK } from '../Server/Protocol'
import type ArchiveStore from '../Server/Storage'
import type Lease from '../Server/Storage/Lease'
import ClientActivity, { MAX_TRACKED_STARTS, SEQUENTIAL_MAX_GAP } from '../Server/Tools/ClientActivity'
import { crawlerDetections, crawlerStartsQueued, downloads, downloadsRefused, registry } from '../Server/Tools/Metrics'
import type nh from '../Server/Tools/nh'
import WebSocketHandler from '../Server/WebSocket'

const HOUR = 60 * 60 * 1000

describe('heavy client settings', () => {
  test('every control is off by default', () => {
    expect(Config.maxDownloadsPerIPHour).toBe(0)
    expect(Config.crawlerSequentialThreshold).toBe(0)
  })

  test('the sequential threshold stays off at 0 and is at least 2 otherwise', () => {
    expect(sequentialThreshold(0)).toBe(0)
    expect(sequentialThreshold(1)).toBe(2)
    expect(sequentialThreshold(10)).toBe(10)
  })

  test('the new series exist at 0 before the first event', () => {
    const text = registry.render()
    // Other tests in the same process may have counted refusals already
    expect(text).toMatch(/nzip_downloads_refused_total\{reason="ip_hourly_cap"\} \d+/)
    expect(text).toMatch(/nzip_downloads_total\{result="refused"\} \d+/)
  })
})

describe('ClientActivity: hourly starts', () => {
  test('counts starts of the last hour and refuses over the cap without counting the refusal', () => {
    let now = 1_000_000
    const activity = new ClientActivity(() => now)
    expect(activity.tryStart('a', 3)).toBe(true)
    now += 60_000
    expect(activity.tryStart('a', 3)).toBe(true)
    now += 60_000
    expect(activity.tryStart('a', 3)).toBe(true)
    expect(activity.count('a')).toBe(3)

    expect(activity.tryStart('a', 3)).toBe(false)
    expect(activity.tryStart('a', 3)).toBe(false)
    expect(activity.count('a')).toBe(3)
    // The oldest start leaves the hour 58 minutes from now
    expect(activity.retryAfterSeconds('a', 3)).toBe(58 * 60)
    expect(activity.tryStart('b', 3)).toBe(true)
  })

  test('the hour rolls: a start frees its place exactly one hour later', () => {
    let now = 0
    const activity = new ClientActivity(() => now)
    activity.tryStart('a', 2)
    now += 10 * 60_000
    activity.tryStart('a', 2)
    expect(activity.tryStart('a', 2)).toBe(false)
    now = HOUR - 1
    expect(activity.tryStart('a', 2)).toBe(false)
    now = HOUR
    expect(activity.tryStart('a', 2)).toBe(true)
    expect(activity.tryStart('a', 2)).toBe(false)
    expect(activity.retryAfterSeconds('a', 2)).toBe(600)
    now = HOUR + 10 * 60_000
    expect(activity.retryAfterSeconds('a', 2)).toBe(0)
  })

  test('a cap of 0 counts but never refuses', () => {
    const activity = new ClientActivity()
    for (let i = 0; i < 50; i++) expect(activity.tryStart('a', 0)).toBe(true)
    expect(activity.count('a')).toBe(50)
    expect(activity.retryAfterSeconds('a', 0)).toBe(0)
  })

  test('private and unknown clients are neither counted nor limited', () => {
    const activity = new ClientActivity()
    activity.markExempt('client:private')
    for (const key of ['client:private', 'unknown', '']) {
      for (let i = 0; i < 20; i++) expect(activity.tryStart(key, 2)).toBe(true)
      expect(activity.count(key)).toBe(0)
      expect(activity.noteGallery(key, 1, 2)).toBe(false)
    }
    expect(activity.size).toBe(0)
  })

  test('the tracked starts of one client are bounded', () => {
    const activity = new ClientActivity()
    for (let i = 0; i < MAX_TRACKED_STARTS + 50; i++) activity.tryStart('a', 0)
    expect(activity.count('a')).toBe(MAX_TRACKED_STARTS)
  })

  test('clientsOver counts clients per threshold, without any address', () => {
    const activity = new ClientActivity()
    for (let i = 0; i < 12; i++) activity.tryStart('heavy', 0)
    for (let i = 0; i < 3; i++) activity.tryStart('mid', 0)
    activity.tryStart('light', 0)
    expect(activity.clientsOver([1, 5, 10, 30])).toEqual([
      [1, 3],
      [5, 1],
      [10, 1],
      [30, 0]
    ])
  })

  test('idle clients leave the table', () => {
    let now = 0
    const activity = new ClientActivity(() => now)
    activity.tryStart('a', 0)
    activity.noteGallery('a', 5, 2)
    now = HOUR + 1
    activity.prune()
    expect(activity.size).toBe(0)
  })
})

describe('ClientActivity: sequential galleries', () => {
  test('a run of ids ascending by one is detected at the threshold, once', () => {
    const activity = new ClientActivity()
    const seen = [100, 101, 102, 103, 104, 105].map((id) => activity.noteGallery('a', id, 5))
    expect(seen).toEqual([false, false, false, false, true, false])
    expect(activity.isCrawler('a')).toBe(true)
    expect(activity.isCrawler('b')).toBe(false)
  })

  test('small gaps stay one run, large jumps and descending ids do not', () => {
    const activity = new ClientActivity()
    expect(activity.noteGallery('gaps', 100, 4)).toBe(false)
    expect(activity.noteGallery('gaps', 100 + SEQUENTIAL_MAX_GAP, 4)).toBe(false)
    expect(activity.noteGallery('gaps', 100 + 2 * SEQUENTIAL_MAX_GAP, 4)).toBe(false)
    expect(activity.noteGallery('gaps', 100 + 3 * SEQUENTIAL_MAX_GAP, 4)).toBe(true)

    const jump = SEQUENTIAL_MAX_GAP + 1
    for (const id of [100, 100 + jump, 100 + 2 * jump, 100 + 3 * jump]) expect(activity.noteGallery('jumps', id, 3)).toBe(false)
    for (const id of [500, 499, 498, 497, 496]) expect(activity.noteGallery('down', id, 3)).toBe(false)
    expect(activity.isCrawler('jumps')).toBe(false)
    expect(activity.isCrawler('down')).toBe(false)
  })

  test('interleaved lanes that step by 1000 each count as their own run', () => {
    const activity = new ClientActivity()
    const lanes = [664000, 665000, 666000]
    const flagged: boolean[] = []
    for (let step = 0; step < 4; step++) for (const lane of lanes) flagged.push(activity.noteGallery('a', lane + step, 4))
    // The first lane reaches 4 galleries in the last round
    expect(flagged.indexOf(true)).toBe(lanes.length * 3)
    expect(flagged.filter(Boolean)).toHaveLength(1)
  })

  test('the same gallery again is not a step', () => {
    const activity = new ClientActivity()
    for (let i = 0; i < 10; i++) expect(activity.noteGallery('a', 777, 3)).toBe(false)
    expect(activity.isCrawler('a')).toBe(false)
  })

  test('runs spread over more than an hour do not add up, and the flag ends an hour after the last step', () => {
    let now = 0
    const activity = new ClientActivity(() => now)
    activity.noteGallery('a', 10, 3)
    activity.noteGallery('a', 11, 3)
    now = HOUR
    expect(activity.noteGallery('a', 12, 3)).toBe(false)
    expect(activity.noteGallery('a', 13, 3)).toBe(false)
    expect(activity.noteGallery('a', 14, 3)).toBe(true)
    now += HOUR - 1
    expect(activity.isCrawler('a')).toBe(true)
    now += 1
    expect(activity.isCrawler('a')).toBe(false)
  })

  test('a threshold of 0 detects nothing and keeps nothing', () => {
    const activity = new ClientActivity()
    for (let id = 1; id <= 100; id++) expect(activity.noteGallery('a', id, 0)).toBe(false)
    expect(activity.isCrawler('a')).toBe(false)
    expect(activity.size).toBe(0)
  })
})

const rows = new Map<string, SharedSessionData>()
const store = {
  getOrCreate: async (id: string, hash: string) => {
    let row = rows.get(hash)
    if (!row) rows.set(hash, (row = { id, hash, downloadCompleted: false, isDownloading: false, isAborting: false, createdAt: Date.now(), lastActivityAt: Date.now() }))
    return row
  },
  get: (hash: string) => rows.get(hash) ?? null,
  update: async (hash: string, data: Partial<SharedSessionData>) => void Object.assign(rows.get(hash) ?? {}, data),
  touch: async () => {},
  delete: async (hash: string) => void rows.delete(hash),
  exists: async (hash: string) => rows.has(hash),
  tryAcquireLock: async (_hash: string): Promise<boolean> => true,
  refreshLock: async () => true,
  releaseLock: async () => {},
  close: async () => {},
  getAll: () => []
} satisfies ISessionStore

let gate: Promise<void> = Promise.resolve()
const started: string[] = []
const manager = {
  run: async (config: DownloadConfig) => {
    started.push(config.hash)
    await gate
    config.onPackStart()
    return { success: true as const, missingPages: [] }
  },
  stopDownload: async () => {},
  hasActiveDownload: () => false,
  stopAll: () => {},
  cleanTempFiles: () => {},
  packFormat: async () => {},
  extractArchive: async () => {}
}

let archiveState: 'exists' | 'missing' = 'missing'
let statusGate: Promise<void> = Promise.resolve()
const archives = {
  remote: false,
  status: async () => {
    await statusGate
    return archiveState
  },
  touch: () => {},
  has: async () => false,
  isUploading: () => false,
  upload: async () => {},
  flush: async () => {}
}

const fakeNh = { get: async (id: string) => ({ id, title: 'T', pages: [{ path: 'g/1.jpg' }] }) }
const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-heavy-'))
const handler = new WebSocketHandler(fakeNh as unknown as nh, downloadDir, store, manager, archives as unknown as ArchiveStore, { acquire: () => false } as unknown as Lease)
const hono = new Hono()
hono.get(
  '/ws/g/:id',
  upgradeWebSocket((c) => handler.handle(c.req.param('id')!, c.req.query('ip') ?? 'test', c.req.query('exempt') === '1'))
)
const server = Bun.serve({ port: 0, fetch: hono.fetch, websocket })

afterAll(async () => {
  await handler.close()
  await server.stop(true)
  fs.rmSync(downloadDir, { recursive: true, force: true })
})

type Client = { ws: WebSocket; frames: Buffer[]; texts: string[]; code?: number }

async function connect(id: number, ip: string, exempt = false): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/g/${id}?ip=${ip}${exempt ? '&exempt=1' : ''}`)
  ws.binaryType = 'arraybuffer'
  const client: Client = { ws, frames: [], texts: [] }
  ws.onclose = (event) => (client.code = event.code)
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') client.texts.push(event.data)
    else client.frames.push(Buffer.from(event.data as ArrayBuffer))
  }
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('socket error'))
  })
  return client
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(5)
  }
}

const hashOf = (id: number) => new Bun.CryptoHasher('md5').update(String(id)).digest('hex')
const START = JSON.stringify({ type: 'start' })
const gotLink = (client: Client) => client.frames.some((frame) => frame[0] === OP_DOWNLOAD_LINK)
const errorOf = (client: Client) =>
  client.frames
    .find((frame) => frame[0] === OP_DOWNLOAD_ERROR)
    ?.subarray(1)
    .toString()
const queuedOf = (client: Client) =>
  client.texts
    .map((text) => JSON.parse(text))
    .filter((message) => message.type === 'queued')
    .map((message) => message.position as number)

/** Opens the page of a gallery, sends start and returns once the start is answered, runs or waits in line */
async function start(id: number, ip: string, exempt = false): Promise<Client> {
  const client = await connect(id, ip, exempt)
  await until(() => server.subscriberCount(hashOf(id)) >= 1)
  client.ws.send(START)
  await until(() => gotLink(client) || errorOf(client) !== undefined || queuedOf(client).length > 0 || started.includes(hashOf(id)))
  return client
}

const refusedCount = () => downloadsRefused.get({ reason: 'ip_hourly_cap' })

describe('heavy clients in a download', () => {
  const saved = { cap: Config.maxDownloadsPerIPHour, active: Config.maxActiveDownloads, perIP: Config.maxDownloadsPerIP, threshold: Config.crawlerSequentialThreshold }
  const opened: Client[] = []

  beforeEach(() => {
    started.length = 0
    Config.maxActiveDownloads = 0
    Config.maxDownloadsPerIP = 0
  })

  afterEach(async () => {
    gate = Promise.resolve()
    statusGate = Promise.resolve()
    for (const client of opened.splice(0)) client.ws.close()
    await until(() => handler.stats().downloads === 0)
    await Bun.sleep(30)
    Config.maxDownloadsPerIPHour = saved.cap
    Config.maxActiveDownloads = saved.active
    Config.maxDownloadsPerIP = saved.perIP
    Config.crawlerSequentialThreshold = saved.threshold
    archiveState = 'missing'
  })

  const run = async (id: number, ip: string, exempt = false) => {
    const client = await start(id, ip, exempt)
    opened.push(client)
    await until(() => gotLink(client) || errorOf(client) !== undefined)
    return client
  }

  test('MAX_DOWNLOADS_PER_IP_HOUR off: any number of downloads is served', async () => {
    Config.maxDownloadsPerIPHour = 0
    const before = refusedCount()
    for (let id = 9701; id <= 9708; id++) expect(gotLink(await run(id, 'off'))).toBe(true)
    expect(refusedCount()).toBe(before)
  })

  test('a client over its hourly cap is refused with an error frame and a clear message, and others are not', async () => {
    Config.maxDownloadsPerIPHour = 2
    const before = { refused: refusedCount(), result: downloads.get({ result: 'refused' }) }
    expect(gotLink(await run(9711, 'capped'))).toBe(true)
    expect(gotLink(await run(9712, 'capped'))).toBe(true)

    const refused = await run(9713, 'capped')
    expect(gotLink(refused)).toBe(false)
    expect(errorOf(refused)).toMatch(/^Too many new downloads from your network in the last hour\. Try again in \d+ minutes\.$/)
    await until(() => refused.code !== undefined)
    expect(refused.code).toBe(1008)
    expect(started).not.toContain(hashOf(9713))
    expect(refusedCount()).toBe(before.refused + 1)
    expect(downloads.get({ result: 'refused' })).toBe(before.result + 1)

    expect(gotLink(await run(9714, 'other'))).toBe(true)
    // With room again the same gallery starts
    Config.maxDownloadsPerIPHour = 3
    expect(gotLink(await run(9713, 'capped'))).toBe(true)
  })

  test('a refused start leaves the other clients of the gallery their session, and the next one starts it', async () => {
    Config.maxDownloadsPerIPHour = 1
    const before = refusedCount()
    expect(gotLink(await run(9751, 'busy'))).toBe(true)

    // The capped client starts first; a neighbour opens the same gallery while the run looks for the archive
    let open!: () => void
    statusGate = new Promise<void>((resolve) => (open = resolve))
    const refused = await connect(9752, 'busy')
    opened.push(refused)
    await until(() => server.subscriberCount(hashOf(9752)) >= 1)
    refused.ws.send(START)
    await until(() => handler.stats().downloads === 1)
    const other = await connect(9752, 'neighbour')
    opened.push(other)
    await until(() => server.subscriberCount(hashOf(9752)) >= 2)
    other.ws.send(START)
    await Bun.sleep(20)
    open()
    statusGate = Promise.resolve()

    await until(() => refused.code !== undefined && gotLink(other))
    expect(refused.code).toBe(1008)
    expect(errorOf(refused)).toMatch(/^Too many new downloads from your network/)
    expect(errorOf(other)).toBeUndefined()
    expect(other.code).toBeUndefined()
    expect(refusedCount()).toBe(before + 1)
    expect(started.filter((hash) => hash === hashOf(9752))).toHaveLength(1)
  })

  test('archive hits are neither counted nor refused', async () => {
    Config.maxDownloadsPerIPHour = 1
    const before = refusedCount()
    archiveState = 'exists'
    for (let id = 9721; id <= 9726; id++) expect(gotLink(await run(id, 'hits'))).toBe(true)
    expect(refusedCount()).toBe(before)
    expect(started).toEqual([])

    archiveState = 'missing'
    expect(gotLink(await run(9727, 'hits'))).toBe(true)
    expect(gotLink(await run(9728, 'hits'))).toBe(false)
    expect(refusedCount()).toBe(before + 1)
  })

  test('a private or unknown client is not limited', async () => {
    Config.maxDownloadsPerIPHour = 1
    const before = refusedCount()
    for (let id = 9731; id <= 9735; id++) expect(gotLink(await run(id, 'client:behind-proxy', true))).toBe(true)
    for (let id = 9736; id <= 9739; id++) expect(gotLink(await run(id, 'unknown'))).toBe(true)
    expect(refusedCount()).toBe(before)
  })

  test('the heavy-client gauge counts clients without naming them', async () => {
    Config.maxDownloadsPerIPHour = 0
    for (let id = 9741; id <= 9745; id++) await run(id, 'gauge-client')
    const over = Object.fromEntries(handler.heavyClients().map(([labels, count]) => [labels['over'], count]))
    expect(over['5']).toBeGreaterThanOrEqual(1)
    expect(over['500']).toBe(0)
    expect(registry.render()).not.toContain('gauge-client')
  })

  /** One running download holds the only slot; the crawler walks ids, a real user arrives last */
  async function scenario(threshold: number): Promise<number[]> {
    Config.crawlerSequentialThreshold = threshold
    Config.maxActiveDownloads = 1
    let open!: () => void
    gate = new Promise<void>((resolve) => (open = resolve))
    const holder = await start(9801, 'holder')
    await until(() => started.length === 1)
    const crawl = [9811, 9812, 9813]
    const clients: Client[] = [holder]
    for (const id of crawl) clients.push(await start(id, 'crawler'))
    clients.push(await start(9821, 'user'))
    opened.push(...clients)

    open()
    gate = Promise.resolve()
    await until(() => clients.every(gotLink))
    return started.map((hash) => [9801, ...crawl, 9821].find((id) => hashOf(id) === hash)!)
  }

  test('CRAWLER_SEQUENTIAL_THRESHOLD off: starts go in the order they arrived', async () => {
    const detections = crawlerDetections.get()
    const queued = crawlerStartsQueued.get()
    expect(await scenario(0)).toEqual([9801, 9811, 9812, 9813, 9821])
    expect(crawlerDetections.get()).toBe(detections)
    expect(crawlerStartsQueued.get()).toBe(queued)
  })

  test('CRAWLER_SEQUENTIAL_THRESHOLD on: a detected crawler waits behind a real user who came later, and is not refused', async () => {
    const detections = crawlerDetections.get()
    const queued = crawlerStartsQueued.get()
    // 9811 came before the crawler was recognised; 9812 and 9813 are its walk
    expect(await scenario(2)).toEqual([9801, 9811, 9821, 9812, 9813])
    expect(crawlerDetections.get()).toBe(detections + 1)
    expect(crawlerStartsQueued.get()).toBe(queued + 2)
  })

  test('a detected crawler with a free slot starts at once', async () => {
    Config.crawlerSequentialThreshold = 2
    Config.maxActiveDownloads = 4
    const clients: Client[] = []
    for (const id of [9831, 9832, 9833]) clients.push(await run(id, 'walker'))
    expect(clients.every(gotLink)).toBe(true)
    expect(clients.flatMap(queuedOf)).toEqual([])
  })

  test('a queued crawler sees its place behind the others', async () => {
    Config.crawlerSequentialThreshold = 2
    Config.maxActiveDownloads = 1
    let open!: () => void
    gate = new Promise<void>((resolve) => (open = resolve))
    const holder = await start(9841, 'holder2')
    await until(() => started.length === 1)
    const first = await start(9842, 'walker2')
    const second = await start(9843, 'walker2')
    const user = await start(9844, 'user2')
    opened.push(holder, first, second, user)
    await until(() => queuedOf(second).includes(3))
    expect(queuedOf(first).at(-1)).toBe(1)
    expect(queuedOf(user).at(-1)).toBe(2)
    expect(queuedOf(second).at(-1)).toBe(3)
    open()
    gate = Promise.resolve()
    await until(() => [holder, first, second, user].every(gotLink))
  })
})

describe('ClientActivity: capacity', () => {
  const MAX_CLIENTS = 20_000

  test('a full table evicts the least recently used client, so a client in use keeps its count', () => {
    const activity = new ClientActivity(() => 1_000_000)
    for (let i = 0; i < 5; i++) activity.tryStart('heavy', 0)
    let touches = 0
    for (let i = 0; i < MAX_CLIENTS + 5000; i++) {
      activity.tryStart(`c${i}`, 0)
      if (i % 1000 === 0) {
        activity.tryStart('heavy', 0)
        touches++
      }
    }
    expect(activity.size).toBe(MAX_CLIENTS)
    expect(activity.count('heavy')).toBe(5 + touches)
    // The oldest idle clients went first
    expect(activity.count('c0')).toBe(0)
    expect(activity.count(`c${MAX_CLIENTS + 4999}`)).toBe(1)
  })

  test('at capacity a new client does not run a full prune each time', () => {
    const activity = new ClientActivity(() => 1_000_000)
    for (let i = 0; i < MAX_CLIENTS; i++) activity.tryStart(`c${i}`, 0)
    let prunes = 0
    const prune = activity.prune.bind(activity)
    activity.prune = () => {
      prunes++
      prune()
    }
    for (let i = 0; i < 3000; i++) activity.tryStart(`n${i}`, 0)
    expect(prunes).toBeGreaterThan(0)
    expect(prunes).toBeLessThanOrEqual(3)
    expect(activity.size).toBe(MAX_CLIENTS)
  })
})
