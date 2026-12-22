import './env'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { Hono } from 'hono'

import fs from 'fs'
import os from 'os'
import path from 'path'

import type { AppEnv } from '../Server/Render'
import type nh from '../Server/Tools/nh'
import registerPages from '../Server/Routes/Pages'
import Log from '../Server/Tools/Log'

interface Gallery {
  error?: boolean
  title: { english: string; japanese: string; pretty: string }
  pages: { path: string; width?: number; height?: number }[]
  num_pages?: number
}

const gallery = (over: Partial<Gallery> = {}): Gallery => ({ title: { english: 'English', japanese: 'Japanese', pretty: 'Pretty' }, pages: [{ path: 'galleries/1/1.jpg', width: 300, height: 400 }], num_pages: 20, ...over })

let lookup: (id: string) => Promise<Gallery>
const asked: string[] = []
const fake = {
  get: async (id: string) => {
    asked.push(id)
    return lookup(id)
  }
} as unknown as nh

const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-pages-'))

function build(language = 'en_us') {
  const hono = new Hono<AppEnv>()
  hono.use(async (c, next) => {
    c.set('language', language)
    await next()
  })
  registerPages(hono, { nh: fake, appDir })
  return hono
}

afterAll(() => {
  fs.rmSync(appDir, { recursive: true, force: true })
})

const hono = build()
const titleOf = (html: string) => /<title>([^<]*)<\/title>/.exec(html)?.[1]
const attr = (html: string, name: string) => new RegExp(`<main [^>]*${name}="([^"]*)"`).exec(html)?.[1]

describe('static pages', () => {
  test('every page answers with HTML, and the home page is served on both paths', async () => {
    for (const route of ['/', '/home', '/terms', '/privacy', '/dmca']) {
      const response = await hono.request(route)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(await response.text()).toStartWith('<!DOCTYPE html>')
    }
    expect(await (await hono.request('/')).text()).toBe(await (await hono.request('/home')).text())
  })

  test('the page follows the language of the request', async () => {
    const french = build('fr_fr')
    const html = await (await french.request('/terms')).text()
    expect(html).toContain('<html lang="fr-FR" data-language="fr_fr">')
    expect(await (await hono.request('/terms')).text()).toContain('<html lang="en-US" data-language="en_us">')
  })

  test('/error is a 404 page, and the favicon moves to the icon', async () => {
    const error = await hono.request('/error')
    expect(error.status).toBe(404)
    expect(await error.text()).toContain('good stuff')
    const icon = await hono.request('/favicon.ico')
    expect(icon.status).toBe(302)
    expect(icon.headers.get('location')).toBe('/Images/icon.ico')
  })

  test('/Languages lists the languages with their codes', async () => {
    const response = await hono.request('/Languages')
    expect(response.status).toBe(200)
    const body = (await response.json()) as unknown
    expect(JSON.stringify(body)).toContain('en_us')
  })
})

describe('app files', () => {
  test('robots.txt falls back to disallowing everything', async () => {
    const response = await hono.request('/robots.txt')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(await response.text()).toBe('User-agent: *\nDisallow: /')
  })

  test('robots.txt and the manifest come from the app directory when present', async () => {
    fs.writeFileSync(path.join(appDir, 'robots.txt'), 'User-agent: *\nAllow: /\n')
    fs.writeFileSync(path.join(appDir, 'manifest.webmanifest'), '{"name":"nZip"}')
    const robots = await hono.request('/robots.txt')
    expect(await robots.text()).toBe('User-agent: *\nAllow: /\n')

    const manifest = await hono.request('/manifest.webmanifest')
    expect(manifest.status).toBe(200)
    expect(manifest.headers.get('content-type')).toBe('application/manifest+json')
    expect(manifest.headers.get('cache-control')).toBe('public, max-age=86400')
    expect(await manifest.json()).toEqual({ name: 'nZip' })
  })

  test('a missing manifest is a 404', async () => {
    fs.rmSync(path.join(appDir, 'manifest.webmanifest'), { force: true })
    expect((await hono.request('/manifest.webmanifest')).status).toBe(404)
  })
})

describe('gallery pages', () => {
  test('the page shows the gallery asked for, and one gallery never gets the page of another', async () => {
    lookup = async (id) => gallery({ title: { english: `Gallery ${id}`, japanese: '', pretty: '' }, pages: [{ path: `galleries/${id}/1.jpg`, width: 300, height: 400 }], num_pages: Number(id) })
    const [a, b] = await Promise.all([hono.request('/g/501'), hono.request('/g/502')])
    const [htmlA, htmlB] = [await a.text(), await b.text()]
    expect(titleOf(htmlA)).toBe('nZip | 501')
    expect(titleOf(htmlB)).toBe('nZip | 502')
    expect(attr(htmlA, 'data-id')).toBe('501')
    expect(attr(htmlB, 'data-id')).toBe('502')
    expect(attr(htmlA, 'data-title')).toBe('Gallery 501')
    expect(attr(htmlB, 'data-pages')).toBe('502')
    expect(htmlA).toContain('src="https://images.example.test/galleries/501/1.jpg"')
    expect(htmlB).toContain('src="https://images.example.test/galleries/502/1.jpg"')
    expect(htmlA).not.toContain('Gallery 502')
  })

  test('a title with markup is escaped everywhere it appears', async () => {
    lookup = async () => gallery({ title: { english: '<script>alert(1)</script> "q" & \'s\'', japanese: '', pretty: '' } })
    const html = await (await hono.request('/g/511')).text()
    expect(html).not.toContain('<script>alert(1)')
    expect(attr(html, 'data-title')).toBe('&lt;script&gt;alert(1)&lt;/script&gt; &quot;q&quot; &amp; &#39;s&#39;')
    expect(html).toContain('<h1 class="text title download-title">&lt;script&gt;alert(1)&lt;/script&gt; &quot;q&quot; &amp; &#39;s&#39;</h1>')
  })

  test('the title falls back from English to Japanese to the pretty title to the ID', async () => {
    const titles: Array<[Gallery['title'], string]> = [
      [{ english: '', japanese: 'Japanese only', pretty: 'Pretty' }, 'Japanese only'],
      [{ english: '', japanese: '', pretty: 'Pretty only' }, 'Pretty only'],
      [{ english: '', japanese: '', pretty: '' }, '521']
    ]
    for (const [title, expected] of titles) {
      lookup = async () => gallery({ title })
      expect(attr(await (await hono.request('/g/521')).text(), 'data-title')).toBe(expected)
    }
  })

  test('the page count falls back to the pages listed, and a gallery without sizes still renders', async () => {
    lookup = async () => gallery({ num_pages: 0, pages: [{ path: 'a.jpg' }, { path: 'b.jpg' }, { path: 'c.jpg' }] })
    const html = await (await hono.request('/g/531')).text()
    expect(attr(html, 'data-pages')).toBe('3')
    expect(html).toContain('src="https://images.example.test/a.jpg"')
    expect(html).not.toContain('aspect-ratio')
  })

  test('the cover box takes its ratio from the first page size', async () => {
    lookup = async () => gallery({ pages: [{ path: 'a.jpg', width: 700, height: 500 }] })
    const html = await (await hono.request('/g/532')).text()
    expect(html).toContain('style="--cover-ratio:calc(700 / 500)"')
  })

  test('the gallery page is filled from a template, not rendered per visit', async () => {
    const warn = spyOn(Log, 'warn').mockImplementation(() => {})
    try {
      for (const id of [533, 534]) {
        lookup = async () => gallery({ pages: [{ path: `${id}.jpg`, width: 600 + id, height: 900 }] })
        const html = await (await hono.request(`/g/${id}`)).text()
        expect(html).toContain(`--cover-ratio:calc(${600 + id} / 900)`)
      }
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('rendering it each time'))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  test('sizes that are not finite numbers are left out of the layout', async () => {
    lookup = async () => gallery({ pages: [{ path: 'a.jpg', width: Number.NaN, height: '400' as unknown as number }] })
    const html = await (await hono.request('/g/541')).text()
    expect(html).not.toContain('aspect-ratio')
    expect(html).not.toContain('NaN')
  })

  test('a cover with a nonpositive dimension uses the stylesheet fallback', async () => {
    lookup = async () => gallery({ pages: [{ path: 'a.jpg', width: -10, height: 400 }] })
    const html = await (await hono.request('/g/542')).text()
    expect(html).toContain('class="page-center download-page"')
    expect(html).not.toContain('width="-10"')
    expect(html).not.toContain('aspect-ratio')
  })

  test('an unknown gallery is a 404 page', async () => {
    lookup = async () => ({ error: true }) as unknown as Gallery
    const response = await hono.request('/g/551')
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('We cannot find this doujinshi')
  })

  test('lookup errors: not found is 404, anything else on the upstream is 502, a non-Error is 500', async () => {
    for (const message of ['upstream answered status: 404', 'Not Found', 'gallery does not exist']) {
      lookup = async () => {
        throw new Error(message)
      }
      const response = await hono.request('/g/561')
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('We cannot find this doujinshi')
    }

    lookup = async () => {
      throw new Error('connect ECONNREFUSED')
    }
    const down = await hono.request('/g/561')
    expect(down.status).toBe(502)
    expect(await down.text()).toContain('Something went wrong while fetching')

    lookup = async () => {
      throw 'plain string'
    }
    const odd = await hono.request('/g/561')
    expect(odd.status).toBe(500)
    expect(await odd.text()).toContain('An unexpected error occurred')
  })

  test('the lookup gets the canonical ID', async () => {
    lookup = async () => gallery()
    asked.length = 0
    await hono.request('/g/571')
    expect(asked).toEqual(['571'])
  })
})

describe('gallery sub-paths', () => {
  test('anything under a gallery goes back to the gallery', async () => {
    for (const [from, to] of [
      ['/g/228922/', '/g/228922'],
      ['/g/228922/x', '/g/228922'],
      ['/g/228922/a/b/c', '/g/228922'],
      ['/g/0012/x', '/g/12']
    ] as const) {
      const response = await hono.request(from)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(to)
    }
  })

  test('a sub-path of something that is not a gallery is a 404', async () => {
    for (const path of ['/g/abc/x', '/g/0/x', '/g/1e3/x', '/g/123456789/x']) {
      const response = await hono.request(path)
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('not a Number')
    }
  })

  test('the largest ID is a gallery and one digit more is not', async () => {
    lookup = async () => gallery()
    expect((await hono.request('/g/99999999')).status).toBe(200)
    expect((await hono.request('/g/100000000')).status).toBe(404)
  })
})
