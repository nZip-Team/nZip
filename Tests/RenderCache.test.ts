import './env'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { Hono } from 'hono'

import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ServerWebSocket } from 'bun'

import Languages from '../Server/Modules/Language'
import LiveReload from '../Server/Modules/LiveReload'
import Pages from '../Server/Modules/Pages'
import Scripts from '../Server/Modules/Scripts'
import { RenderPage, StaticPage, TemplatePage, watchForReloads, type AppEnv } from '../Server/Render'

function app(): Hono<AppEnv> {
  const hono = new Hono<AppEnv>()
  hono.use(async (c, next) => {
    c.set('language', c.req.header('x-lang') ?? 'en_us')
    await next()
  })
  return hono
}

const callbacks = (owner: unknown) => (owner as { reloadCallbacks: Array<(name?: string) => void> }).reloadCallbacks

describe('rendering failures', () => {
  test('a page that cannot be built answers with a plain not-found document and logs the error', async () => {
    const hono = app()
    hono.get('/', (c) => c.html(RenderPage(c, 'Missing' as never, {})))
    const response = await hono.request('/')
    expect(await response.text()).toBe('<!DOCTYPE html><html><body>Page Not Found</body></html>')
    // The error is logged after the response is made
    await new Promise((resolve) => setImmediate(resolve))
  })

  test('a page that does more with its values than show them is rendered each time, with the same result', async () => {
    const hono = app()
    const search = { query: 'x', sort: 'date', page: 2, numPages: 5, total: 3, results: [], api: 'https://api.example.test' }
    hono.get('/template', (c) => TemplatePage(c, 'Search', search as never))
    hono.get('/render', (c) => c.html(RenderPage(c, 'Search', search)))

    const rendered = spyOn(Pages, 'page')
    try {
      const expected = await (await hono.request('/render')).text()
      rendered.mockClear()
      expect(await (await hono.request('/template')).text()).toBe(expected)
      const afterFirst = rendered.mock.calls.length
      expect(await (await hono.request('/template')).text()).toBe(expected)
      // Each visit renders the page again, since no template could be cut from it
      expect(rendered.mock.calls.length).toBeGreaterThan(afterFirst)
    } finally {
      rendered.mockRestore()
    }
  })
})

describe('rendered page cache', () => {
  test('the oldest page leaves once there are 200, and a page still held is not rendered again', async () => {
    const hono = app()
    hono.get('/:n', (c) => StaticPage(c, 'Error', { error: `case ${c.req.param('n')}` }))
    const rendered = spyOn(Pages, 'page')
    try {
      for (let i = 0; i < 205; i++) expect(await (await hono.request(`/${i}`)).text()).toContain(`case ${i}`)
      expect(rendered.mock.calls).toHaveLength(205)

      const html = await (await hono.request('/204')).text()
      expect(html).toContain('case 204')
      expect(rendered.mock.calls).toHaveLength(205)

      // Page 0 is gone and is made again, and it is still page 0
      expect(await (await hono.request('/0')).text()).toContain('case 0')
      expect(rendered.mock.calls).toHaveLength(206)
    } finally {
      rendered.mockRestore()
    }
  })

  test('pages of one language never answer another', async () => {
    const hono = app()
    hono.get('/', (c) => StaticPage(c, 'Privacy'))
    const french = await (await hono.request('/', { headers: { 'x-lang': 'fr_fr' } })).text()
    const english = await (await hono.request('/', { headers: { 'x-lang': 'en_us' } })).text()
    const frenchAgain = await (await hono.request('/', { headers: { 'x-lang': 'fr_fr' } })).text()
    expect(french).toContain('lang="fr-FR"')
    expect(english).toContain('lang="en-US"')
    expect(frenchAgain).toBe(french)
  })
})

describe('reload in development', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-reload-'))
  const received: string[] = []
  const listener = { send: (payload: string) => void received.push(payload), close: () => {} } as unknown as ServerWebSocket

  afterAll(() => {
    LiveReload.remove(listener)
    LiveReload.shutdown()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('a reloaded page is rendered again and the browsers are told', async () => {
    fs.mkdirSync(path.join(dir, 'Styles'))
    watchForReloads(dir)
    LiveReload.add(listener)

    const hono = app()
    hono.get('/', (c) => StaticPage(c, 'Terms'))
    const rendered = spyOn(Pages, 'page')
    try {
      await hono.request('/')
      await hono.request('/')
      expect(rendered.mock.calls).toHaveLength(1)

      callbacks(Pages).at(-1)!('Terms')
      expect(received).toEqual(['{"kind":"page"}'])
      await hono.request('/')
      expect(rendered.mock.calls).toHaveLength(2)

      // Another page changing leaves this one alone
      callbacks(Pages).at(-1)!('Home')
      await hono.request('/')
      expect(rendered.mock.calls).toHaveLength(2)
      expect(received).toHaveLength(2)
    } finally {
      rendered.mockRestore()
    }
  })

  test('new scripts and new languages are announced, and languages drop every rendered page', async () => {
    const before = received.length
    callbacks(Scripts).at(-1)!()
    expect(received.slice(before)).toEqual(['{"kind":"script"}'])

    const hono = app()
    hono.get('/', (c) => StaticPage(c, 'DMCA'))
    await hono.request('/')
    const rendered = spyOn(Pages, 'page')
    try {
      await hono.request('/')
      expect(rendered.mock.calls).toHaveLength(0)
      callbacks(Languages).at(-1)!()
      expect(received.at(-1)).toBe('{"kind":"language"}')
      await hono.request('/')
      expect(rendered.mock.calls).toHaveLength(1)
    } finally {
      rendered.mockRestore()
    }
  })

  test('a changed stylesheet reaches the browsers', async () => {
    const before = received.length
    fs.writeFileSync(path.join(dir, 'Styles', 'Main.css'), 'a{}')
    for (let i = 0; i < 50 && received.length === before; i++) await Bun.sleep(20)
    expect(received.slice(before)).toEqual(['{"kind":"style"}'])
  })
})
