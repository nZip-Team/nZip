import './env'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A stand-in S3 with objects in memory that records requests
const objects = new Map<string, { size: number; mtime: number }>()
const requests: string[] = []
let failHead = false
let failDelete = false
let inFlightDeletes = 0
let peakDeletes = 0

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const key = decodeURIComponent(url.pathname.replace(/^\/archives\//, ''))
    await req.arrayBuffer()
    requests.push(`${req.method} ${key}`)

    if (req.method === 'HEAD') {
      if (failHead) return new Response(null, { status: 500 })
      const object = objects.get(key)
      if (!object) return new Response(null, { status: 404 })
      return new Response(null, { headers: { 'content-length': String(object.size), etag: '"e1"', 'last-modified': new Date(object.mtime).toUTCString() } })
    }
    if (req.method === 'DELETE') {
      inFlightDeletes++
      peakDeletes = Math.max(peakDeletes, inFlightDeletes)
      await Bun.sleep(10)
      inFlightDeletes--
      if (failDelete) return new Response(null, { status: 500 })
      objects.delete(key)
      return new Response(null, { status: 204 })
    }
    if (req.method === 'PUT') {
      objects.set(key, { size: Number(req.headers.get('content-length') ?? 0), mtime: Date.now() })
      return new Response('', { headers: { ETag: '"e1"' } })
    }
    return new Response(null, { status: 405 })
  }
})

// Config is read once per process, whichever test file imports it first: set the S3 part of it directly and put it back
const { default: Config } = await import('../Config')
const savedS3 = { ...Config.s3 }
const savedRetention = Config.archiveRetentionDays
const savedMaxGB = Config.archiveMaxGB
Object.assign(Config.s3, {
  endpoint: `http://localhost:${server.port}`,
  bucket: 'archives',
  region: 'garage',
  accessKeyId: 'a',
  secretAccessKey: 's',
  prefix: '',
  uploadConcurrency: 2,
  partSizeMB: 64,
  uploadsPaused: false
})

const { default: ArchiveStore, uploadQueueSize } = await import('../Server/Storage')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-index-'))
let n = 0
const hash = (id: number) => id.toString(16).padStart(32, '0')
const heads = () => requests.filter((request) => request.startsWith('HEAD')).length

function freshStore() {
  const id = n++
  const downloads = path.join(dir, `downloads${id}`)
  const cache = path.join(dir, `cache${id}`)
  const store = new ArchiveStore(downloads, cache)
  const db = new Database(path.join(cache, 'archives.db'))
  const rows = () => db.query('SELECT key, size, lastAccessAt FROM archives ORDER BY key').all() as { key: string; size: number; lastAccessAt: number }[]
  return { store, db, rows, downloads }
}

beforeEach(() => {
  objects.clear()
  requests.length = 0
  failHead = false
  failDelete = false
  peakDeletes = 0
  Config.archiveRetentionDays = 7
  Config.archiveMaxGB = 0
})

afterAll(() => {
  Object.assign(Config.s3, savedS3)
  Config.archiveRetentionDays = savedRetention
  Config.archiveMaxGB = savedMaxGB
  server.stop(true)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('archive lookups', () => {
  test('a miss, an unindexed hit and an open miss cost one HEAD each', async () => {
    const { store } = freshStore()
    const file = '[1] odd name é+%.zip'
    objects.set(`${hash(1)}/${file}`, { size: 10, mtime: Date.now() })

    expect(await store.status(hash(2), file)).toBe('missing')
    expect(heads()).toBe(1)

    expect(await store.status(hash(1), file, { touch: true })).toBe('exists')
    expect(heads()).toBe(2)

    expect(await store.open(hash(3), file)).toBeNull()
    expect(heads()).toBe(3)
  })

  test('HEADs of one archive are shared for a few seconds, and an upload ends the sharing', async () => {
    const { store, rows, downloads } = freshStore()
    objects.set(`${hash(1)}/g.zip`, { size: 10, mtime: Date.now() })

    const handles = await Promise.all([store.open(hash(1), 'g.zip'), store.open(hash(1), 'g.zip'), store.open(hash(1), 'g.zip', { touch: false })])
    expect(handles.every((handle) => handle?.size === 10)).toBe(true)
    expect(handles[0]?.etag).toBe('"e1"')
    expect(await store.status(hash(1), 'g.zip')).toBe('exists')
    expect(heads()).toBe(1)
    // The first open inserted the row
    expect(rows().map((row) => row.key)).toEqual([`${hash(1)}/g.zip`])

    fs.mkdirSync(path.join(downloads, hash(1)), { recursive: true })
    fs.writeFileSync(path.join(downloads, hash(1), 'g.zip'), new Uint8Array(2048))
    await store.upload(hash(1), 'g.zip')
    expect(objects.get(`${hash(1)}/g.zip`)?.size).toBe(2048)

    fs.rmSync(path.join(downloads, hash(1), 'g.zip'))
    expect((await store.open(hash(1), 'g.zip'))?.size).toBe(2048)
    expect(heads()).toBe(2)
  })

  test('a failed HEAD is unknown and never deletes an index row', async () => {
    const { store, db, rows } = freshStore()
    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 1, 1, 1)').run(`${hash(9)}/g.zip`)
    failHead = true
    expect(await store.status(hash(9), 'g.zip')).toBe('unknown')
    await expect(store.open(hash(9), 'g.zip')).rejects.toThrow()
    expect(rows()).toHaveLength(1)
  })

  test('a confirmed miss drops the index row', async () => {
    const { store, db, rows } = freshStore()
    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 1, 1, 1)').run(`${hash(9)}/g.zip`)
    expect(await store.open(hash(9), 'g.zip')).toBeNull()
    expect(rows()).toHaveLength(0)
  })
})

describe('store setup', () => {
  test('an endpoint without a host is reported by name', () => {
    const saved = Config.s3.endpoint
    try {
      for (const endpoint of ['http://', '/just/a/path', 'garage:3900']) {
        Config.s3.endpoint = endpoint
        expect(() => freshStore()).toThrow(/S3_ENDPOINT .* is not a valid endpoint/)
      }
    } finally {
      Config.s3.endpoint = saved
    }
  })

  test('upload buffers stay within the budget, with room for two parts at least', () => {
    expect(uploadQueueSize(64 * 1048576, 3)).toBe(2)
    expect(uploadQueueSize(64 * 1048576, 1)).toBe(5)
    expect(uploadQueueSize(8 * 1048576, 3)).toBe(5)
    expect(uploadQueueSize(5120 * 1048576, 3)).toBe(2)
  })
})

describe('archive eviction', () => {
  function seed(db: Database, count: number, lastAccessAt: (i: number) => number, size = 1000) {
    const insert = db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, ?, 1, ?)')
    for (let i = 0; i < count; i++) {
      const key = `${hash(i)}/[${i}] g.zip`
      insert.run(key, size, lastAccessAt(i))
      objects.set(key, { size, mtime: 1 })
    }
  }

  test('expired archives are deleted in parallel, recent ones stay', async () => {
    const { store, db, rows } = freshStore()
    const now = Date.now()
    // 100 expired, 10 downloaded a minute ago (inside the guard window)
    seed(db, 110, (i) => (i < 100 ? now - 30 * 86400000 : now - 60000))
    await store.evict()

    expect(rows()).toHaveLength(10)
    expect(objects.size).toBe(10)
    expect(peakDeletes).toBeGreaterThan(1)
    expect(peakDeletes).toBeLessThanOrEqual(16)
  })

  test('the size cap removes the least recently downloaded first', async () => {
    const { store, db, rows } = freshStore()
    const now = Date.now()
    Config.archiveRetentionDays = 0
    Config.archiveMaxGB = 5000 / 1024 ** 3
    seed(db, 10, (i) => now - (10 - i) * 3600000 - 20 * 60000) // i = 0 is the oldest
    await store.evict()

    const kept = rows().map((row) => row.key)
    expect(kept).toHaveLength(5)
    expect(kept).toContain(`${hash(9)}/[9] g.zip`)
    expect(kept).not.toContain(`${hash(0)}/[0] g.zip`)
    expect(objects.size).toBe(5)
  })

  test('rows stay in the index when their delete fails, and a dead bucket ends the run early', async () => {
    const { store, db, rows } = freshStore()
    seed(db, 200, () => 1)
    failDelete = true
    await store.evict()

    expect(rows()).toHaveLength(200)
    expect(requests.filter((request) => request.startsWith('DELETE')).length).toBeLessThan(40)
    // Bun's S3 client retries each failed delete with a backoff: the run takes 4-5 s, over the default timeout under load
  }, 20000)

  test('an archive whose upload is running is skipped', async () => {
    const { store, db, rows, downloads } = freshStore()
    seed(db, 3, () => 1)
    fs.mkdirSync(path.join(downloads, hash(0)), { recursive: true })
    fs.writeFileSync(path.join(downloads, hash(0), '[0] g.zip'), new Uint8Array(10))
    const upload = store.upload(hash(0), '[0] g.zip')
    await store.evict()
    await upload

    expect(rows().map((row) => row.key)).toEqual([`${hash(0)}/[0] g.zip`])
  })
})
