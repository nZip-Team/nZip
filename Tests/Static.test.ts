import './env'
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Hono } from 'hono'

import type { AppEnv } from '../Server/Render'
import registerStatic, { createStaticServer } from '../Server/Routes/Static'

let appDir = ''
let serveStatic: ReturnType<typeof createStaticServer>
let routes: Hono<AppEnv>

const style = 'body { color: red }\n'
const styleVersion = Bun.hash(new TextEncoder().encode(style)).toString(36)

beforeAll(() => {
  appDir = mkdtempSync(path.join(tmpdir(), 'nzip-static-'))
  for (const dir of ['Scripts', 'Styles', 'Images']) mkdirSync(path.join(appDir, dir))
  writeFileSync(path.join(appDir, 'Scripts', 'Home-abc123.js'), 'console.log(1)\n')
  writeFileSync(path.join(appDir, 'Styles', 'Main.css'), style)
  writeFileSync(path.join(appDir, 'Images', 'logo.png'), new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]))
  writeFileSync(path.join(appDir, 'Images', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(path.join(appDir, 'Images', 'icon.ico'), new Uint8Array([0, 0, 1, 0]))
  writeFileSync(path.join(appDir, 'secret.txt'), 'outside')

  serveStatic = createStaticServer(appDir)
  routes = new Hono<AppEnv>()
  routes.use(async (c, next) => {
    c.set('language', 'en_us')
    await next()
  })
  registerStatic(routes, { appDir })
})

afterAll(() => {
  rmSync(appDir, { recursive: true, force: true })
})

afterEach(() => {
  setSystemTime()
})

function get(url: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${url}`, { headers })
}

async function serve(url: string, headers?: Record<string, string>): Promise<Response | null> {
  return await serveStatic(get(url, headers), new URL(`http://localhost${url}`).pathname)
}

describe('static files from memory', () => {
  test.each(['/Scripts/Home-abc123.js', '/Styles/Main.css', `/Styles/Main.css?v=${styleVersion}`, '/Styles/Main.css?v=old', '/Images/logo.png', '/Images/icon.svg', '/Images/icon.ico'])('%s answers as the route does', async (url) => {
    const fast = (await serve(url))!
    const route = await routes.request(url)
    expect(fast.status).toBe(200)
    expect(fast.headers.get('content-type')).toBe(route.headers.get('content-type'))
    expect(fast.headers.get('cache-control')).toBe(route.headers.get('cache-control'))
    expect(new Uint8Array(await fast.arrayBuffer())).toEqual(new Uint8Array(await route.arrayBuffer()))
  })

  test('a stylesheet is immutable only for the version the pages name', async () => {
    expect((await serve(`/Styles/Main.css?v=${styleVersion}`))!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect((await serve('/Styles/Main.css?v=other'))!.headers.get('cache-control')).toBe('no-cache')
    expect((await serve('/Styles/Main.css'))!.headers.get('cache-control')).toBe('no-cache')
  })

  test('the ETag is the content hash, and a match is a 304 without a body', async () => {
    const first = (await serve('/Images/logo.png'))!
    const etag = first.headers.get('etag')!
    expect(etag).toMatch(/^"[0-9a-z]+"$/)

    for (const condition of [etag, `W/${etag}`, `"nope", ${etag}`, '*']) {
      const again = (await serve('/Images/logo.png', { 'If-None-Match': condition }))!
      expect(again.status).toBe(304)
      expect(again.headers.get('etag')).toBe(etag)
      expect(again.headers.get('cache-control')).toBe('public, max-age=86400')
      expect(await again.text()).toBe('')
    }
    expect((await serve('/Images/logo.png', { 'If-None-Match': '"nope"' }))!.status).toBe(200)
  })

  test('what it does not know is left to the routes', async () => {
    expect(await serve('/Images/missing.png')).toBeNull()
    expect(await serve('/Elsewhere/logo.png')).toBeNull()
    expect(await serve('/Scripts/')).toBeNull()
    expect(await serve('/Scripts')).toBeNull()
    expect(await serve('/')).toBeNull()
    expect(await serve('/constructor/x')).toBeNull()
    expect(await serveStatic(get('/Images/..'), '/Images/..')).toBeNull()
    expect(await serveStatic(get('/Images/../secret.txt'), '/Images/../secret.txt')).toBeNull()
    expect(await serve('/Images/a/b.png')).toBeNull()
    expect(await serve('/Images/..\\secret.txt')).toBeNull()
    expect(await serveStatic(get('/Images/logo.png', { Range: 'bytes=0-3' }), '/Images/logo.png')).toBeNull()
    expect(await serveStatic(new Request('http://localhost/Images/logo.png', { method: 'POST' }), '/Images/logo.png')).toBeNull()
  })

  test('HEAD gets the headers of GET, with the length and no body', async () => {
    for (const url of ['/Scripts/Home-abc123.js', '/Styles/Main.css', '/Images/logo.png']) {
      const full = (await serve(url))!
      const head = (await serveStatic(new Request(`http://localhost${url}`, { method: 'HEAD' }), url))!
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
      for (const name of ['content-type', 'cache-control', 'etag']) expect(head.headers.get(name)).toBe(full.headers.get(name))
      expect(head.headers.get('content-length')).toBe(String((await full.arrayBuffer()).byteLength))
      expect(full.headers.get('content-length')).toBe(head.headers.get('content-length'))
    }

    const etag = (await serve('/Images/logo.png'))!.headers.get('etag')!
    const again = await serveStatic(new Request('http://localhost/Images/logo.png', { method: 'HEAD', headers: { 'If-None-Match': etag } }), '/Images/logo.png')
    expect(again!.status).toBe(304)
  })

  test('a changed file is picked up after a minute', async () => {
    const file = path.join(appDir, 'Images', 'changing.png')
    writeFileSync(file, 'one')
    const before = (await serve('/Images/changing.png'))!
    expect(await before.text()).toBe('one')

    writeFileSync(file, 'two!')
    utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    expect(await (await serve('/Images/changing.png'))!.text()).toBe('one')

    setSystemTime(new Date(Date.now() + 61000))
    const after = (await serve('/Images/changing.png'))!
    expect(await after.text()).toBe('two!')
    expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'))
  })

  test('a deleted file goes back to the routes', async () => {
    const file = path.join(appDir, 'Images', 'gone.png')
    writeFileSync(file, 'x')
    expect(await serve('/Images/gone.png')).not.toBeNull()
    rmSync(file)
    setSystemTime(new Date(Date.now() + 61000))
    expect(await serve('/Images/gone.png')).toBeNull()
  })
})
