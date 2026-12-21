import './env'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { Database } from 'bun:sqlite'

import SessionStore from '../Server/Core/Session'
import { archiveLockHeld, buildArchiveFile, createTemp, releaseThreadLocks, withFileLock } from '../Server/Core/ArchiveLock'
import { archiveImagesPresent, cbzEntryNamer, cleanTempFiles, collectExistingImageFiles, compareArchiveImageNames, extractArchiveImages, packArchiveFormat, pageFileName } from '../Server/Core/Pack'
import DownloadManager, { isPrivateAddress, parseRetryAfter, timing } from '../Server/Core/Downloader'
import { Slots } from '../Server/Core/Async'

// Smallest bytes that sniff as a JPEG, padded past the 512-byte sniff window
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7)])

/** One stored entry with its sizes in zip64 extra fields; the central directory reports `declared` */
function zip64(name: string, data: Uint8Array, declared = data.length): Buffer {
  const nameBytes = Buffer.from(name)
  const crc = zlib.crc32(data)
  const extra = (size: number) => {
    const b = Buffer.alloc(20)
    b.writeUInt16LE(1, 0)
    b.writeUInt16LE(16, 2)
    b.writeBigUInt64LE(BigInt(size), 4)
    b.writeBigUInt64LE(BigInt(data.length), 12)
    return b
  }
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(45, 4)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(0xffffffff, 18)
  local.writeUInt32LE(0xffffffff, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(20, 28)
  const localPart = Buffer.concat([local, nameBytes, extra(data.length), data])
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(45, 4)
  central.writeUInt16LE(45, 6)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(0xffffffff, 20)
  central.writeUInt32LE(0xffffffff, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt16LE(20, 30)
  const centralPart = Buffer.concat([central, nameBytes, extra(declared)])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(centralPart.length, 12)
  end.writeUInt32LE(localPart.length, 16)
  return Buffer.concat([localPart, centralPart, end])
}

let root: string
const dir = (name: string) => {
  const p = path.join(root, name)
  fs.mkdirSync(p, { recursive: true })
  return p
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-core-test-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('session store', () => {
  test('getOrCreate keeps existing state and replicas share one row', () => {
    const dbPath = path.join(dir('sessions'), 'sessions.db')
    const a = new SessionStore(dbPath, 'a')
    const b = new SessionStore(dbPath, 'b')

    const first = a.getOrCreate('1', 'h1')
    expect(first).toMatchObject({ id: '1', hash: 'h1', downloadCompleted: false, isDownloading: false, filename: null })
    a.update('h1', { downloadCompleted: true, filename: 'x.zip' })
    expect(b.getOrCreate('1', 'h1')).toMatchObject({ downloadCompleted: true, filename: 'x.zip', createdAt: first.createdAt })

    a.update('h1', { filename: null })
    expect(b.get('h1')?.filename).toBeNull()
    expect(() => a.update('h1', { filename: 5 })).toThrow('filename must be a string or null')
    a.close()
    b.close()
  })

  test('one owner holds the lock until it is released, stale, or its store closes', () => {
    const dbPath = path.join(dir('locks'), 'sessions.db')
    const a = new SessionStore(dbPath, 'a')
    const b = new SessionStore(dbPath, 'b')
    a.getOrCreate('2', 'h2')

    expect(a.tryAcquireLock('h2', 'a')).toBe(true)
    expect(b.tryAcquireLock('h2', 'b')).toBe(false)
    expect(a.refreshLock('h2', 'a')).toBe(true)
    expect(b.refreshLock('h2', 'b')).toBe(false)

    a.close()
    expect(b.get('h2')).toMatchObject({ isDownloading: false, downloadingBy: null })
    expect(b.tryAcquireLock('h2', 'b')).toBe(true)
    b.releaseLock('h2', 'b')

    b.update('h2', { downloadCompleted: true })
    expect(b.tryAcquireLock('h2', 'b')).toBe(false)
    b.close()
  })

  test('another replica keepalives do not keep a dead owner lock fresh', () => {
    const dbPath = path.join(dir('dead-owner'), 'sessions.db')
    const a = new SessionStore(dbPath, 'a')
    const b = new SessionStore(dbPath, 'b')
    a.getOrCreate('4', 'h4')
    expect(a.tryAcquireLock('h4', 'a')).toBe(true)

    // The owner dies without refreshing; b keeps the session active
    // @ts-expect-error reaching into the database to age the lock
    a.db.query('UPDATE sessions SET lockRefreshedAt=?').run(Date.now() - 3 * 60000)
    b.touch('h4')
    b.update('h4', { lastLinkStatus: 'waiting' })
    b.getOrCreate('4', 'h4')
    expect(b.tryAcquireLock('h4', 'b')).toBe(true)
    expect(b.get('h4')).toMatchObject({ downloadingBy: 'b' })
    a.close()
    b.close()
  })

  test('startup releases locks that were not refreshed, whatever the session activity', () => {
    const dbPath = path.join(dir('startup-cleanup'), 'sessions.db')
    const a = new SessionStore(dbPath, 'a')
    a.getOrCreate('5', 'h5')
    a.tryAcquireLock('h5', 'a')
    // @ts-expect-error reaching into the database to age the lock
    a.db.query('UPDATE sessions SET lockRefreshedAt=?').run(Date.now() - 3 * 60000)
    a.touch('h5')
    const b = new SessionStore(dbPath, 'b')
    expect(b.get('h5')).toMatchObject({ isDownloading: false, downloadingBy: null })
    a.close()
    b.close()
  })

  test('a database from before lockRefreshedAt is migrated and keeps its live locks', () => {
    const dbPath = path.join(dir('migrate'), 'sessions.db')
    const old = new Database(dbPath, { create: true })
    old.exec(`CREATE TABLE sessions (hash TEXT PRIMARY KEY, id TEXT NOT NULL, downloadCompleted INTEGER NOT NULL DEFAULT 0, isDownloading INTEGER NOT NULL DEFAULT 0, downloadingBy TEXT, filename TEXT, downloadLink TEXT, lastDownloadStatus TEXT, lastPackStatus TEXT, lastLinkStatus TEXT, isAborting INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastActivityAt INTEGER NOT NULL)`)
    old.query('INSERT INTO sessions (hash,id,isDownloading,downloadingBy,createdAt,lastActivityAt) VALUES (?,?,1,?,?,?)').run('h6', '6', 'x', Date.now(), Date.now())
    old.close()

    const store = new SessionStore(dbPath, 'a')
    expect(store.get('h6')).toMatchObject({ isDownloading: true, downloadingBy: 'x' })
    expect(store.tryAcquireLock('h6', 'a')).toBe(false)
    store.close()
    new SessionStore(dbPath, 'b').close()
  })

  test('a lock taken by a 1.16 instance during a roll stays its own while its session is active', () => {
    const dbPath = path.join(dir('roll'), 'sessions.db')
    const ts = new SessionStore(dbPath, 'ts')
    ts.getOrCreate('7', 'h7')
    expect(ts.tryAcquireLock('h7', 'ts')).toBe(true)
    const go = new Database(dbPath)
    go.query('UPDATE sessions SET lockRefreshedAt=?').run(Date.now() - 3 * 60000)
    ts.releaseLock('h7', 'ts')

    // What the Go core runs: it neither sets nor refreshes lockRefreshedAt, only lastActivityAt
    const goAcquire = (hash: string) => go.query('UPDATE sessions SET isDownloading=1, downloadingBy=?, lastActivityAt=?, isAborting=0 WHERE hash=? AND downloadCompleted=0 AND (isDownloading=0 OR lastActivityAt<?)').run('go', Date.now(), hash, Date.now() - 2 * 60000).changes
    expect(goAcquire('h7')).toBe(1)
    go.query('INSERT INTO sessions (hash,id,isDownloading,downloadingBy,isAborting,createdAt,lastActivityAt) VALUES (?,?,1,?,0,?,?)').run('h8', '8', 'go', Date.now(), Date.now())

    expect(ts.tryAcquireLock('h7', 'ts')).toBe(false)
    expect(ts.tryAcquireLock('h8', 'ts')).toBe(false)
    new SessionStore(dbPath, 'restarted').close()
    expect(ts.get('h7')).toMatchObject({ isDownloading: true, downloadingBy: 'go' })
    expect(ts.get('h8')).toMatchObject({ isDownloading: true, downloadingBy: 'go' })

    // Once the Go owner stops refreshing, the lock goes stale as the Go core judged it
    go.query('UPDATE sessions SET lastActivityAt=?').run(Date.now() - 3 * 60000)
    expect(ts.tryAcquireLock('h8', 'ts')).toBe(true)
    go.close()
    ts.close()
  })

  test('sessions idle for five minutes are removed', () => {
    const store = new SessionStore(path.join(dir('expiry'), 'sessions.db'), 'a')
    store.getOrCreate('3', 'h3')
    store.removeExpired()
    expect(store.exists('h3')).toBe(true)
    // @ts-expect-error reaching into the database to age the row
    store.db.query('UPDATE sessions SET lastActivityAt=0').run()
    store.removeExpired()
    expect(store.exists('h3')).toBe(false)
    store.close()
  })
})

describe('archive builds', () => {
  test('concurrent builds of one archive run once', async () => {
    const out = path.join(dir('contention'), 'a.zip')
    let builds = 0
    await Promise.all(
      Array.from({ length: 5 }, () =>
        buildArchiveFile(out, null, AbortSignal.timeout(10000), async (handle) => {
          builds++
          await Bun.sleep(50)
          await handle.writeFile('done')
        })
      )
    )
    expect(builds).toBe(1)
    expect(fs.readFileSync(out, 'utf8')).toBe('done')
    expect(fs.readdirSync(path.dirname(out))).toEqual(['a.zip'])
  })

  test('a failed build leaves nothing behind', async () => {
    const d = dir('failure')
    expect(
      buildArchiveFile(path.join(d, 'a.pdf'), null, AbortSignal.timeout(5000), async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    await Bun.sleep(20)
    expect(fs.readdirSync(d)).toEqual([])
  })

  test('the build lock follows the holding process', async () => {
    const lockPath = path.join(dir('flock'), '.zip.lock')
    expect(archiveLockHeld(lockPath)).toBe(false)
    fs.writeFileSync(lockPath, '1\n')
    expect(archiveLockHeld(lockPath)).toBe(false)

    const holder = Bun.spawn(['flock', '-o', '-x', lockPath, 'sleep', '30'])
    await Bun.sleep(200)
    expect(archiveLockHeld(lockPath)).toBe(true)
    holder.kill()
    await holder.exited
    expect(archiveLockHeld(lockPath)).toBe(false)
  })

  test.skipIf(process.platform !== 'linux')('a terminated worker releases the locks it held', async () => {
    const d = dir('thread-lock')
    const lockPath = path.join(d, '.zip.lock')
    const script = path.join(d, 'Holder.ts')
    fs.writeFileSync(
      script,
      `import { withFileLock } from ${JSON.stringify(path.join(import.meta.dir, '..', 'Server', 'Core', 'ArchiveLock'))}
await withFileLock(process.env.LOCK_PATH!, new AbortController().signal, async () => {
  postMessage('held')
  await new Promise(() => {})
})
`
    )

    const worker = new Worker(script, { env: { ...process.env, LOCK_PATH: lockPath } })
    await new Promise((resolve) => worker.addEventListener('message', resolve, { once: true }))
    const { threadId } = worker as Worker & { threadId: number }
    expect(archiveLockHeld(lockPath)).toBe(true)

    const closed = new Promise((resolve) => worker.addEventListener('close', resolve, { once: true }))
    worker.terminate()
    await closed
    // The descriptor outlives the thread
    expect(archiveLockHeld(lockPath)).toBe(true)

    releaseThreadLocks(threadId)
    expect(archiveLockHeld(lockPath)).toBe(false)
    expect(fs.existsSync(lockPath)).toBe(false)
    await withFileLock(lockPath, AbortSignal.timeout(2000), async () => {})
  })

  test('releaseThreadLocks leaves the locks of other threads alone', async () => {
    const lockPath = path.join(dir('thread-lock-own'), '.zip.lock')
    await withFileLock(lockPath, AbortSignal.timeout(2000), async () => {
      releaseThreadLocks(1234)
      expect(archiveLockHeld(lockPath)).toBe(true)
    })
    expect(archiveLockHeld(lockPath)).toBe(false)
  })

  test('waiting on a held lock ends with the signal', async () => {
    const d = dir('lockwait')
    const holder = Bun.spawn(['flock', '-o', '-x', path.join(d, '.zip.lock'), 'sleep', '30'])
    await Bun.sleep(200)
    const started = Date.now()
    expect(buildArchiveFile(path.join(d, 'a.zip'), null, AbortSignal.timeout(300), async () => {})).rejects.toThrow()
    await Bun.sleep(400)
    expect(Date.now() - started).toBeLessThan(2000)
    holder.kill()
    await holder.exited
  })

  test('slots queue in order and skip aborted waiters', async () => {
    const slots = new Slots(1)
    const release = await slots.acquire()
    const order: string[] = []
    const aborted = new AbortController()
    const a = slots.acquire(aborted.signal).catch(() => order.push('aborted'))
    const b = slots.acquire().then((r) => (order.push('b'), r()))
    aborted.abort()
    await a
    release()
    await b
    expect(order).toEqual(['aborted', 'b'])
  })
})

describe('packing', () => {
  const pages = (d: string, names: string[]) => names.forEach((name) => fs.writeFileSync(path.join(d, name), JPEG))

  test('zip, cbz and epub hold the pages in order', async () => {
    const d = dir('formats')
    pages(d, ['1.jpg', '2.jpg', '10.jpg'])
    const images = ['https://i/1.jpg', 'https://i/2.jpg', 'https://i/3.jpg', 'https://i/4.jpg', 'https://i/5.jpg', 'https://i/6.jpg', 'https://i/7.jpg', 'https://i/8.jpg', 'https://i/9.jpg', 'https://i/10.jpg']
    const config = { hash: 'h', images, downloadDir: d, filename: 'Title.zip' }
    expect(collectExistingImageFiles(config).skipped).toEqual([3, 4, 5, 6, 7, 8, 9])

    for (const format of ['zip', 'cbz', 'epub']) await packArchiveFormat(config, format, AbortSignal.timeout(10000))

    expect([...(await new Bun.Archive(Bun.file(path.join(d, 'Title.zip'))).files()).keys()]).toEqual(['1.jpg', '2.jpg', '10.jpg'])
    expect([...(await new Bun.Archive(Bun.file(path.join(d, 'Title.cbz'))).files()).keys()]).toEqual(['01.jpg', '02.jpg', '10.jpg'])

    const epub = fs.readFileSync(path.join(d, 'Title.epub'))
    // Readers sniff the type at a fixed offset: stored, no extra field, first
    expect(epub.subarray(30, 58).toString()).toBe('mimetypeapplication/epub+zip')
    expect(epub.readUInt16LE(8)).toBe(0)
    expect(epub.readUInt16LE(28)).toBe(0)
    const opf = await (await new Bun.Archive(epub).files()).get('OEBPS/content.opf')!.text()
    expect(opf).toContain('<dc:title>Title</dc:title>')
    expect(opf.match(/<itemref /g)).toHaveLength(3)
  })

  test('extract takes top-level images only and refuses oversized entries', async () => {
    const src = dir('extract-src')
    await Bun.Archive.write(path.join(src, 'a.zip'), { '1.jpg': JPEG, '2.png': JPEG, 'sub/3.jpg': JPEG, 'notes.txt': 'x' }, { format: 'zip', compress: 'store' })
    const d = dir('extract')
    fs.copyFileSync(path.join(src, 'a.zip'), path.join(d, 'a.zip'))
    await extractArchiveImages(path.join(d, 'a.zip'), d)
    expect(fs.readdirSync(d).sort()).toEqual(['1.jpg', '2.png', 'a.zip'])
    expect(fs.statSync(path.join(d, '1.jpg')).mode & 0o777).toBe(0o644)

    const big = dir('extract-big')
    await Bun.Archive.write(path.join(big, 'b.zip'), { '1.jpg': new Uint8Array(65 << 20) }, { format: 'zip' })
    expect(extractArchiveImages(path.join(big, 'b.zip'), big)).rejects.toThrow('over the')
    await Bun.sleep(50)
    expect(fs.readdirSync(big)).toEqual(['b.zip'])
  })

  test('extract sizes entries from the central directory and unpacks only the pages', async () => {
    const d = dir('extract-selective')
    await Bun.Archive.write(path.join(d, 'a.zip'), { '[1].jpg': JPEG, '2.jpg': JPEG, '3.gif': JPEG, 'pad.bin': new Uint8Array(1 << 20) }, { format: 'zip', compress: 'store' })
    fs.writeFileSync(path.join(d, '2.jpg'), JPEG)
    const files = spyOn(Bun.Archive.prototype, 'files')
    const extract = spyOn(Bun.Archive.prototype, 'extract')
    try {
      await extractArchiveImages(path.join(d, 'a.zip'), d)
      // files() inflates every entry into memory
      expect(files).not.toHaveBeenCalled()
      expect(extract.mock.calls[0]?.[1]?.glob).toEqual(['\\[1\\].jpg', '3.gif'])
    } finally {
      files.mockRestore()
      extract.mockRestore()
    }
    expect(fs.readdirSync(d).sort()).toEqual(['2.jpg', '3.gif', '[1].jpg', 'a.zip'])
  })

  test('a gallery whose pages are all in place needs no extraction', async () => {
    const d = dir('extract-present')
    const zip = path.join(d, 'a.zip')
    await Bun.Archive.write(zip, { '1.jpg': JPEG, '2.jpg': JPEG, 'notes.txt': 'x' }, { format: 'zip', compress: 'store' })
    expect(await archiveImagesPresent(zip, d)).toBe(false)
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    expect(await archiveImagesPresent(zip, d)).toBe(false)
    fs.writeFileSync(path.join(d, '2.jpg'), '')
    expect(await archiveImagesPresent(zip, d)).toBe(false)
    fs.writeFileSync(path.join(d, '2.jpg'), JPEG)
    expect(await archiveImagesPresent(zip, d)).toBe(true)

    const none = dir('extract-present-none')
    await Bun.Archive.write(path.join(none, 'n.zip'), { 'notes.txt': 'x' }, { format: 'zip', compress: 'store' })
    expect(await archiveImagesPresent(path.join(none, 'n.zip'), none)).toBe(false)
  })

  test('a build queued behind an extraction leaves as soon as the pages are in place', async () => {
    const d = dir('extract-queue')
    const lock = path.join(d, 'x.lock')
    const signal = AbortSignal.timeout(10000)
    let ran = 0
    let present = false
    const holder = withFileLock(lock, signal, async () => {
      present = true
      await Bun.sleep(300)
    })
    await Bun.sleep(10)
    const queued = performance.now()
    await withFileLock(
      lock,
      signal,
      async () => {
        ran++
      },
      async () => present
    )
    expect(ran).toBe(0)
    expect(performance.now() - queued).toBeLessThan(150)
    await holder
  })

  test('extract reads zip64 sizes', async () => {
    const d = dir('extract-zip64')
    fs.writeFileSync(path.join(d, 'a.zip'), zip64('1.jpg', JPEG))
    await extractArchiveImages(path.join(d, 'a.zip'), d)
    expect(fs.readFileSync(path.join(d, '1.jpg'))).toEqual(JPEG)

    const big = dir('extract-zip64-big')
    fs.writeFileSync(path.join(big, 'b.zip'), zip64('1.jpg', JPEG, 5 * 2 ** 30))
    await expect(extractArchiveImages(path.join(big, 'b.zip'), big)).rejects.toThrow('entry is 5368709120 bytes, over the')
    expect(fs.readdirSync(big)).toEqual(['b.zip'])
  })

  test('stale extract staging goes with the temp files', () => {
    const d = dir('staging')
    const old = new Date(Date.now() - 20 * 60000)
    for (const name of ['.extract-old', '.extract-new']) fs.mkdirSync(path.join(d, name, 'x'), { recursive: true })
    fs.utimesSync(path.join(d, '.extract-old'), old, old)
    cleanTempFiles(d)
    expect(fs.readdirSync(d)).toEqual(['.extract-new'])
  })

  test('temp files go once old and unlocked', async () => {
    const d = dir('temps')
    const old = new Date(Date.now() - 20 * 60000)
    for (const name of ['.zip.1.tmp', '.pdf.2.tmp']) {
      fs.writeFileSync(path.join(d, name), '')
      fs.utimesSync(path.join(d, name), old, old)
    }
    fs.writeFileSync(path.join(d, '.epub.3.tmp'), '')

    const holder = Bun.spawn(['flock', '-o', '-x', path.join(d, '.pdf.lock'), 'sleep', '30'])
    await Bun.sleep(200)
    cleanTempFiles(d)
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toHaveLength(3)
    holder.kill()
    await holder.exited

    cleanTempFiles(d)
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toEqual(['.epub.3.tmp'])
  })

  test('a temp file whose writer is gone is removed after a minute, one a live writer holds stays', async () => {
    const d = dir('orphan-temps')
    const stamp = (name: string, ageMs: number) => fs.utimesSync(path.join(d, name), new Date(Date.now() - ageMs), new Date(Date.now() - ageMs))
    const live = await createTemp(d, '.zip', true)
    stamp(path.basename(live.path), 20 * 60000)
    fs.writeFileSync(path.join(d, '.zip.dead.tmp'), 'x')
    stamp('.zip.dead.tmp', 2 * 60000)
    fs.writeFileSync(path.join(d, '.zip.new.tmp'), 'x')
    stamp('.zip.new.tmp', 20000)

    cleanTempFiles(d)
    expect(fs.readdirSync(d).sort()).toEqual(['.zip.new.tmp', path.basename(live.path)].sort())

    await live.handle.close()
    cleanTempFiles(d)
    expect(fs.readdirSync(d)).toEqual(['.zip.new.tmp'])
  })

  test('an S3 restore or a page download that waits on its source keeps its temp file for the full age', () => {
    const d = dir('restore-temps')
    const stamp = (name: string, ageMs: number) => fs.utimesSync(path.join(d, name), new Date(Date.now() - ageMs), new Date(Date.now() - ageMs))
    // Neither holds a lock: a slow bucket or image host leaves them unwritten for a while
    for (const name of ['.restore-0b6f4e2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.tmp', '.7.jpg.0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b.tmp']) {
      fs.writeFileSync(path.join(d, name), '')
      stamp(name, 2 * 60000)
    }
    cleanTempFiles(d)
    expect(fs.readdirSync(d)).toHaveLength(2)

    for (const name of fs.readdirSync(d)) stamp(name, 20 * 60000)
    cleanTempFiles(d)
    expect(fs.readdirSync(d)).toEqual([])
  })

  test('names', () => {
    expect(pageFileName(3, 'https://i.example/galleries/1/3.JPG?x=1')).toBe('3.jpg')
    expect(() => pageFileName(1, 'https://i.example/1.svg')).toThrow('unsupported image extension')
    expect(['10.jpg', '9.jpg', 'b.jpg', 'a.jpg'].sort(compareArchiveImageNames)).toEqual(['9.jpg', '10.jpg', 'a.jpg', 'b.jpg'])
    expect(['1.jpg', '100.png', 'x.gif'].map(cbzEntryNamer(['1.jpg', '100.png', 'x.gif']))).toEqual(['001.jpg', '100.png', 'x.gif'])
    expect(parseRetryAfter('7')).toBe(7000)
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', Date.parse('2026-01-01T00:00:00Z'))).toBe(10000)
  })
})

describe('downloads', () => {
  const hits = new Map<string, number>()
  let server: ReturnType<typeof Bun.serve>
  // Stands for a host on the private network that a redirect points at
  let internal: ReturnType<typeof Bun.serve>
  let internalHits = 0
  const url = (p: string) => `http://127.0.0.1:${server.port}${p}`

  beforeAll(() => {
    internal = Bun.serve({
      port: 0,
      fetch() {
        internalHits++
        return new Response(JPEG, { headers: { 'Content-Type': 'image/jpeg' } })
      }
    })
    Object.assign(timing, { retryBaseMs: 5, retryMaxMs: 20, bodyIdleMs: 300, responseHeaderMs: 1000 })
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname
        const n = (hits.get(p) ?? 0) + 1
        hits.set(p, n)
        if (p.startsWith('/redir-internal')) return new Response('', { status: 302, headers: { Location: `http://127.0.0.1:${internal.port}/secret.jpg` } })
        if (p.startsWith('/redir-file')) return new Response('', { status: 302, headers: { Location: 'file:///etc/hostname' } })
        if (p.startsWith('/redir-loop')) return new Response('', { status: 302, headers: { Location: p } })
        if (p.startsWith('/redir-same')) return new Response('', { status: 302, headers: { Location: '/ok/moved.jpg' } })
        if (p.startsWith('/gone')) return new Response('', { status: p.includes('410') ? 410 : 404 })
        if (p.startsWith('/flaky') && n < 3) return new Response('', { status: 503 })
        if (p.startsWith('/html')) return new Response('<html>challenge</html>'.repeat(50), { headers: { 'Content-Type': 'text/html' } })
        if (p.startsWith('/empty')) return new Response('')
        if (p.startsWith('/forbidden')) return new Response('', { status: 403 })
        if (p.startsWith('/stall'))
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(JPEG.subarray(0, 600))
                await Bun.sleep(2000)
                controller.close()
              }
            })
          )
        if (p.startsWith('/slow')) await Bun.sleep(150)
        return new Response(JPEG, { headers: { 'Content-Type': 'image/jpeg' } })
      }
    })
  })

  afterAll(() => {
    server.stop(true)
    internal.stop(true)
  })

  const run = (name: string, images: string[], options: { maxMissingPages?: number; signal?: AbortSignal } = {}) => {
    const progress: number[] = []
    const manager = new DownloadManager()
    const result = manager.run({ hash: name, images, downloadDir: dir(name), filename: `${name}.zip`, concurrentDownloads: 3, maxMissingPages: options.maxMissingPages, onProgress: (c) => progress.push(c), onPackStart: () => {} }, options.signal ?? AbortSignal.timeout(20000))
    return { result, progress, manager }
  }

  test('gone pages are skipped, transient failures retried', async () => {
    const { result, progress } = run('mixed', [url('/ok/1.jpg'), url('/gone404/2.jpg'), url('/flaky/3.jpg'), url('/gone410/4.jpg'), url('/ok/5.jpg')])
    expect(await result).toEqual({ success: true, missingPages: [2, 4] })
    expect(hits.get('/flaky/3.jpg')).toBe(3)
    expect(hits.get('/gone404/2.jpg')).toBe(1)
    expect(progress.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
    expect(fs.readdirSync(path.join(root, 'mixed')).sort()).toEqual(['1.jpg', '3.jpg', '5.jpg', 'mixed.zip'])
  })

  test('a resumed download counts the pages on disk from the first report', async () => {
    const resumed = dir('resumed')
    for (const page of [1, 2, 3]) fs.writeFileSync(path.join(resumed, `${page}.jpg`), Buffer.concat([JPEG, Buffer.from([0xff, 0xd9])]))
    const { result, progress } = run(
      'resumed',
      [1, 2, 3, 4, 5].map((page) => url(`/ok/r${page}.jpg`))
    )
    expect(await result).toEqual({ success: true, missingPages: [] })
    expect(progress).toEqual([3, 4, 5])
    expect(hits.has('/ok/r1.jpg')).toBe(false)
    expect(hits.has('/ok/r4.jpg')).toBe(true)
  })

  test('html, empty, stalled and forbidden bodies fail the page', async () => {
    const { result } = run('bad', [url('/html/1.jpg'), url('/empty/2.jpg'), url('/stall/3.jpg'), url('/forbidden/4.jpg'), url('/ok/5.jpg')], { maxMissingPages: 10 })
    expect(await result).toEqual({ success: true, missingPages: [1, 2, 3, 4] })
    expect(hits.get('/forbidden/4.jpg')).toBe(1)
    expect(fs.readdirSync(path.join(root, 'bad')).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  test('nothing available is 0x03; too many failures is 0x01', async () => {
    expect(await run('none', [url('/gone/1.jpg'), url('/gone/2.jpg')]).result).toMatchObject({ success: false, errorCode: 0x03 })
    expect(await run('budget', [url('/forbidden/a1.jpg'), url('/forbidden/a2.jpg'), url('/forbidden/a3.jpg'), url('/ok/a4.jpg')]).result).toEqual({ success: false, errorCode: 0x01 })
  })

  test('resume re-downloads a page cut short and keeps a whole one', async () => {
    const whole = Buffer.concat([JPEG, Buffer.from([0xff, 0xd9])])
    const downloadDir = dir('resume')
    fs.writeFileSync(path.join(downloadDir, '1.jpg'), whole)
    fs.writeFileSync(path.join(downloadDir, '2.jpg'), JPEG)
    const { result } = run('resume', [url('/resume/1.jpg'), url('/resume/2.jpg')])
    expect(await result).toEqual({ success: true, missingPages: [] })
    expect(hits.get('/resume/1.jpg')).toBeUndefined()
    expect(hits.get('/resume/2.jpg')).toBe(1)
  })

  test('stop ends a run and only that hash', async () => {
    const { result, manager } = run(
      'stopped',
      Array.from({ length: 30 }, (_, i) => url(`/slow/s${i}.jpg`))
    )
    await Bun.sleep(100)
    expect(manager.hasActive('stopped')).toBe(true)
    manager.stop('other')
    manager.stop('stopped')
    expect(await result).toEqual({ success: false, errorCode: 0x01 })
    expect(manager.hasActive('stopped')).toBe(false)
  })

  test('a redirect to another host on a private address is refused', async () => {
    const { result } = run('redir-internal', [url('/redir-internal/1.jpg'), url('/redir-internal/2.jpg')], { maxMissingPages: 10 })
    expect(await result).toMatchObject({ success: false, errorCode: 0x03 })
    expect(internalHits).toBe(0)
    expect(hits.get('/redir-internal/1.jpg')).toBe(1)
  })

  test('redirects to other schemes and endless redirects fail the page, one to the same host is followed', async () => {
    const { result } = run('redir-misc', [url('/redir-file/1.jpg'), url('/redir-loop/2.jpg'), url('/redir-same/3.jpg')], { maxMissingPages: 10 })
    expect(await result).toEqual({ success: true, missingPages: [1, 2] })
    expect(hits.get('/redir-file/1.jpg')).toBe(1)
    expect(hits.get('/ok/moved.jpg')).toBe(1)
  })

  test('private addresses are told apart from public ones', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1']) expect(isPrivateAddress(address)).toBe(true)
    for (const address of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111', '::ffff:808:808']) expect(isPrivateAddress(address)).toBe(false)
  })
})
