import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Hono } from 'hono'

import type { AppEnv } from '../Server/Render'
import ArchiveStore from '../Server/Storage'
import registerDownload, { activeDownloads, waitForDownloads } from '../Server/Routes/Download'

const hash = 'd41d8cd98f00b204e9800998ecf8427e'
const name = '[1] served.zip'
const size = 6 * 1024 * 1024
// Bigger than loopback socket buffers can absorb, so the send is still running while the client holds it
const largeName = '[2] large.zip'
const largeSize = 256 * 1024 * 1024

/** The status once the body has been read out */
async function status(url: string, headers: Record<string, string>): Promise<number> {
  const response = await fetch(url, { headers })
  await response.arrayBuffer()
  return response.status
}

describe('/download under Bun.serve', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve>
  let url: string
  const bytes = new Uint8Array(size).map((_, index) => index % 251)

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-serve-'))
    fs.mkdirSync(path.join(dir, hash))
    fs.writeFileSync(path.join(dir, hash, name), bytes)
    fs.writeFileSync(path.join(dir, hash, largeName), '')
    fs.truncateSync(path.join(dir, hash, largeName), largeSize)

    const hono = new Hono<AppEnv>()
    registerDownload(hono, { archives: new ArchiveStore(dir, dir), downloadDir: dir })
    server = Bun.serve({ port: 0, fetch: hono.fetch })
    url = `http://127.0.0.1:${server.port}/download/${hash}/${encodeURIComponent(name)}`
  })

  afterAll(() => {
    server.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('the whole file arrives with its headers', async () => {
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(size))
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  test('a range arrives as one 206 with the right bytes', async () => {
    const response = await fetch(url, { headers: { Range: 'bytes=1000-2999' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe(`bytes 1000-2999/${size}`)
    expect(response.headers.get('content-length')).toBe('2000')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.subarray(1000, 3000))

    const tail = await fetch(url, { headers: { Range: `bytes=${size - 10}-` } })
    expect(tail.status).toBe(206)
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.subarray(size - 10))
  })

  test('If-Range, 416 and HEAD', async () => {
    const etag = (await fetch(url, { method: 'HEAD' })).headers.get('etag')!
    expect(await status(url, { Range: 'bytes=0-9', 'If-Range': etag })).toBe(206)
    expect(await status(url, { Range: 'bytes=0-9', 'If-Range': '"other"' })).toBe(200)
    expect(await status(url, { Range: `bytes=${size}-` })).toBe(416)

    const head = await fetch(url, { method: 'HEAD' })
    expect(head.headers.get('content-length')).toBe(String(size))
    expect(await head.text()).toBe('')
  })

  test('a download counts as active until it is read out or abandoned', async () => {
    await waitForDownloads(Date.now() + 5000)
    expect(activeDownloads()).toBe(0)

    const slow = await fetch(url.replace(encodeURIComponent(name), encodeURIComponent(largeName)))
    const reader = slow.body!.getReader()
    await reader.read()
    expect(activeDownloads()).toBe(1)
    await reader.cancel()
    await waitForDownloads(Date.now() + 5000)
    expect(activeDownloads()).toBe(0)

    await (await fetch(url)).arrayBuffer()
    await waitForDownloads(Date.now() + 5000)
    expect(activeDownloads()).toBe(0)

    // HEAD sends no body
    await fetch(url, { method: 'HEAD' })
    expect(activeDownloads()).toBe(0)
  })
})

describe('/download names', () => {
  let dir: string
  let app: Hono<AppEnv>
  const odd = "[3] it's (a) *b*!.zip"

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-names-'))
    fs.mkdirSync(path.join(dir, hash))
    fs.writeFileSync(path.join(dir, hash, odd), 'zip')
    fs.writeFileSync(path.join(dir, 'secret.zip'), 'secret')
    app = new Hono<AppEnv>()
    registerDownload(app, { archives: new ArchiveStore(dir, dir), downloadDir: dir })
  })

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('the Content-Disposition value holds only RFC 5987 characters', async () => {
    const response = await app.request(`/download/${hash}/${encodeURIComponent(odd)}`)
    expect(response.status).toBe(200)
    await response.text()
    const header = response.headers.get('content-disposition')!
    const value = header.split("filename*=UTF-8''")[1]!
    expect(value).toMatch(/^[A-Za-z0-9%._~-]+$/)
    expect(decodeURIComponent(value)).toBe(odd)
  })

  test('names that leave the hash directory are not found', async () => {
    for (const name of ['..%2Fsecret.zip', '..%5Csecret.zip', '%2E%2E%2Fsecret.zip', 'a%2F..%2F..%2Fsecret.zip', '%00.zip', '%0A.zip', `${'a'.repeat(300)}.zip`]) {
      const response = await app.request(`/download/${hash}/${name}`)
      expect(response.status).toBe(404)
    }
    expect((await app.request(`/download/..%2F${hash}/secret.zip`)).status).toBe(404)
    expect((await app.request(`/download/${hash.toUpperCase()}/x.zip`)).status).toBe(404)
  })
})
