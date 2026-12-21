import './env'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

import DownloadManager, { parseRetryAfter, retryDelay, timing, userAgent } from '../Server/Core/Downloader'
import { MAX_IMAGE_BYTES } from '../Server/Core/Pack'
import Log from '../Server/Tools/Log'

// Smallest bytes that sniff as a whole JPEG, padded past the 512-byte sniff window
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7), Buffer.from([0xff, 0xd9])])

let root: string
let server: ReturnType<typeof Bun.serve>
const hits = new Map<string, number>()
const savedTiming = { ...timing }
const url = (p: string) => `http://127.0.0.1:${server.port}${p}`
const dir = (name: string) => {
  const p = path.join(root, name)
  fs.mkdirSync(p, { recursive: true })
  return p
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-dl-edges-'))
  Object.assign(timing, { retryBaseMs: 5, retryMaxMs: 20, maxRetryAfterMs: 60, bodyIdleMs: 1000, responseHeaderMs: 2000, attemptMs: 20000 })
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname
      hits.set(p, (hits.get(p) ?? 0) + 1)
      if (p.startsWith('/huge')) {
        // No length is declared, so only counting the bytes can tell
        let sent = 0
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent === 0) controller.enqueue(JPEG)
              controller.enqueue(new Uint8Array(1 << 20))
              if (++sent > 66) controller.close()
            }
          }),
          { headers: { 'Content-Type': 'image/jpeg' } }
        )
      }
      if (p.startsWith('/limited')) return new Response('', { status: 429, headers: { 'Retry-After': '1' } })
      if (p.startsWith('/teapot')) return new Response('', { status: 418 })
      if (p.startsWith('/timeout')) return new Response('', { status: 408 })
      return new Response(JPEG, { headers: { 'Content-Type': 'image/jpeg' } })
    }
  })
})

afterAll(() => {
  Object.assign(timing, savedTiming)
  server.stop(true)
  fs.rmSync(root, { recursive: true, force: true })
})

const run = (name: string, images: string[], extra: { filename?: string; downloadDir?: string; maxMissingPages?: number } = {}) => {
  const manager = new DownloadManager()
  let packStarted = 0
  const result = manager.run({ hash: name, images, downloadDir: extra.downloadDir ?? dir(name), filename: extra.filename ?? `${name}.zip`, concurrentDownloads: 2, maxMissingPages: extra.maxMissingPages, onProgress: () => {}, onPackStart: () => void packStarted++ }, AbortSignal.timeout(30000))
  return { result, packStarted: () => packStarted }
}

describe('retry timing', () => {
  test('Retry-After is whole seconds or a date, and anything else is no wait', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    expect(parseRetryAfter(null)).toBe(0)
    expect(parseRetryAfter('')).toBe(0)
    expect(parseRetryAfter('  ')).toBe(0)
    expect(parseRetryAfter('0')).toBe(0)
    expect(parseRetryAfter('120')).toBe(120000)
    expect(parseRetryAfter('soon')).toBe(0)
    expect(parseRetryAfter('-5')).toBe(0)
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0)
  })

  test('the wait doubles per attempt up to the cap, with up to half again as jitter', () => {
    const saved = { ...timing }
    Object.assign(timing, { retryBaseMs: 100, retryMaxMs: 1000, maxRetryAfterMs: 5000 })
    try {
      for (const [attempt, base] of [
        [1, 100],
        [2, 200],
        [3, 400],
        [4, 800],
        [5, 1000],
        [9, 1000]
      ] as const) {
        for (let i = 0; i < 20; i++) {
          const delay = retryDelay(attempt, new Error('x'))
          expect(delay).toBeGreaterThanOrEqual(base)
          expect(delay).toBeLessThanOrEqual(base * 1.5)
        }
      }
    } finally {
      Object.assign(timing, saved)
    }
  })

  test('the user agent names the version the core runs', () => {
    const saved = process.env['NZIP_VERSION']
    try {
      process.env['NZIP_VERSION'] = ' 9.8.7 '
      expect(userAgent()).toBe('nZip/9.8.7 (+https://github.com/nZip-Team/nZip)')
      delete process.env['NZIP_VERSION']
      expect(userAgent()).toBe('nZip/dev (+https://github.com/nZip-Team/nZip)')
    } finally {
      if (saved === undefined) delete process.env['NZIP_VERSION']
      else process.env['NZIP_VERSION'] = saved
    }
  })
})

describe('what a page may be', () => {
  test('a page over the size cap is refused once and never retried, and the run goes on without it', async () => {
    hits.clear()
    const { result } = run('huge', [url('/huge/1.jpg'), url('/ok/2.jpg'), url('/ok/3.jpg'), url('/ok/4.jpg')], { maxMissingPages: 3 })
    const outcome = await result
    expect(outcome).toEqual({ success: true, missingPages: [1] })
    expect(hits.get('/huge/1.jpg')).toBe(1)
    const pages = fs.readdirSync(path.join(root, 'huge')).sort()
    // The oversized page left nothing behind, not even a temp file
    expect(pages).toEqual(['2.jpg', '3.jpg', '4.jpg', 'huge.zip'])
    const entries = [...(await new Bun.Archive(Bun.file(path.join(root, 'huge', 'huge.zip'))).files()).keys()]
    expect(entries).toEqual(['2.jpg', '3.jpg', '4.jpg'])
    expect(MAX_IMAGE_BYTES).toBe(64 << 20)
  }, 30000)

  test('a declared size over the cap is refused before the body is read', async () => {
    hits.clear()
    const raw = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket) {
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: ${MAX_IMAGE_BYTES + 1}\r\n\r\n`)
          socket.write(JPEG)
        },
        open() {},
        close() {},
        error() {}
      }
    })
    try {
      const outcome = await run('declared', [`http://127.0.0.1:${raw.port}/big.jpg`, url('/ok/2.jpg'), url('/ok/3.jpg'), url('/ok/4.jpg')], { maxMissingPages: 3 }).result
      expect(outcome).toEqual({ success: true, missingPages: [1] })
      expect(fs.readdirSync(path.join(root, 'declared')).sort()).toEqual(['2.jpg', '3.jpg', '4.jpg', 'declared.zip'])
    } finally {
      raw.stop(true)
    }
  }, 30000)

  test('an address that is not a URL is a failed page, not a crash', async () => {
    const outcome = await run('badurl', ['not a url', url('/ok/2.jpg'), url('/ok/3.jpg')], { maxMissingPages: 2 }).result
    expect(outcome).toEqual({ success: true, missingPages: [1] })
  })

  test('a page with an extension the archive cannot name is a failed page', async () => {
    const outcome = await run('badext', [url('/ok/1.exe'), url('/ok/2.jpg'), url('/ok/3.jpg')], { maxMissingPages: 2 }).result
    expect(outcome).toEqual({ success: true, missingPages: [1] })
    expect(fs.existsSync(path.join(root, 'badext', '1.exe'))).toBe(false)
  })
})

describe('retries by status', () => {
  test('a refusal other than rate limits and timeouts is final at once', async () => {
    hits.clear()
    const outcome = await run('teapot', [url('/teapot/1.jpg'), url('/ok/2.jpg'), url('/ok/3.jpg')], { maxMissingPages: 2 }).result
    expect(outcome).toEqual({ success: true, missingPages: [1] })
    expect(hits.get('/teapot/1.jpg')).toBe(1)
  })

  test('a timeout or a rate limit is tried again, four times in all, honoring Retry-After up to its cap', async () => {
    hits.clear()
    const started = Date.now()
    const outcome = await run('retry', [url('/limited/1.jpg'), url('/timeout/2.jpg'), url('/ok/3.jpg'), url('/ok/4.jpg')], { maxMissingPages: 2 }).result
    expect(outcome).toEqual({ success: true, missingPages: [1, 2] })
    expect(hits.get('/limited/1.jpg')).toBe(4)
    expect(hits.get('/timeout/2.jpg')).toBe(4)
    // Three waits of at least the 60 ms cap that Retry-After: 1 s is held to
    expect(Date.now() - started).toBeGreaterThanOrEqual(180)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('run outcomes', () => {
  test('a download directory that cannot be made is a failed download', async () => {
    const blocker = path.join(root, 'blocker')
    fs.writeFileSync(blocker, 'a file')
    const { result, packStarted } = run('nodir', [url('/ok/1.jpg')], { downloadDir: path.join(blocker, 'inside') })
    expect(await result).toEqual({ success: false, errorCode: 0x01 })
    expect(packStarted()).toBe(0)
  })

  test('a pack that cannot be written is a failed pack, after the pages arrived', async () => {
    const { result, packStarted } = run('nopack', [url('/ok/1.jpg'), url('/ok/2.jpg')], { filename: 'missing-dir/nopack.zip' })
    expect(await result).toEqual({ success: false, errorCode: 0x11 })
    expect(packStarted()).toBe(1)
    expect(fs.readdirSync(path.join(root, 'nopack')).sort()).toEqual(['1.jpg', '2.jpg'])
  })

  test('without a page list the archive is packed from the pages on disk, in page order', async () => {
    const d = dir('fromdisk')
    for (const name of ['10.jpg', '2.jpg', '1.png']) fs.writeFileSync(path.join(d, name), JPEG)
    fs.writeFileSync(path.join(d, 'empty.jpg'), '')
    fs.writeFileSync(path.join(d, 'notes.txt'), 'not a page')
    const outcome = await run('fromdisk', [], { downloadDir: d }).result
    expect(outcome).toEqual({ success: true, missingPages: [] })
    const entries = [...(await new Bun.Archive(Bun.file(path.join(d, 'fromdisk.zip'))).files()).keys()]
    expect(entries).toEqual(['1.png', '2.jpg', '10.jpg'])
  })

  test('without a page list and nothing on disk the pack fails', async () => {
    const d = dir('emptydisk')
    expect(await run('emptydisk', [], { downloadDir: d }).result).toEqual({ success: false, errorCode: 0x11 })
    expect(fs.readdirSync(d)).toEqual([])
  })

  test('a page that is on disk already is not fetched again', async () => {
    hits.clear()
    const d = dir('resumed')
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    const outcome = await run('resumed', [url('/ok/1.jpg'), url('/ok/2.jpg')], { downloadDir: d }).result
    expect(outcome).toEqual({ success: true, missingPages: [] })
    expect(hits.get('/ok/1.jpg')).toBeUndefined()
    expect(hits.get('/ok/2.jpg')).toBe(1)
  })

  test('the manager tracks a run until it ends and stops one by hash', async () => {
    const manager = new DownloadManager()
    expect(manager.hasActive('x')).toBe(false)
    manager.stop('x')
    manager.stopAll()
    const gate = Promise.withResolvers<void>()
    const slow = Bun.serve({
      port: 0,
      async fetch() {
        await gate.promise
        return new Response(JPEG)
      }
    })
    try {
      const result = manager.run({ hash: 'x', images: [`http://127.0.0.1:${slow.port}/1.jpg`], downloadDir: dir('tracked'), filename: 'x.zip', concurrentDownloads: 1, onProgress: () => {}, onPackStart: () => {} }, AbortSignal.timeout(20000))
      for (let i = 0; i < 50 && !manager.hasActive('x'); i++) await Bun.sleep(10)
      expect(manager.hasActive('x')).toBe(true)
      expect(manager.hasActive('y')).toBe(false)
      manager.stopAll()
      expect(await result).toEqual({ success: false, errorCode: 0x01 })
      expect(manager.hasActive('x')).toBe(false)
      expect(fs.readdirSync(path.join(root, 'tracked'))).toEqual([])
    } finally {
      gate.resolve()
      slow.stop(true)
    }
  })

  test('a run stopped by a handover or shutdown is not logged as an error', async () => {
    const manager = new DownloadManager()
    const gate = Promise.withResolvers<void>()
    const slow = Bun.serve({
      port: 0,
      async fetch() {
        await gate.promise
        return new Response(JPEG)
      }
    })
    const errors = spyOn(Log, 'error')
    try {
      const parent = new AbortController()
      const result = manager.run({ hash: 'stopped', images: [`http://127.0.0.1:${slow.port}/1.jpg`], downloadDir: dir('stopped'), filename: 'x.zip', concurrentDownloads: 1, onProgress: () => {}, onPackStart: () => {} }, parent.signal)
      for (let i = 0; i < 50 && !manager.hasActive('stopped'); i++) await Bun.sleep(10)
      manager.stop('stopped')
      expect(await result).toEqual({ success: false, errorCode: 0x01 })
      expect(errors).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
      gate.resolve()
      slow.stop(true)
    }
  })
})
