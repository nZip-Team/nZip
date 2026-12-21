import './env'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { upgradeWebSocket, websocket } from '@hono/bun'
import { Hono } from 'hono'

import Config from '../Config'
import type { DownloadConfig, ISessionStore, SharedSessionData } from '../Server/Modules/Core'
import type ArchiveStore from '../Server/Storage'
import type Lease from '../Server/Storage/Lease'
import type nh from '../Server/Tools/nh'
import { OP_DOWNLOAD_ERROR, OP_DOWNLOAD_LINK, OP_DOWNLOAD_PROGRESS, OP_DOWNLOAD_WARNING, OP_PACK_PROGRESS } from '../Server/Protocol'
import WebSocketHandler from '../Server/WebSocket'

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

let steps: number[] = []
// Downloads wait here before they report anything
let gate: Promise<void> = Promise.resolve()
const started: string[] = []
let lastImages: string[] = []
const manager = {
  run: async (config: DownloadConfig) => {
    started.push(config.hash)
    lastImages = config.images
    await gate
    for (const step of steps) config.onProgress(step, 100)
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

type LookupOptions = { touch?: boolean; trustIndex?: boolean; timeoutMs?: number }
const lookups: (LookupOptions | undefined)[] = []
const touched: string[] = []
let archiveState: 'exists' | 'missing' = 'missing'
const archives = {
  remote: false,
  status: async (_hash: string, _file: string, options?: LookupOptions) => (lookups.push(options), archiveState),
  touch: (hash: string) => void touched.push(hash),
  has: async () => false,
  isUploading: () => false,
  upload: async () => {},
  flush: async () => {}
}

const pagesOf = (count: number, path = (i: number) => `g/${i}.jpg`) => Array.from({ length: count }, (_, i) => ({ path: path(i) }))
let galleryOf: (id: string) => object = (id) => ({ id, title: 'T', pages: pagesOf(100) })
const fakeNh = { get: async (id: string) => galleryOf(id) }

const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-ws-'))
const handler = new WebSocketHandler(fakeNh as unknown as nh, downloadDir, store, manager, archives as unknown as ArchiveStore, { acquire: () => false } as unknown as Lease)
const hono = new Hono()
hono.get(
  '/ws/g/:id',
  upgradeWebSocket((c) => handler.handle(c.req.param('id')!, c.req.query('ip') ?? 'test'))
)
const server = Bun.serve({ port: 0, fetch: hono.fetch, websocket })

afterAll(async () => {
  await handler.close()
  await server.stop(true)
  fs.rmSync(downloadDir, { recursive: true, force: true })
})

type Client = { ws: WebSocket; frames: Buffer[]; texts: string[]; code?: number }

async function connect(id: number, ip = 'test'): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/g/${id}?ip=${ip}`)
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
const joined = (hash: string, n: number) => until(() => server.subscriberCount(hash) >= n)
const gotLink = (client: Client) => client.frames.some((frame) => frame[0] === OP_DOWNLOAD_LINK)
const progressOf = (client: Client) => client.frames.filter((frame) => frame[0] === OP_DOWNLOAD_PROGRESS).map((frame) => frame.readUint16BE(1))

const START = JSON.stringify({ type: 'start' })

describe('broadcast', () => {
  test('reaches every client of the session and no other session', async () => {
    steps = [10, 20, 100]
    const a = await Promise.all([connect(9001), connect(9001), connect(9001)])
    const other = await connect(9002)
    await joined(hashOf(9001), 3)
    await joined(hashOf(9002), 1)

    a[1]!.ws.send(START)
    await until(() => a.every(gotLink))

    for (const client of a) {
      expect(progressOf(client).at(-1)).toBe(100)
      expect(client.frames.at(-1)![0]).toBe(OP_DOWNLOAD_LINK)
    }
    await Bun.sleep(50)
    expect(other.frames).toEqual([])

    for (const client of [...a, other]) client.ws.close()
  })

  test('a closed client does not stop the others', async () => {
    steps = [50, 100]
    const clients = await Promise.all([connect(9003), connect(9003), connect(9003)])
    await joined(hashOf(9003), 3)

    clients[0]!.ws.close()
    await until(() => server.subscriberCount(hashOf(9003)) === 2)

    clients[2]!.ws.send(START)
    await until(() => clients.slice(1).every(gotLink))
    expect(progressOf(clients[1]!).at(-1)).toBe(100)

    for (const client of clients) client.ws.close()
  })

  test('a late joiner gets the snapshot', async () => {
    steps = [30, 100]
    archiveState = 'exists'
    const first = await connect(9004)
    await joined(hashOf(9004), 1)
    first.ws.send(START)
    await until(() => gotLink(first))

    const late = await connect(9004)
    await until(() => gotLink(late))
    expect(progressOf(late).at(-1)).toBe(100)

    first.ws.close()
    late.ws.close()
    archiveState = 'missing'
  })

  test('closed sockets leave the topic', async () => {
    const clients = await Promise.all(Array.from({ length: 20 }, () => connect(9005)))
    await joined(hashOf(9005), 20)
    for (const client of clients) client.ws.close()
    await until(() => server.subscriberCount(hashOf(9005)) === 0)
    await until(() => handler.stats().clients === 0)
  })
})

describe('progress', () => {
  test('a burst is thinned out and the last frame arrives before the pack frame', async () => {
    steps = Array.from({ length: 100 }, (_, i) => i + 1)
    const client = await connect(9010)
    await joined(hashOf(9010), 1)
    client.ws.send(START)
    await until(() => gotLink(client))

    const progress = progressOf(client)
    expect(progress.length).toBeLessThan(20)
    expect(progress[0]).toBe(1)
    expect(progress.at(-1)).toBe(100)
    expect([...progress].sort((a, b) => a - b)).toEqual(progress)

    const ops = client.frames.map((frame) => frame[0])
    expect(ops.indexOf(OP_PACK_PROGRESS)).toBeGreaterThan(ops.lastIndexOf(OP_DOWNLOAD_PROGRESS))
    expect(ops.indexOf(OP_DOWNLOAD_LINK)).toBeGreaterThan(ops.indexOf(OP_PACK_PROGRESS))
    client.ws.close()
  })
})

describe('archive lookups', () => {
  test('a hit is taken from the index and touched, and a finished session checks the index too', async () => {
    steps = []
    archiveState = 'exists'
    lookups.length = 0
    touched.length = 0

    const client = await connect(9020)
    await joined(hashOf(9020), 1)
    client.ws.send(START)
    await until(() => gotLink(client))

    expect(lookups.at(-1)).toEqual({ touch: true, trustIndex: true, timeoutMs: 1500 })
    expect(touched).toHaveLength(1)
    client.ws.close()
    await until(() => server.subscriberCount(hashOf(9020)) === 0)

    lookups.length = 0
    const again = await connect(9020)
    await until(() => gotLink(again))
    expect(lookups.at(-1)).toEqual({ trustIndex: true })
    again.ws.close()
    archiveState = 'missing'
  })
})

describe('late joiners', () => {
  test('the missing-pages warning is read once for all of them', async () => {
    steps = []
    archiveState = 'exists'
    const hash = hashOf(9030)
    fs.mkdirSync(path.join(downloadDir, hash))
    fs.writeFileSync(path.join(downloadDir, hash, '.missing-pages.json'), '{"missing":[3],"count":1,"total":10}')

    const first = await connect(9030)
    await joined(hash, 1)
    first.ws.send(START)
    await until(() => gotLink(first))

    const second = await connect(9030)
    await until(() => gotLink(second))
    fs.rmSync(path.join(downloadDir, hash, '.missing-pages.json'))
    const third = await connect(9030)
    await until(() => gotLink(third))

    for (const client of [second, third]) expect(client.frames.map((frame) => frame[0])).toEqual([OP_DOWNLOAD_PROGRESS, OP_PACK_PROGRESS, OP_DOWNLOAD_WARNING, OP_DOWNLOAD_LINK])
    for (const client of [first, second, third]) client.ws.close()
    archiveState = 'missing'
  })
})

describe('download limits', () => {
  const saved = { active: Config.maxActiveDownloads, perIP: Config.maxDownloadsPerIP, pages: Config.maxGalleryPages }
  let open: () => void
  const close = (...clients: Client[]) => clients.forEach((client) => client.ws.close())

  const hold = () => {
    gate = new Promise<void>((resolve) => (open = resolve))
  }
  const release = () => {
    open()
    gate = Promise.resolve()
  }
  const errorText = (client: Client) =>
    client.frames
      .find((frame) => frame[0] === OP_DOWNLOAD_ERROR)
      ?.subarray(1)
      .toString()

  beforeEach(() => {
    started.length = 0
  })

  afterEach(async () => {
    release?.()
    await until(() => handler.stats().downloads === 0)
    await Bun.sleep(50)
    Config.maxActiveDownloads = saved.active
    Config.maxDownloadsPerIP = saved.perIP
    Config.maxGalleryPages = saved.pages
    galleryOf = (id) => ({ id, title: 'T', pages: pagesOf(100) })
    started.length = 0
  })

  async function startAll(clients: Client[], ids: number[]): Promise<void> {
    for (const id of ids) await joined(hashOf(id), 1)
    for (const client of clients) client.ws.send(START)
  }

  test('starts over the global limit wait and begin when a download ends', async () => {
    steps = []
    Config.maxActiveDownloads = 2
    Config.maxDownloadsPerIP = 0
    hold()
    const ids = [9101, 9102, 9103]
    const clients = await Promise.all(ids.map((id) => connect(id)))
    await startAll(clients, ids)

    await until(() => started.length === 2)
    await Bun.sleep(100)
    expect(started).toEqual([hashOf(9101), hashOf(9102)])
    expect(handler.stats().downloads).toBe(2)
    expect(clients[2]!.frames).toEqual([])

    release()
    await until(() => clients.every(gotLink))
    expect(started).toEqual([hashOf(9101), hashOf(9102), hashOf(9103)])
    close(...clients)
  })

  const queuedOf = (client: Client) =>
    client.texts
      .map((text) => JSON.parse(text))
      .filter((message) => message.type === 'queued')
      .map((message) => message.position as number)

  test('a start that waits for a slot tells its client the place in line, and a late joiner too', async () => {
    steps = []
    Config.maxActiveDownloads = 1
    Config.maxDownloadsPerIP = 0
    hold()
    const ids = [9141, 9142, 9143]
    const clients = await Promise.all(ids.map((id) => connect(id)))
    await startAll(clients, ids)
    await until(() => queuedOf(clients[2]!).includes(2))

    expect(queuedOf(clients[0]!)).toEqual([])
    expect(queuedOf(clients[1]!)).toEqual([1])
    expect(queuedOf(clients[2]!)).toEqual([2])
    // Old clients read binary frames only: none came
    expect(clients[1]!.frames).toEqual([])

    const late = await connect(9143)
    await until(() => queuedOf(late).length > 0)
    expect(queuedOf(late)).toEqual([2])

    release()
    await until(() => clients.every(gotLink))
    // Leaving the line is told with 0, and those behind move up
    expect(queuedOf(clients[1]!)).toEqual([1, 0])
    expect(queuedOf(clients[2]!)).toEqual([2, 1, 0])
    close(...clients, late)
  })

  test('the per-client limit holds one client back and leaves the others alone', async () => {
    steps = []
    Config.maxActiveDownloads = 0
    Config.maxDownloadsPerIP = 1
    hold()
    const first = await connect(9111, 'a')
    const second = await connect(9112, 'a')
    const other = await connect(9113, 'b')
    await startAll([first, second, other], [9111, 9112, 9113])

    await until(() => started.length === 2)
    await Bun.sleep(100)
    expect(started).toEqual([hashOf(9111), hashOf(9113)])
    expect(second.frames).toEqual([])
    await until(() => second.texts.length > 0)
    expect(JSON.parse(second.texts[0]!)).toEqual({ type: 'queued', position: 1 })

    release()
    await until(() => [first, second, other].every(gotLink))
    close(first, second, other)
  })

  test('a queued client that left is not started', async () => {
    steps = []
    Config.maxActiveDownloads = 1
    Config.maxDownloadsPerIP = 0
    hold()
    const running = await connect(9121)
    const gone = await connect(9122)
    await startAll([running, gone], [9121, 9122])
    await until(() => started.length === 1)

    gone.ws.close()
    await until(() => server.subscriberCount(hashOf(9122)) === 0)
    release()
    await until(() => gotLink(running))
    await Bun.sleep(100)
    expect(started).toEqual([hashOf(9121)])
    close(running)
  })

  test('a full instance follows a download that another instance runs instead of queueing it', async () => {
    steps = []
    Config.maxActiveDownloads = 1
    Config.maxDownloadsPerIP = 0
    hold()
    const running = await connect(9131)
    await startAll([running], [9131])
    await until(() => started.length === 1)

    const hash = hashOf(9132)
    await store.getOrCreate('9132', hash)
    Object.assign(rows.get(hash)!, { isDownloading: true, downloadingBy: 'other-instance' })
    const acquire = store.tryAcquireLock
    store.tryAcquireLock = async (lockHash: string) => lockHash !== hash
    try {
      const follower = await connect(9132)
      await startAll([follower], [9132])
      await Bun.sleep(100)
      const link = Buffer.concat([Buffer.from([OP_DOWNLOAD_LINK]), Buffer.from('/download/x/y.zip')])
      Object.assign(rows.get(hash)!, { isDownloading: false, downloadingBy: null, downloadCompleted: true, filename: 'y.zip', downloadLink: '/download/x/y.zip', lastLinkStatus: link.toString('base64') })

      await until(() => gotLink(follower), 3000)
      expect(started).toEqual([hashOf(9131)])
      close(follower)
    } finally {
      store.tryAcquireLock = acquire
    }
    close(running)
  })

  test('a gallery over the page limit is refused with an error the client shows', async () => {
    Config.maxGalleryPages = 50
    const client = await connect(9131)
    await startAll([client], [9131])

    await until(() => client.code !== undefined)
    expect(errorText(client)).toContain('too many pages')
    expect(client.code).toBe(1008)
    expect(started).toEqual([])
  })

  test('a gallery with another ID than the requested one is refused', async () => {
    galleryOf = () => ({ id: 1, title: 'T', pages: pagesOf(3) })
    const client = await connect(9141)
    await startAll([client], [9141])

    await until(() => client.code !== undefined)
    expect(errorText(client)).toContain('does not match')
    expect(started).toEqual([])
  })

  test('page paths outside the image host are refused, the others are joined to it', async () => {
    galleryOf = (id) => ({ id, title: 'T', pages: pagesOf(3, (i) => (i === 2 ? '//evil.test/x.jpg' : `g/${i}.jpg`)) })
    const bad = await connect(9151)
    await startAll([bad], [9151])
    await until(() => bad.code !== undefined)
    expect(errorText(bad)).toContain('outside the image host')
    expect(started).toEqual([])

    galleryOf = (id) => ({ id, title: 'T', pages: pagesOf(3, (i) => `g/${i}.jpg`) })
    steps = []
    const good = await connect(9152)
    await startAll([good], [9152])
    await until(() => gotLink(good))
    expect(lastImages).toEqual([0, 1, 2].map((i) => `${Config.imageHost}/g/${i}.jpg`))
    close(good)
  })
})
