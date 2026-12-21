import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Hono } from 'hono'

import Config from '../Config'
import type { AppEnv } from '../Server/Render'
import ArchiveStore from '../Server/Storage'
import registerDownload, { activeDownloads, waitForDownloads } from '../Server/Routes/Download'

const hash = 'd41d8cd98f00b204e9800998ecf8427e'
const name = '[1] served.zip'
const largeName = '[2] large.zip'
const largeSize = 256 * 1024 * 1024

const saved = { miss: Config.downloadMissLimit, streams: Config.maxStreamsPerIP }

type Served = { server: ReturnType<typeof Bun.serve>; dir: string; link: (hash: string, file: string) => string }

/** Reads Config when it registers, so the limits are set before */
function serve(prefix: string): Served {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, hash))
  fs.writeFileSync(path.join(dir, hash, name), 'zip')
  fs.writeFileSync(path.join(dir, hash, largeName), '')
  fs.truncateSync(path.join(dir, hash, largeName), largeSize)

  const hono = new Hono<AppEnv>()
  registerDownload(hono, { archives: new ArchiveStore(dir, dir), downloadDir: dir })
  const server = Bun.serve({ port: 0, fetch: hono.fetch })
  return { server, dir, link: (h, file) => `http://127.0.0.1:${server.port}/download/${h}/${encodeURIComponent(file)}` }
}

function stop(served: Served): void {
  served.server.stop(true)
  fs.rmSync(served.dir, { recursive: true, force: true })
}

const randomHash = () => Bun.randomUUIDv7().replace(/-/g, '').slice(0, 32)

afterAll(() => {
  Config.downloadMissLimit = saved.miss
  Config.maxStreamsPerIP = saved.streams
})

describe('/download misses', () => {
  test('a client that keeps asking for archives that do not exist is answered with 429', async () => {
    Config.downloadMissLimit = 3
    const served = serve('nzip-miss-')
    try {
      for (let i = 0; i < 3; i++) expect((await fetch(served.link(randomHash(), 'a.zip'))).status).toBe(404)

      const refused = await fetch(served.link(randomHash(), 'a.zip'))
      expect(refused.status).toBe(429)
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)

      const head = await fetch(served.link(randomHash(), 'a.zip'), { method: 'HEAD' })
      expect(head.status).toBe(429)
      expect(Number(head.headers.get('retry-after'))).toBeGreaterThan(0)

      // Names that cannot be archives never reach a lookup
      expect((await fetch(`http://127.0.0.1:${served.server.port}/download/nothex/a.zip`)).status).toBe(404)
      expect((await fetch(served.link(hash, 'a.txt'))).status).toBe(404)
    } finally {
      stop(served)
    }
  })

  test('archives that exist do not use up the budget', async () => {
    Config.downloadMissLimit = 2
    const served = serve('nzip-hits-')
    try {
      for (let i = 0; i < 6; i++) {
        const response = await fetch(served.link(hash, name))
        expect(response.status).toBe(200)
        await response.arrayBuffer()
      }
    } finally {
      stop(served)
    }
  })

  test('a limit of 0 turns it off', async () => {
    Config.downloadMissLimit = 0
    const served = serve('nzip-miss-off-')
    try {
      for (let i = 0; i < 6; i++) expect((await fetch(served.link(randomHash(), 'a.zip'))).status).toBe(404)
    } finally {
      stop(served)
    }
  })
})

describe('/download when the store fails', () => {
  test('GET and HEAD are both 503 with Retry-After', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-503-'))
    try {
      const hono = new Hono<AppEnv>()
      hono.use(async (c, next) => {
        c.set('language', 'en_us')
        await next()
      })
      const broken = { open: async () => Promise.reject(new Error('bucket down')) } as unknown as ArchiveStore
      registerDownload(hono, { archives: broken, downloadDir: dir })
      const link = `/download/${hash}/${encodeURIComponent(name)}`
      for (const method of ['GET', 'HEAD']) {
        const response = await hono.request(link, { method })
        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('30')
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('/download streams', () => {
  let served: Served

  beforeAll(() => {
    Config.downloadMissLimit = 0
    Config.maxStreamsPerIP = 2
    served = serve('nzip-streams-')
  })

  afterAll(() => stop(served))

  async function openStream(): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const response = await fetch(served.link(hash, largeName))
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    await reader.read()
    return reader
  }

  test('a client with all its streams open is answered with 429 until one ends', async () => {
    await waitForDownloads(Date.now() + 5000)

    const open = [await openStream(), await openStream()]
    expect(activeDownloads()).toBe(2)

    const refused = await fetch(served.link(hash, name))
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    await refused.arrayBuffer()

    // A HEAD is not a stream
    expect((await fetch(served.link(hash, largeName), { method: 'HEAD' })).status).toBe(200)

    await open[0]!.cancel()
    let status = 0
    for (let i = 0; i < 100 && status !== 200; i++) {
      const retry = await fetch(served.link(hash, name))
      status = retry.status
      await retry.arrayBuffer()
      if (status !== 200) await Bun.sleep(50)
    }
    expect(status).toBe(200)

    await open[1]!.cancel()
    await waitForDownloads(Date.now() + 5000)
    expect(activeDownloads()).toBe(0)
  })

  test('a limit of 0 turns it off', async () => {
    Config.maxStreamsPerIP = 0
    try {
      const open = [await openStream(), await openStream(), await openStream(), await openStream()]
      for (const reader of open) await reader.cancel()
      await waitForDownloads(Date.now() + 5000)
    } finally {
      Config.maxStreamsPerIP = 2
    }
  })
})
