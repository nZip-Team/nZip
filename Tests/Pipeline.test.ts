import './env'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'

import { booleanEnv } from '../Config'
import { Core } from '../Server/Modules/Core'
import { archiveLockHeld, commitArchiveFile, createTemp, withExtractLock, withFileLock, waitForExtract } from '../Server/Core/ArchiveLock'
import DownloadManager, { timing } from '../Server/Core/Downloader'
import { ProgressThrottle } from '../Server/Core/Protocol'
import StreamZip from '../Server/Core/StreamZip'
import Broadcaster from '../Server/WebSocket/Broadcaster'

// Smallest bytes that sniff as a whole JPEG, padded past the 512-byte sniff window; the tag keeps pages apart
const jpeg = (tag: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, tag), Buffer.from([0xff, 0xd9])])

let root: string
const dir = (name: string) => {
  const p = path.join(root, name)
  fs.mkdirSync(p, { recursive: true })
  return p
}
const entries = async (file: string) => new Bun.Archive(Bun.file(file)).files()

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-pipeline-test-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('streamed zip', () => {
  const build = async (name: string, work: (zip: StreamZip, d: string) => void, total: number) => {
    const d = dir(name)
    const temp = await createTemp(d, '.zip')
    const zip = new StreamZip(temp.handle)
    work(zip, d)
    const empty = await zip.finish(total)
    await temp.handle.close()
    return { empty, file: temp.path, d }
  }

  test('pages go in page order, whatever order they arrive in', async () => {
    const { file, empty, d } = await build(
      'order',
      (zip, d) => {
        fs.writeFileSync(path.join(d, '4.png'), jpeg(4))
        zip.add(3, path.join(d, '3.jpg'), jpeg(3))
        zip.skip(2)
        zip.add(4, path.join(d, '4.png'))
        zip.add(1, path.join(d, '1.jpg'), jpeg(1))
      },
      4
    )
    expect(empty).toEqual([])
    const files = await entries(file)
    expect([...files.keys()]).toEqual(['1.jpg', '3.jpg', '4.png'])
    expect(Buffer.from(await files.get('3.jpg')!.arrayBuffer()).equals(jpeg(3))).toBe(true)
    expect(Buffer.from(await files.get('4.png')!.arrayBuffer()).equals(jpeg(4))).toBe(true)
    expect(fs.readdirSync(d)).toContain('4.png')
  })

  test('the archive passes unzip -t', async () => {
    const unzip = Bun.which('unzip')
    if (!unzip) return
    const { file } = await build(
      'unzip',
      (zip, d) => {
        for (let page = 1; page <= 30; page++) zip.add(page, path.join(d, `${page}.jpg`), jpeg(page))
      },
      30
    )
    const result = Bun.spawnSync([unzip, '-t', file])
    expect(result.stdout.toString()).toContain('No errors detected')
  })

  test('an empty page is left out and reported; a gap fails the finish', async () => {
    const { empty, file } = await build(
      'empty',
      (zip, d) => {
        fs.writeFileSync(path.join(d, '2.jpg'), '')
        zip.add(1, path.join(d, '1.jpg'), jpeg(1))
        zip.add(2, path.join(d, '2.jpg'))
        zip.add(3, path.join(d, '3.jpg'), jpeg(3))
      },
      3
    )
    expect(empty).toEqual([2])
    expect([...(await entries(file)).keys()]).toEqual(['1.jpg', '3.jpg'])

    const d = dir('gap')
    const temp = await createTemp(d, '.zip')
    const zip = new StreamZip(temp.handle)
    zip.add(2, path.join(d, '2.jpg'), jpeg(2))
    await expect(zip.finish(2)).rejects.toThrow('page 1 was never added')
    await temp.handle.close()
  })

  test('a page that cannot be read fails the finish', async () => {
    const d = dir('unreadable')
    const temp = await createTemp(d, '.zip')
    const zip = new StreamZip(temp.handle)
    zip.add(1, path.join(d, 'missing.jpg'))
    await expect(zip.finish(1)).rejects.toThrow()
    await temp.handle.close()
  })

  test('commitArchiveFile renames a finished temp in, or drops it when the archive exists', async () => {
    const d = dir('commit')
    const out = path.join(d, 'A.zip')
    const first = await createTemp(d, '.zip')
    await first.handle.write('first')
    expect(await commitArchiveFile(first, out, AbortSignal.timeout(5000))).toBe(true)
    expect(fs.readFileSync(out, 'utf8')).toBe('first')

    const second = await createTemp(d, '.zip')
    await second.handle.write('second')
    expect(await commitArchiveFile(second, out, AbortSignal.timeout(5000))).toBe(false)
    expect(fs.readFileSync(out, 'utf8')).toBe('first')
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('downloads into a streamed zip', () => {
  const hits = new Map<string, number>()
  let server: ReturnType<typeof Bun.serve>
  let resets: net.Server
  let connections = 0
  let resetPort = 0
  const url = (p: string) => `http://127.0.0.1:${server.port}${p}`
  const resetUrl = (p: string) => `http://127.0.0.1:${resetPort}${p}`

  beforeAll(async () => {
    Object.assign(timing, { retryBaseMs: 5, retryMaxMs: 20, bodyIdleMs: 300, responseHeaderMs: 1000 })
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname
        hits.set(p, (hits.get(p) ?? 0) + 1)
        if (p.startsWith('/gone')) return new Response('', { status: 404 })
        const tag = Number(/(\d+)\.\w+$/.exec(p)?.[1] ?? 0)
        return new Response(jpeg(tag), { headers: { 'Content-Type': 'image/jpeg' } })
      }
    })
    // Drops the first two connections without a word, then answers like a server
    resets = net.createServer((socket) => {
      if (++connections <= 2) return void socket.destroy()
      socket.once('data', () => {
        const body = jpeg(9)
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
        socket.end(body)
      })
    })
    await new Promise<void>((resolve) => resets.listen(0, '127.0.0.1', resolve))
    resetPort = (resets.address() as net.AddressInfo).port
  })

  afterAll(() => {
    server.stop(true)
    resets.close()
  })

  const run = (name: string, images: string[], options: { before?: (d: string) => void; filename?: string } = {}) => {
    const d = dir(name)
    options.before?.(d)
    const events: string[] = []
    const result = new DownloadManager().run(
      {
        hash: name,
        images,
        downloadDir: d,
        filename: options.filename ?? `${name}.zip`,
        concurrentDownloads: 4,
        onProgress: () => {},
        onPackStart: () => events.push('pack')
      },
      AbortSignal.timeout(20000)
    )
    return { result, d, events }
  }

  test('the zip holds every page in order and leaves no temp file', async () => {
    const { result, d } = run(
      'full',
      Array.from({ length: 40 }, (_, i) => url(`/p/${i + 1}.jpg`))
    )
    expect(await result).toEqual({ success: true, missingPages: [] })
    const files = await entries(path.join(d, 'full.zip'))
    expect([...files.keys()]).toEqual(Array.from({ length: 40 }, (_, i) => `${i + 1}.jpg`))
    expect(Buffer.from(await files.get('17.jpg')!.arrayBuffer()).equals(jpeg(17))).toBe(true)
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  test('gone pages are left out, pages on disk from an earlier run are packed without a fetch', async () => {
    const { result, d } = run('resume', [url('/r/1.jpg'), url('/gone/2.jpg'), url('/r/3.jpg'), url('/r/4.jpg')], { before: (d) => fs.writeFileSync(path.join(d, '3.jpg'), jpeg(33)) })
    expect(await result).toEqual({ success: true, missingPages: [2] })
    expect(hits.get('/r/3.jpg')).toBeUndefined()
    const files = await entries(path.join(d, 'resume.zip'))
    expect([...files.keys()]).toEqual(['1.jpg', '3.jpg', '4.jpg'])
    expect(Buffer.from(await files.get('3.jpg')!.arrayBuffer()).equals(jpeg(33))).toBe(true)
  })

  test('an archive that exists already is kept', async () => {
    const { result, d } = run('kept', [url('/k/1.jpg'), url('/k/2.jpg')], { before: (d) => fs.writeFileSync(path.join(d, 'kept.zip'), 'finished elsewhere') })
    expect(await result).toEqual({ success: true, missingPages: [] })
    expect(fs.readFileSync(path.join(d, 'kept.zip'), 'utf8')).toBe('finished elsewhere')
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  test('a reset connection is retried; only a malformed URL is permanent', async () => {
    connections = 0
    const { result, d } = run('reset', [resetUrl('/a/1.jpg'), url('/a/2.jpg'), url('/a/3.jpg')])
    expect(await result).toEqual({ success: true, missingPages: [] })
    expect(connections).toBeGreaterThan(2)
    expect([...(await entries(path.join(d, 'reset.zip'))).keys()]).toEqual(['1.jpg', '2.jpg', '3.jpg'])

    const bad = run('malformed', ['/relative/1.jpg', url('/b/2.jpg'), url('/b/3.jpg'), url('/b/4.jpg')])
    expect(await bad.result).toEqual({ success: true, missingPages: [1] })
  })

  test('pages are readable by other users under a strict umask, and loading the downloader leaves the umask alone', async () => {
    // Reading the umask sets it to 0 for every thread until it is put back
    const umask = spyOn(process, 'umask')
    try {
      // A query loads a second copy of the module, so its top level runs again
      const fresh: string = '../Server/Core/Downloader.ts?fresh'
      await import(fresh)
      expect(umask).not.toHaveBeenCalled()
    } finally {
      umask.mockRestore()
    }

    const previous = process.umask(0o077)
    try {
      const { result, d } = run('umask', [url('/u/1.jpg'), url('/u/2.jpg')])
      expect(await result).toEqual({ success: true, missingPages: [] })
      expect(fs.statSync(path.join(d, '1.jpg')).mode & 0o777).toBe(0o644)
    } finally {
      process.umask(previous)
    }
  })
})

describe('progress throttle', () => {
  test('a burst becomes a few reports and ends on the last', async () => {
    const sent: number[] = []
    const throttle = new ProgressThrottle((completed) => sent.push(completed), 30)
    for (let i = 1; i <= 100; i++) throttle.report(i, 100)
    expect(sent).toEqual([1, 100])

    sent.length = 0
    const slow = new ProgressThrottle((completed) => sent.push(completed), 30)
    slow.report(1, 10)
    slow.report(2, 10)
    slow.report(3, 10)
    expect(sent).toEqual([1])
    await Bun.sleep(80)
    expect(sent).toEqual([1, 3])
    slow.report(4, 10)
    slow.report(5, 10)
    slow.flush()
    expect(sent).toEqual([1, 3, 4, 5])
  })

  test('cancel drops the held report', async () => {
    const sent: number[] = []
    const throttle = new ProgressThrottle((completed) => sent.push(completed), 20)
    throttle.report(1, 10)
    throttle.report(2, 10)
    throttle.cancel()
    await Bun.sleep(60)
    expect(sent).toEqual([1])
  })
})

describe('broadcaster', () => {
  test('the link and the finished state are stored in one write', async () => {
    const updates: Record<string, unknown>[] = []
    const broadcaster = new Broadcaster({ sessionStore: { update: async (_hash: string, data: Record<string, unknown>) => void updates.push(data) }, downloadDir: root } as never)
    const sent: Buffer[] = []
    const session = { hash: 'abc', clients: new Set([{ readyState: 1, publish: () => 0, send: (buffer: Buffer) => sent.push(buffer) }]), downloadCompleted: false, lastDownloadBuffer: Buffer.from([0, 0, 1, 0, 1]), lastDownloadPersistAt: 0 }
    await broadcaster.broadcastLink(session as never, 'A b.zip')
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ downloadCompleted: true, downloadLink: '/download/abc/A%20b.zip', lastDownloadStatus: Buffer.from([0, 0, 1, 0, 1]).toString('base64') })
    expect(session.downloadCompleted).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]).toBe(0x20)
  })
})

describe('config', () => {
  test('booleans take true or false words and fail on anything else', () => {
    expect(booleanEnv('X', true, {})).toBe(true)
    expect(booleanEnv('X', false, { X: ' On ' })).toBe(true)
    expect(booleanEnv('X', true, { X: 'false' })).toBe(false)
    expect(booleanEnv('X', true, { X: '0' })).toBe(false)
    expect(booleanEnv('X', true, { X: '' })).toBe(true)
    expect(() => booleanEnv('X', true, { X: 'maybe' })).toThrow('X must be true or false')
  })
})

describe('file lock', () => {
  test('a lock taken while the disk is full is released afterwards', async () => {
    const lockPath = path.join(dir('full-disk'), '.zip.lock')
    const noSpace = spyOn(fs, 'writeSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })
    let ran = false
    try {
      await withFileLock(lockPath, AbortSignal.timeout(2000), async () => {
        ran = true
      })
    } finally {
      noSpace.mockRestore()
    }
    expect(ran).toBe(true)
    expect(archiveLockHeld(lockPath)).toBe(false)
  })
})

describe('extraction lock', () => {
  let worker: Worker
  const replies = new Map<string, (message: { ok?: boolean; error?: string }) => void>()
  let counter = 0

  beforeAll(() => {
    worker = new Worker(new URL('../Server/Core/JobWorker.ts', import.meta.url).href, { env: { ...process.env, NZIP_VERSION: 'test' } })
    worker.addEventListener('message', (event: MessageEvent<{ reqId?: string; type?: string; ok?: boolean; error?: string }>) => {
      if (event.data.type === 'result' && event.data.reqId) replies.get(event.data.reqId)?.(event.data)
    })
  })

  afterAll(() => worker.terminate())

  /** Resolves with the command's result, or 'pending' when it has none after waitMs */
  const send = (cmd: Record<string, unknown>) => {
    const reqId = `t${++counter}`
    const result = new Promise<{ ok?: boolean; error?: string }>((resolve) => replies.set(reqId, resolve))
    worker.postMessage({ reqId, ...cmd })
    return result
  }

  test('packing from the directory waits for an extraction in progress', async () => {
    const d = dir('extract-lock')
    fs.writeFileSync(path.join(d, '1.jpg'), jpeg(1))

    let packed: { ok?: boolean; error?: string } | undefined
    await withExtractLock(d, AbortSignal.timeout(10000), async () => {
      void send({ cmd: 'download.packFormat', hash: 'h', downloadDir: d, filename: 'T.zip', format: 'cbz', images: [] }).then((result) => (packed = result))
      await Bun.sleep(500)
      expect(packed).toBeUndefined()
      fs.writeFileSync(path.join(d, '2.jpg'), jpeg(2))
      fs.writeFileSync(path.join(d, '3.jpg'), jpeg(3))
    })

    await waitForExtract(d, AbortSignal.timeout(10000))
    for (let i = 0; i < 100 && !packed; i++) await Bun.sleep(50)
    expect(packed).toMatchObject({ ok: true })
    expect([...(await entries(path.join(d, 'T.cbz'))).keys()]).toEqual(['1.jpg', '2.jpg', '3.jpg'])
  })

  test('an extraction runs under the lock', async () => {
    const d = dir('extract-held')
    const zip = path.join(d, 'S.zip')
    await Bun.Archive.write(zip, { '1.jpg': jpeg(1), '2.jpg': jpeg(2) }, { format: 'zip', compress: 'store' })

    let extracted: { ok?: boolean; error?: string } | undefined
    await withExtractLock(d, AbortSignal.timeout(10000), async () => {
      void send({ cmd: 'download.extractArchive', downloadDir: d, filename: 'S.zip' }).then((result) => (extracted = result))
      await Bun.sleep(500)
      expect(extracted).toBeUndefined()
      expect(fs.existsSync(path.join(d, '1.jpg'))).toBe(false)
    })
    for (let i = 0; i < 100 && !extracted; i++) await Bun.sleep(50)
    expect(extracted).toMatchObject({ ok: true })
    expect(fs.existsSync(path.join(d, '2.jpg'))).toBe(true)
  })
})

describe('core workers', () => {
  test('a worker that fails to load is replaced until one starts', async () => {
    const good = path.join(root, 'core', 'good', 'sessions.db')
    const blocker = path.join(root, 'core', 'blocker')
    fs.mkdirSync(path.dirname(blocker), { recursive: true })
    fs.writeFileSync(blocker, 'a file where a directory is needed')
    const broken = path.join(blocker, 'sessions.db')

    const core = new Core()
    const internals = core as unknown as { dbPath: string; restartRetryMs: number; workers: Map<string, { worker: Worker }> }
    internals.dbPath = good
    internals.restartRetryMs = 50
    await core.start()
    try {
      expect(await core.ping()).toBe(true)

      // The session worker dies, and every replacement fails while loading
      internals.dbPath = broken
      internals.workers.get('SessionWorker')!.worker.terminate()
      for (let i = 0; i < 100 && core.isAlive(); i++) await Bun.sleep(20)
      expect(core.isAlive()).toBe(false)
      await Bun.sleep(600)
      expect(core.isAlive()).toBe(false)
      await expect(core.sessionStore.get('abc')).rejects.toThrow()

      // The database is reachable again: the next attempt brings the worker back
      internals.dbPath = good
      for (let i = 0; i < 200 && !core.isAlive(); i++) await Bun.sleep(50)
      expect(core.isAlive()).toBe(true)
      expect((await core.sessionStore.getOrCreate('1', 'abc')).id).toBe('1')
    } finally {
      await core.close(1000)
    }
  }, 30000)

  test.skipIf(process.platform !== 'linux')(
    'a job worker that dies mid-extraction frees the extract lock',
    async () => {
      const d = path.join(root, 'core', 'fifo')
      fs.mkdirSync(d, { recursive: true })
      // Reading the archive from a FIFO keeps the extraction, and its lock, running
      await Bun.spawn(['mkfifo', path.join(d, 'A.zip')]).exited

      const core = new Core()
      const internals = core as unknown as { dbPath: string; restartRetryMs: number; workers: Map<string, { worker: Worker }> }
      internals.dbPath = path.join(d, 'sessions.db')
      internals.restartRetryMs = 50
      await core.start()
      try {
        const extraction = core.downloadManager.extractArchive(d, 'A.zip').catch(() => {})
        const lockPath = path.join(d, '.extract.lock')
        for (let i = 0; i < 100 && !archiveLockHeld(lockPath); i++) await Bun.sleep(20)
        expect(archiveLockHeld(lockPath)).toBe(true)

        internals.workers.get('JobWorker')!.worker.terminate()
        await extraction
        for (let i = 0; i < 100 && archiveLockHeld(lockPath); i++) await Bun.sleep(20)
        expect(archiveLockHeld(lockPath)).toBe(false)
      } finally {
        await core.close(1000)
      }
    },
    30000
  )
})
