import './env'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A stand-in S3 with real bodies: HEAD, ranged GET, ListObjectsV2 and DELETE
const objects = new Map<string, Uint8Array<ArrayBuffer>>()
const requests: string[] = []
let failGet = false
let headDelay = 0
let pageSize = 1000
let onDelete: (() => void) | null = null

const listing = (items: string[], truncated: boolean, next = '') => `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>archives</Name><KeyCount>${items.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}${items.join('')}</ListBucketResult>`

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    await req.arrayBuffer()
    if (url.pathname === '/archives' || url.pathname === '/archives/') {
      const prefix = url.searchParams.get('prefix') ?? ''
      requests.push(`LIST ${prefix}`)
      const start = Number(url.searchParams.get('continuation-token') ?? 0)
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort()
      const page = keys.slice(start, start + pageSize)
      const items = page.map((key) => `<Contents><Key>${key}</Key><Size>${objects.get(key)!.length}</Size><LastModified>2020-01-02T03:04:05.000Z</LastModified><ETag>"e"</ETag></Contents>`)
      const more = start + pageSize < keys.length
      return new Response(listing(items, more, more ? String(start + pageSize) : ''), { headers: { 'content-type': 'application/xml' } })
    }

    const key = decodeURIComponent(url.pathname.replace(/^\/archives\//, ''))
    requests.push(`${req.method} ${key}`)
    if (req.method === 'DELETE') {
      onDelete?.()
      onDelete = null
      await Bun.sleep(20)
      objects.delete(key)
      return new Response(null, { status: 204 })
    }
    const body = objects.get(key)
    if (!body) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    const headers = { 'content-length': String(body.length), etag: '"e2"', 'last-modified': new Date(5000).toUTCString() }
    if (req.method === 'HEAD') {
      if (headDelay) await Bun.sleep(headDelay)
      return new Response(null, { headers })
    }
    if (failGet) return new Response('boom', { status: 500 })
    const range = /bytes=(\d+)-(\d+)?/.exec(req.headers.get('range') ?? '')
    if (range) {
      const from = Number(range[1])
      const to = range[2] ? Number(range[2]) : body.length - 1
      return new Response(body.slice(from, to + 1), { status: 206, headers: { 'content-range': `bytes ${from}-${to}/${body.length}` } })
    }
    return new Response(body, { headers })
  }
})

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

const { default: ArchiveStore } = await import('../Server/Storage')
const { archiveLookupTimeouts } = await import('../Server/Tools/Metrics')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-remote-'))
let n = 0
const hash = (id: number) => id.toString(16).padStart(32, '0')
const bytes = (text: string) => new TextEncoder().encode(text)

function freshStore() {
  const id = n++
  const downloads = path.join(dir, `downloads${id}`)
  const cache = path.join(dir, `cache${id}`)
  const store = new ArchiveStore(downloads, cache)
  const db = new Database(path.join(cache, 'archives.db'))
  const rows = () => db.query('SELECT key, size, createdAt, lastAccessAt FROM archives ORDER BY key').all() as { key: string; size: number; createdAt: number; lastAccessAt: number }[]
  return { store, db, rows, downloads }
}

beforeEach(() => {
  objects.clear()
  requests.length = 0
  failGet = false
  headDelay = 0
  pageSize = 1000
  onDelete = null
  Config.s3.prefix = ''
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

describe('restore', () => {
  test('a bucket copy comes back as the local file and leaves no temp file', async () => {
    const { store, downloads } = freshStore()
    objects.set(`${hash(1)}/g.zip`, bytes('archive bytes'))

    expect(await store.restore(hash(1), 'g.zip')).toBe(true)
    const target = path.join(downloads, hash(1), 'g.zip')
    expect(fs.readFileSync(target, 'utf8')).toBe('archive bytes')
    expect(fs.readdirSync(path.dirname(target))).toEqual(['g.zip'])
  })

  test('a local copy is kept and the bucket is not asked', async () => {
    const { store, downloads } = freshStore()
    fs.mkdirSync(path.join(downloads, hash(1)), { recursive: true })
    fs.writeFileSync(path.join(downloads, hash(1), 'g.zip'), 'local')
    objects.set(`${hash(1)}/g.zip`, bytes('remote'))

    expect(await store.restore(hash(1), 'g.zip')).toBe(true)
    expect(fs.readFileSync(path.join(downloads, hash(1), 'g.zip'), 'utf8')).toBe('local')
    expect(requests).toEqual([])
  })

  test('a missing or failing bucket copy is false and leaves no file behind', async () => {
    const { store, downloads } = freshStore()
    expect(await store.restore(hash(2), 'g.zip')).toBe(false)

    objects.set(`${hash(3)}/g.zip`, bytes('x'))
    failGet = true
    expect(await store.restore(hash(3), 'g.zip')).toBe(false)
    for (const h of [hash(2), hash(3)]) {
      const d = path.join(downloads, h)
      expect(fs.existsSync(d) ? fs.readdirSync(d) : []).toEqual([])
    }
  })

  test('a local-only store has no bucket to ask', async () => {
    const saved = Config.s3.bucket
    Config.s3.bucket = ''
    try {
      const store = new ArchiveStore(path.join(dir, 'local-only'), path.join(dir, 'local-only-cache'))
      expect(store.remote).toBe(false)
      expect(await store.restore(hash(1), 'g.zip')).toBe(false)
      expect(await store.status(hash(1), 'g.zip')).toBe('missing')
      expect(await store.open(hash(1), 'g.zip')).toBeNull()
      await store.upload(hash(1), 'g.zip')
      await store.evict()
      await store.reconcile()
      expect(store.isUploading(hash(1))).toBe(false)
      store.close()
      expect(requests).toEqual([])
    } finally {
      Config.s3.bucket = saved
    }
  })
})

describe('open', () => {
  test('a local archive streams whole or by range without asking the bucket', async () => {
    const { store, downloads } = freshStore()
    fs.mkdirSync(path.join(downloads, hash(1)), { recursive: true })
    fs.writeFileSync(path.join(downloads, hash(1), 'g.zip'), '0123456789')

    const handle = (await store.open(hash(1), 'g.zip'))!
    expect(handle.size).toBe(10)
    expect(handle.etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/)
    expect(await new Response(handle.stream()).text()).toBe('0123456789')
    expect(await new Response(handle.stream(2, 5)).text()).toBe('234')
    expect(requests).toEqual([])
  })

  test('a bucket archive streams whole or by range with the bucket etag, and indexes the hit', async () => {
    const { store, rows } = freshStore()
    objects.set(`${hash(1)}/g.zip`, bytes('0123456789'))

    const handle = (await store.open(hash(1), 'g.zip'))!
    expect(handle.size).toBe(10)
    expect(handle.etag).toBe('"e2"')
    expect(handle.lastModified.getTime()).toBe(5000)
    expect(await new Response(handle.stream()).text()).toBe('0123456789')
    expect(await new Response(handle.stream(3, 7)).text()).toBe('3456')
    expect(rows().map((row) => [row.key, row.size])).toEqual([[`${hash(1)}/g.zip`, 10]])
  })

  test('touch false leaves the index alone', async () => {
    const { store, rows } = freshStore()
    objects.set(`${hash(1)}/g.zip`, bytes('abc'))
    expect(await store.open(hash(1), 'g.zip', { touch: false })).not.toBeNull()
    expect(rows()).toEqual([])
  })
})

describe('status', () => {
  test('a local file exists without a request, and the index can answer for the bucket', async () => {
    const { store, db, downloads } = freshStore()
    fs.mkdirSync(path.join(downloads, hash(1)), { recursive: true })
    fs.writeFileSync(path.join(downloads, hash(1), 'g.zip'), 'x')
    expect(await store.status(hash(1), 'g.zip')).toBe('exists')
    expect(await store.has(hash(1), 'g.zip')).toBe(true)

    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 1, 1, 1)').run(`${hash(2)}/g.zip`)
    expect(await store.status(hash(2), 'g.zip', { trustIndex: true })).toBe('exists')
    expect(requests).toEqual([])
    expect(await store.has(hash(3), 'g.zip')).toBe(false)
  })

  test('a touched hit moves the index row forward once per throttle window', async () => {
    const { store, db, rows } = freshStore()
    objects.set(`${hash(1)}/g.zip`, bytes('abc'))
    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 3, 1, 1)').run(`${hash(1)}/g.zip`)

    expect(await store.status(hash(1), 'g.zip', { touch: true })).toBe('exists')
    expect(rows()[0]!.lastAccessAt).toBeGreaterThan(1)

    db.query('UPDATE archives SET lastAccessAt = 1').run()
    store.touch(hash(1), 'g.zip')
    expect(rows()[0]!.lastAccessAt).toBe(1)
  })
})

describe('status with a timeout', () => {
  test('a slow bucket answers unknown, counts a timeout and leaves the index alone; the late answer changes nothing', async () => {
    const { store, db, rows } = freshStore()
    objects.set(`${hash(1)}/g.zip`, bytes('abc'))
    headDelay = 300
    const before = archiveLookupTimeouts.get()

    const started = Date.now()
    expect(await store.status(hash(1), 'g.zip', { touch: true, trustIndex: true, timeoutMs: 50 })).toBe('unknown')
    expect(Date.now() - started).toBeLessThan(250)
    expect(archiveLookupTimeouts.get() - before).toBe(1)
    expect(rows()).toEqual([])

    await Bun.sleep(350)
    expect(rows()).toEqual([])
    expect(requests.filter((request) => request === `HEAD ${hash(1)}/g.zip`)).toHaveLength(1)

    // The next flow gets the real answer without a second request inside the shared window
    headDelay = 0
    expect(await store.status(hash(1), 'g.zip', { timeoutMs: 50 })).toBe('exists')
    expect(requests.filter((request) => request === `HEAD ${hash(1)}/g.zip`)).toHaveLength(1)
    expect(archiveLookupTimeouts.get() - before).toBe(1)
    db.close()
  })

  test('a timed out lookup of an indexed key keeps its row, and a fast answer is used', async () => {
    const { store, db, rows } = freshStore()
    objects.set(`${hash(2)}/g.zip`, bytes('abc'))
    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 3, 1, 1)').run(`${hash(2)}/g.zip`)
    headDelay = 300
    expect(await store.status(hash(2), 'g.zip', { timeoutMs: 50 })).toBe('unknown')
    expect(rows()).toHaveLength(1)

    headDelay = 0
    objects.set(`${hash(3)}/g.zip`, bytes('abc'))
    expect(await store.status(hash(3), 'g.zip', { timeoutMs: 1000 })).toBe('exists')
    expect(await store.status(hash(4), 'g.zip', { timeoutMs: 1000 })).toBe('missing')
  })
})

describe('reconcile', () => {
  const modified = Date.parse('2020-01-02T03:04:05.000Z')

  test('the index is rebuilt from the listing once, archives only, with bucket times', async () => {
    const { store, rows } = freshStore()
    objects.set(`${hash(1)}/a.zip`, bytes('12345'))
    objects.set(`${hash(1)}/a.epub`, bytes('123'))
    objects.set(`${hash(2)}/b.CBZ`, bytes('1'))
    objects.set(`${hash(2)}/notes.txt`, bytes('ignored'))
    objects.set(`${hash(2)}/.zip.lock`, bytes('ignored'))

    await store.reconcile()
    expect(rows().map((row) => [row.key, row.size, row.lastAccessAt])).toEqual([
      [`${hash(1)}/a.epub`, 3, modified],
      [`${hash(1)}/a.zip`, 5, modified],
      [`${hash(2)}/b.CBZ`, 1, modified]
    ])

    objects.set(`${hash(3)}/c.zip`, bytes('1'))
    requests.length = 0
    await store.reconcile()
    expect(requests).toEqual([])
    expect(rows()).toHaveLength(3)
  })

  test('every page of a long listing is read, and only the prefix is listed', async () => {
    const { store, rows } = freshStore()
    Config.s3.prefix = 'archives-v2'
    pageSize = 2
    for (let i = 0; i < 5; i++) objects.set(`archives-v2/${hash(i)}/g.zip`, bytes('1'))
    objects.set(`other/${hash(9)}/g.zip`, bytes('1'))

    await store.reconcile()
    expect(rows()).toHaveLength(5)
    expect(requests.filter((request) => request.startsWith('LIST'))).toEqual(['LIST archives-v2/', 'LIST archives-v2/', 'LIST archives-v2/'])
  })

  test('a known archive keeps its later access time', async () => {
    const { store, db, rows } = freshStore()
    const now = Date.now()
    db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 1, 1, ?)').run(`${hash(1)}/g.zip`, now)
    objects.set(`${hash(1)}/g.zip`, bytes('abc'))
    await store.reconcile()
    expect(rows()[0]).toMatchObject({ size: 3, lastAccessAt: now })
  })
})

describe('eviction guard', () => {
  test('an archive downloaded after the victims were picked stays', async () => {
    const { store, db, rows } = freshStore()
    const keys = Array.from({ length: 20 }, (_, i) => `${hash(i)}/g.zip`)
    for (const key of keys) {
      objects.set(key, bytes('abc'))
      db.query('INSERT INTO archives (key, size, createdAt, lastAccessAt) VALUES (?, 3, 1, 1)').run(key)
    }
    // Deletes start at once for 16 of them; the last ones are read after a download touched them
    onDelete = () => db.query('UPDATE archives SET lastAccessAt = ? WHERE key IN (?, ?)').run(Date.now(), keys[18]!, keys[19]!)
    await store.evict()

    expect(rows().map((row) => row.key)).toEqual([keys[18]!, keys[19]!])
    expect(objects.has(keys[19]!)).toBe(true)
    expect(objects.size).toBe(2)
  })
})
