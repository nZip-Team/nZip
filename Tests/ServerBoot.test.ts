import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

// The whole server in its own process, against a stand-in gallery API
const SERVER_PORT = 3530
const API_PORT = 3531
const base = `http://localhost:${SERVER_PORT}`
const repo = path.join(import.meta.dir, '..')

const apiCalls: string[] = []
const api = Bun.serve({
  port: API_PORT,
  fetch(req) {
    const url = new URL(req.url)
    apiCalls.push(url.pathname + url.search)
    const gallery = /^\/api\/v2\/galleries\/(\d+)$/.exec(url.pathname)
    if (gallery) {
      if (gallery[1] === '404404') return Response.json({ error: 'does not exist' }, { status: 404 })
      if (gallery[1] === '500500') return new Response('upstream broke', { status: 500 })
      return Response.json({
        id: Number(gallery[1]),
        title: { english: `Gallery ${gallery[1]}`, japanese: '', pretty: '' },
        pages: [{ number: 1, path: `galleries/${gallery[1]}/1.jpg`, width: 100, height: 150 }],
        num_pages: 1
      })
    }
    if (url.pathname === '/api/v2/search') {
      return Response.json({
        result: [
          { id: 11, english_title: 'First hit', japanese_title: null, thumbnail: 't/11.jpg', thumbnail_width: 10, thumbnail_height: 10, num_pages: 3, blacklisted: false },
          { id: 12, english_title: 'Blocked hit', japanese_title: null, thumbnail: 't/12.jpg', thumbnail_width: 10, thumbnail_height: 10, num_pages: 3, blacklisted: true },
          { id: 13, english_title: null, japanese_title: null, thumbnail: 't/13.jpg', thumbnail_width: 10, thumbnail_height: 10, num_pages: 3, blacklisted: false }
        ],
        num_pages: 1,
        per_page: 25,
        total: 3
      })
    }
    return new Response('nope', { status: 404 })
  }
})

let project: string
let proc: ReturnType<typeof Bun.spawn>
let output = ''

async function waitFor(check: () => Promise<boolean>, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true
    await Bun.sleep(50)
  }
  return false
}

const get = (pathname: string, init: RequestInit = {}) => fetch(base + pathname, { redirect: 'manual', ...init })

beforeAll(async () => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-boot-'))
  fs.symlinkSync(path.join(repo, 'App'), path.join(project, 'App'))
  // Bun takes the JSX settings from the working directory
  fs.symlinkSync(path.join(repo, 'tsconfig.json'), path.join(project, 'tsconfig.json'))
  fs.mkdirSync(path.join(project, 'Server', 'Cache'), { recursive: true })

  proc = Bun.spawn([process.execPath, '--no-env-file', path.join(repo, 'Main.ts')], {
    cwd: project,
    env: {
      PATH: process.env['PATH'] ?? '',
      PORT: String(SERVER_PORT),
      HOST: base,
      API_URL: `http://localhost:${API_PORT}`,
      IMAGE_URL: 'https://images.example.test',
      SKIP_BUNDLE: 'true',
      SEARCH_RATE_LIMIT: '2',
      DRAIN_TIMEOUT_SECONDS: '1',
      LOG_DATETIME: 'false'
    },
    stdout: 'pipe',
    stderr: 'pipe'
  })
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of stream) output += decoder.decode(chunk)
    })()
  }
  const up = await waitFor(async () => (await get('/healthz')).status === 200)
  if (!up) throw new Error(`server did not start:\n${output}`)
}, 30000)

afterAll(async () => {
  if (proc.exitCode === null) proc.kill('SIGKILL')
  await proc.exited
  api.stop(true)
  fs.rmSync(project, { recursive: true, force: true })
})

describe('server', () => {
  test('the health check answers ok while the core runs', async () => {
    const response = await get('/healthz')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
  })

  test('pages carry the security headers and the policy of their host', async () => {
    const response = await get('/')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-powered-by')).toBe('nZip')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(response.headers.get('strict-transport-security')).toBeNull()
    const policy = response.headers.get('content-security-policy')!
    expect(policy).toContain(`localhost:${API_PORT}`)
    expect(policy).toContain('images.example.test')
    expect(policy).toContain(`ws://localhost:${SERVER_PORT}`)
    expect(response.headers.get('link')).toContain('preconnect')
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  test('static files carry the same headers on GET and HEAD, without the page policy', async () => {
    const css = await get('/Styles/Main.css')
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
    expect(css.headers.get('x-powered-by')).toBe('nZip')
    expect(css.headers.get('x-content-type-options')).toBe('nosniff')
    expect(css.headers.get('content-security-policy')).toBeNull()

    const head = await get('/Styles/Main.css', { method: 'HEAD' })
    expect(head.status).toBe(200)
    for (const name of ['etag', 'content-type', 'cache-control', 'x-powered-by', 'x-content-type-options']) expect(head.headers.get(name)).toBe(css.headers.get(name))
    expect(head.headers.get('etag')).not.toBeNull()
    expect(head.headers.get('content-length')).toBe(String((await css.arrayBuffer()).byteLength))
    expect(await head.text()).toBe('')

    expect((await get('/Images/icon.svg')).status).toBe(200)
    expect((await get('/robots.txt')).status).toBe(200)
  })

  test('the language of the request is kept in a cookie', async () => {
    const response = await get('/terms?lang=ja', { headers: { 'accept-language': 'fr' } })
    expect(response.headers.get('set-cookie')).toContain('language=ja_jp')
    expect(await response.text()).toContain('<html lang="ja-JP"')
    const fromHeader = await get('/terms', { headers: { 'accept-language': 'fr-CA,fr;q=0.8' } })
    expect(await fromHeader.text()).toContain('<html lang="fr-FR"')
  })

  test('an unknown path goes to the error page, which is a 404', async () => {
    const response = await get('/no/such/page')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/error')
    expect((await get('/error')).status).toBe(404)
  })

  test('a gallery page is made from the API answer, which is asked once for repeat visits', async () => {
    apiCalls.length = 0
    const first = await get('/g/70001')
    const again = await get('/g/70001')
    expect(first.status).toBe(200)
    const html = await first.text()
    expect(html).toContain('data-id="70001"')
    expect(html).toContain('data-title="Gallery 70001"')
    expect(html).toContain('https://images.example.test/galleries/70001/1.jpg')
    expect(await again.text()).toBe(html)
    expect(apiCalls.filter((call) => call.includes('/galleries/70001'))).toHaveLength(1)
  })

  test('an unknown gallery is a 404, a broken API a 502, and a bad ID never reaches the API', async () => {
    apiCalls.length = 0
    expect((await get('/g/404404')).status).toBe(404)
    expect((await get('/g/500500')).status).toBe(502)
    expect((await get('/g/1e3')).status).toBe(404)
    expect((await get('/g/0070002')).status).toBe(301)
    expect(apiCalls.filter((call) => /\/(1e3|0070002)/.test(call))).toEqual([])
  })

  test('the download link of a gallery that is not ready is a 404 and a traversal is refused', async () => {
    const hash = 'd41d8cd98f00b204e9800998ecf8427e'
    expect((await get(`/download/${hash}/${encodeURIComponent('[1] g.zip')}`)).status).toBe(404)
    expect((await get(`/download/${hash}/..%2F..%2Fsessions.db`)).status).toBe(404)
  })

  test('search shows what the API returned without the blocked entries', async () => {
    const response = await get('/search?q=hello')
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('First hit')
    expect(html).not.toContain('Blocked hit')
    expect(html).toContain('/g/13')
  })

  test('direct searches redirect to the gallery without an upstream search', async () => {
    const before = apiCalls.length
    for (const query of ['00228922', 'https://www.nhentai.net/g/228922/?ref=search#top', 'nhentai.zip/g/228922/']) {
      const response = await get(`/search?${new URLSearchParams({ q: query })}`)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('/g/228922')
    }
    expect(apiCalls).toHaveLength(before)
  })

  test('searches beyond the burst are refused with the wait, and the form keeps the query', async () => {
    const statuses: number[] = []
    let last: Response | undefined
    for (let i = 0; i < 6; i++) {
      last = await get(`/search?q=burst${i}`)
      statuses.push(last.status)
    }
    expect(statuses).toContain(429)
    expect(last!.status).toBe(429)
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await last!.text()).toContain('burst5')
  })

  test('metrics answer the local network with the counters of what was served', async () => {
    const response = await get('/metrics')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toContain('version=0.0.4')
    const text = await response.text()
    expect(text).toContain('nzip_core_up 1')
    expect(text).toContain('nzip_draining 0')
    expect(text).toContain('nzip_download_queue_length 0')
    expect(text).toContain('# TYPE nzip_download_queue_wait_seconds histogram')
    expect(text).toMatch(/nzip_build_info\{version="[^"]+"\} 1/)
    expect(text).toContain('nzip_http_requests_total{method="GET",route="/g/*",status="200"}')
    expect(text).toContain('nzip_http_requests_total{method="GET",route="/search",status="429"}')
    expect(text).toContain('nzip_rate_limited_total{kind="search"}')
  })

  test('metrics are not served to a request that came through Cloudflare', async () => {
    const response = await get('/metrics', { headers: { 'CF-Connecting-IP': '203.0.113.9' } })
    expect(response.status).toBe(404)
  })

  test('a signal stops the server cleanly and closes the core', async () => {
    proc.kill('SIGTERM')
    const code = await Promise.race([proc.exited, Bun.sleep(30000).then(() => -1)])
    expect(code).toBe(0)
    expect(output).toContain('Shutdown complete')
    expect(output).toContain('Core closed')
    expect(output).not.toContain('Error draining')
    expect(output).not.toContain('Error stopping')
    await expect(get('/healthz')).rejects.toThrow()
  }, 40000)
})
