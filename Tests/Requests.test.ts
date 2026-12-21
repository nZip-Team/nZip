import './env'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import { createClientTagger } from '../Server/Tools/ClientIP'
import Log from '../Server/Tools/Log'
import { Counter, routeLabel } from '../Server/Tools/Metrics'
import { createResponseHeaders } from '../Server/Tools/SecurityHeaders'
import { loadTrustedProxies } from '../Server/Tools/TrustedProxy'

describe('client tags of the access log', () => {
  test('short forwarding headers are worked out once, long ones each time', () => {
    const resolved: string[] = []
    const tagOf = createClientTagger({ trustXForwardedFor: true, rules: loadTrustedProxies(['127.0.0.1'], () => {}) }, (ip) => (resolved.push(ip), `tag:${ip}`))
    const short = new Headers({ 'X-Forwarded-For': '203.0.113.5' })
    const long = new Headers({ 'X-Forwarded-For': `${'198.51.100.1, '.repeat(100)}203.0.113.9` })
    for (let i = 0; i < 2; i++) {
      expect(tagOf('127.0.0.1', short)).toBe('tag:203.0.113.5')
      expect(tagOf('127.0.0.1', long)).toBe('tag:203.0.113.9')
      expect(tagOf('192.0.2.1', short)).toBe('tag:192.0.2.1')
    }
    expect(resolved).toEqual(['203.0.113.5', '203.0.113.9', '192.0.2.1', '203.0.113.9'])
  })
})

describe('routeLabel', () => {
  test('known routes keep their path, the rest are grouped', () => {
    expect(routeLabel('/')).toBe('/')
    expect(routeLabel('/home')).toBe('/')
    expect(routeLabel('/search')).toBe('/search')
    expect(routeLabel('/healthz')).toBe('/healthz')
    expect(routeLabel('/manifest.webmanifest')).toBe('/manifest.webmanifest')
    expect(routeLabel('/g/228922')).toBe('/g/*')
    expect(routeLabel('/ws/g/228922')).toBe('/ws/g/*')
    expect(routeLabel('/download/a/b.zip')).toBe('/download/*')
    expect(routeLabel('/Scripts/Home-abc.js')).toBe('/Scripts/*')
    expect(routeLabel('/Styles/Main.css')).toBe('/Styles/*')
    expect(routeLabel('/Images/logo.png')).toBe('/Images/*')
    expect(routeLabel('/dev/livereload')).toBe('/dev/*')
  })

  test('anything else is "other"', () => {
    expect(routeLabel('/wp-login.php')).toBe('other')
    expect(routeLabel('/g')).toBe('other')
    expect(routeLabel('/search/')).toBe('other')
    expect(routeLabel('/SEARCH')).toBe('other')
    expect(routeLabel('/gx/1')).toBe('other')
  })
})

describe('Counter label keys', () => {
  test('the order labels are given in does not matter', () => {
    const counter = new Counter('t_total', 'T')
    counter.inc({ route: '/', method: 'GET', status: '200' })
    counter.inc({ status: '200', method: 'GET', route: '/' })
    counter.inc({ method: 'GET', status: '404', route: '/x' })
    expect(counter.get({ method: 'GET', route: '/', status: '200' })).toBe(2)
    expect(counter.render()).toEqual(['# HELP t_total T', '# TYPE t_total counter', 't_total{method="GET",route="/",status="200"} 2', 't_total{method="GET",route="/x",status="404"} 1'])
  })

  test('label values are escaped, also when seen again', () => {
    const counter = new Counter('e_total', 'E')
    for (let i = 0; i < 2; i++) counter.inc({ path: 'a"b\\c\nd' })
    expect(counter.render()[2]).toBe('e_total{path="a\\"b\\\\c\\nd"} 2')
  })

  test('different values do not share a count', () => {
    const counter = new Counter('d_total', 'D')
    counter.inc({ a: '1', b: '2' })
    counter.inc({ a: '12', b: '' })
    expect(counter.get({ a: '1', b: '2' })).toBe(1)
    expect(counter.get({ a: '12', b: '' })).toBe(1)
  })
})

describe('response headers', () => {
  const policy = (host: string | undefined) => `policy for ${host}`
  const set = createResponseHeaders({ https: true, contentSecurityPolicy: policy, preconnectLink: '<https://api.example.test>; rel=preconnect' })
  const html = () => new Response('<p>', { headers: { 'Content-Type': 'text/html; charset=UTF-8' } })
  const request = (path = '/', headers: Record<string, string> = {}) => new Request(`http://nzip.test${path}`, { headers })

  test('an attachment can be saved from a frame on another site', () => {
    const res = new Response('x', { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="1.zip"' } })
    set(res, request('/download/abc/1.zip'), '/download/abc/1.zip')
    expect(res.headers.get('x-frame-options')).toBeNull()
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  test('every response gets the fixed headers', () => {
    const res = new Response('x', { headers: { 'Content-Type': 'text/css' } })
    set(res, request('/Styles/Main.css'), '/Styles/Main.css')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000')
    expect(res.headers.get('x-powered-by')).toBe('nZip')
    expect(res.headers.get('content-security-policy')).toBeNull()
    expect(res.headers.get('link')).toBeNull()
    expect(res.headers.get('cache-control')).toBeNull()
  })

  test('HTML gets the policy for its host, the preconnect link and, on shared pages, the CDN rule', () => {
    const res = html()
    set(res, request('/', { Host: 'nzip.test' }), '/')
    expect(res.headers.get('content-security-policy')).toBe('policy for nzip.test')
    expect(res.headers.get('link')).toBe('<https://api.example.test>; rel=preconnect')
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=120, stale-while-revalidate=60')
  })

  test('the CDN rule leaves out language cookies, cookies being set and errors', () => {
    const cases: Array<[string, Record<string, string>, ResponseInit]> = [
      ['/search', { Cookie: 'language=ja_jp' }, {}],
      ['/search', {}, { status: 429 }],
      ['/', { Cookie: 'language=ja_jp' }, {}],
      ['/', {}, { status: 404 }],
      ['/g/1', {}, { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'language=ja_jp' } }]
    ]
    for (const [path, headers, init] of cases) {
      const res = new Response('<p>', { headers: { 'Content-Type': 'text/html' }, ...init })
      set(res, request(path, headers), path)
      expect(res.headers.get('cache-control')).toBeNull()
    }
  })

  test('without HTTPS or a policy those headers are left out', () => {
    const plain = createResponseHeaders({ https: false, contentSecurityPolicy: null, preconnectLink: '' })
    const res = html()
    plain(res, request(), '/')
    expect(res.headers.get('strict-transport-security')).toBeNull()
    expect(res.headers.get('content-security-policy')).toBeNull()
    expect(res.headers.get('link')).toBeNull()
  })
})

describe('Log.infoLines', () => {
  const spies: Array<ReturnType<typeof spyOn>> = []
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  test('writes the lines in one call, each as an info line', () => {
    const lines: string[] = []
    spies.push(spyOn(console, 'log').mockImplementation((text: string) => void lines.push(text)))
    Log.infoLines(['GET / 200 - client:abc', 'GET /g/1 404 - client:def'])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe('[\x1b[34mInfo\x1b[0m]: GET / 200 - client:abc\n[\x1b[34mInfo\x1b[0m]: GET /g/1 404 - client:def')
  })

  test('nothing to write is no call', () => {
    const log = spyOn(console, 'log')
    spies.push(log)
    Log.infoLines([])
    expect(log).not.toHaveBeenCalled()
  })
})
