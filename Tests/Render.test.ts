import './env'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'

import Frame from '../Server/Modules/Frame'
import Languages from '../Server/Modules/Language'
import Scripts from '../Server/Modules/Scripts'
import { PageFrom, RenderPage, StaticPage, TemplatePage, watchForReloads, type AppEnv } from '../Server/Render'

function app(): Hono<AppEnv> {
  const hono = new Hono<AppEnv>()
  hono.use(async (c, next) => {
    c.set('language', c.req.header('x-lang') ?? 'en_us')
    await next()
  })
  return hono
}

const LANGUAGES = ['en_us', 'ja_jp', 'zh_tw']
const WEIRD = `a&b<c>"d'e ✓ Ü </head> $& $1`

const downloads: Array<Record<string, string | number | null | undefined>> = [
  { id: '386808', title: 'Some title', cover: 'https://i.example.test/galleries/1/cover.webp', coverWidth: 350, coverHeight: 500, pages: 20 },
  { id: '1', title: WEIRD, cover: 'https://i.example.test/c"d.jpg?a=1&b=2', coverWidth: 3, coverHeight: 4, pages: 5 },
  { id: '12', title: null, cover: 'https://i.example.test/c.jpg', coverWidth: undefined, coverHeight: undefined, pages: undefined },
  { id: '13', title: '', cover: 'https://i.example.test/c.jpg', coverWidth: 350, coverHeight: undefined, pages: 0 },
  { id: '14', title: 'Half', cover: 'https://i.example.test/c.jpg', coverWidth: undefined, coverHeight: 500, pages: 1 }
]

describe('TemplatePage', () => {
  test.each(LANGUAGES)('a Download page in %s is what rendering it gives', async (lang) => {
    const hono = app()
    hono.get('/template', (c) => TemplatePage(c, 'Download', downloads[Number(c.req.query('case'))]!))
    hono.get('/render', (c) => c.html(RenderPage(c, 'Download', downloads[Number(c.req.query('case'))]!)))

    for (let i = 0; i < downloads.length; i++) {
      // The second round is served from the template
      for (let round = 0; round < 2; round++) {
        const template = await hono.request(`/template?case=${i}`, { headers: { 'x-lang': lang } })
        const rendered = await hono.request(`/render?case=${i}`, { headers: { 'x-lang': lang } })
        expect(template.headers.get('content-type')).toBe(rendered.headers.get('content-type'))
        expect(await template.text()).toBe(await rendered.text())
      }
    }
  })

  test('different values of one shape reuse the page and are escaped', async () => {
    const hono = app()
    hono.get('/', (c) => TemplatePage(c, 'Download', { id: c.req.query('id')!, title: c.req.query('title')!, cover: 'https://i.example.test/c.jpg', coverWidth: 350, coverHeight: 500, pages: 20 }))

    const html = await (await hono.request(`/?id=77&title=${encodeURIComponent('<b>x</b> & "y"')}`)).text()
    expect(html).toContain('data-title="&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;"')
    expect(html).toContain('data-id="77"')
    expect(html).not.toContain('<b>x</b>')
  })

  test('the cover is left at data-src, so a page with hidden images requests nothing', async () => {
    const hono = app()
    hono.get('/', (c) => TemplatePage(c, 'Download', downloads[0]!))
    const html = await (await hono.request('/')).text()
    const cover = html.match(/<img id="image-cover"[^>]*>/)![0]
    expect(cover).toContain('data-src="https://i.example.test/galleries/1/cover.webp"')
    expect(cover).not.toMatch(/ssrc=/)
    expect(cover).toContain('fetchpriority="high"')
    expect(html).not.toContain('rel="preload"')
  })

  test('the status set before it stays', async () => {
    const hono = app()
    hono.get('/', (c) => {
      c.status(404)
      return TemplatePage(c, 'Download', downloads[0]!)
    })
    expect((await hono.request('/')).status).toBe(404)
  })
})

describe('StaticPage', () => {
  test('an error page keeps its status and text from the first visit on', async () => {
    const hono = app()
    const args = { error: 'Gone <a href="/">home</a>' }
    hono.get('/', (c) => {
      c.status(404)
      return StaticPage(c, 'Error', args)
    })

    const first = await hono.request('/')
    const second = await hono.request('/')
    expect(first.status).toBe(404)
    expect(second.status).toBe(404)
    const html = await first.text()
    expect(html).toContain('Gone <a href="/">home</a>')
    expect(await second.text()).toBe(html)
  })

  test('each language has its own page', async () => {
    const hono = app()
    hono.get('/', (c) => StaticPage(c, 'Terms'))
    const english = await (await hono.request('/', { headers: { 'x-lang': 'en_us' } })).text()
    const japanese = await (await hono.request('/', { headers: { 'x-lang': 'ja_jp' } })).text()
    expect(english).not.toBe(japanese)
    expect(japanese).toContain('lang="ja-JP"')
  })
})

describe('PageFrom', () => {
  test('a page is made once per language while the data object is the same', async () => {
    const hono = app()
    const data = {}
    let made = 0
    const args = () => (made++, { query: 'q', sort: 'date', page: 1, numPages: 0, total: 0, results: [], api: 'https://api.example.test' })
    hono.get('/', (c) => PageFrom(c, 'Search', args, data, 'q'))
    const get = async (lang: string) => (await hono.request('/', { headers: { 'x-lang': lang } })).text()

    const english = await get('en_us')
    expect(await get('en_us')).toBe(english)
    expect(made).toBe(1)

    await get('ja_jp')
    expect(made).toBe(2)
    await get('en_us')
    expect(made).toBe(2)

    // Two languages are kept per data object
    await get('zh_tw')
    expect(made).toBe(3)
    await get('en_us')
    expect(made).toBe(4)
  })

  test('other data is rendered anew', async () => {
    const hono = app()
    let made = 0
    hono.get('/', (c) => PageFrom(c, 'Search', () => (made++, { query: 'q', sort: 'date', page: 1, numPages: 0, total: 0, results: [], api: 'x' }), {}, 'q'))
    await hono.request('/')
    await hono.request('/')
    expect(made).toBe(2)
  })

  test('the Search page with results is what plain rendering gives', async () => {
    const results = Array.from({ length: 3 }, (_, i) => ({ id: 100 + i, title: `Title <${i}> & "co"`, thumbnail: `https://i.example.test/t${i}.webp`, width: 250, height: 350, pages: 10 + i }))
    const args = { query: 'a&b', sort: 'popular', page: 2, numPages: 9, total: 1234567, results, api: 'https://api.example.test' }
    const hono = app()
    hono.get('/from', (c) => PageFrom(c, 'Search', () => args, {}, 'x'))
    hono.get('/render', (c) => c.html(RenderPage(c, 'Search', args)))

    for (const lang of LANGUAGES) {
      const expected = await (await hono.request('/render', { headers: { 'x-lang': lang } })).text()
      // Pieces built the first time are reused the second
      expect(await (await hono.request('/from', { headers: { 'x-lang': lang } })).text()).toBe(expected)
      expect(await (await hono.request('/from', { headers: { 'x-lang': lang } })).text()).toBe(expected)
    }
  })
})

describe('development reloads', () => {
  type Reloadable = { reloadCallbacks: Array<() => void> }
  const reload = (module: unknown) => (module as Reloadable).reloadCallbacks.forEach((callback) => callback())

  test('a rebuilt bundle or reloaded languages drop the pages rendered before', async () => {
    watchForReloads('/nonexistent-nzip-app')
    const scripts = Scripts as unknown as { manifest: Record<string, string> }
    const manifest = scripts.manifest
    const hono = app()
    let error = 'first'
    const data = {}
    hono.get('/download', (c) => TemplatePage(c, 'Download', downloads[0]!))
    hono.get('/error', (c) => PageFrom(c, 'Error', () => ({ error }), data, ''))
    // A language the other tests leave alone, so nothing is rendered yet
    const get = async (path: string) => (await hono.request(path, { headers: { 'x-lang': 'id_id' } })).text()

    try {
      scripts.manifest = { ...manifest, Download: 'Download-before.js' }
      expect(await get('/download')).toContain('src="/Scripts/Download-before.js"')
      scripts.manifest = { ...manifest, Download: 'Download-after.js' }
      reload(Scripts)
      expect(await get('/download')).toContain('src="/Scripts/Download-after.js"')

      expect(await get('/error')).toContain('first')
      error = 'second'
      reload(Languages)
      expect(await get('/error')).toContain('second')
    } finally {
      scripts.manifest = manifest
    }
  })
})

describe('Frame', () => {
  const page = (overrides: Record<string, unknown> = {}) => ({ title: 'T <1>', description: 'D & "d"', content: '<main>x</main>', ...overrides }) as unknown as Parameters<typeof Frame>[0]

  test('the document names its language and escapes what comes from the page', () => {
    const html = Frame(page(), { lang: 'zh_tw' })
    expect(html.startsWith('<!DOCTYPE html><html lang="zh-TW" data-language="zh_tw"><head>')).toBe(true)
    expect(html).toContain('<title>T &lt;1&gt;</title>')
    expect(html).toContain('<meta name="description" content="D &amp; &quot;d&quot;"/>')
    expect(html).toContain('<meta property="og:locale" content="zh_TW"/>')
    expect(html).toContain('<main>x</main><script>')
    expect(html.endsWith('</script></body></html>')).toBe(true)
  })

  test('keywords, noindex and the body class show only when the page has them', () => {
    const plain = Frame(page(), {})
    expect(plain).not.toContain('name="keywords"')
    expect(plain).not.toContain('noindex')
    expect(plain).toContain('<body>')

    const full = Frame(page({ keywords: 'a, b', noindex: true, bodyClass: 'page-center' }), {})
    expect(full).toContain('<meta name="keywords" content="a, b"/>')
    expect(full).toContain('<meta name="robots" content="noindex"/>')
    expect(full).toContain('<body class="page-center">')
  })

  /** Runs the inline scripts of a page against a cookie string and two lazy images, standing in for the DOM */
  function runScripts(html: string, cookie: string): { classes: string[]; sources: string[] } {
    const classes: string[] = []
    const images = [
      { src: '', data: 'a.jpg' },
      { src: '', data: 'b.jpg' }
    ].map((img) => Object.assign(img, { getAttribute: () => img.data }))
    const document = {
      cookie,
      documentElement: { classList: { add: (name: string) => classes.push(name), contains: (name: string) => classes.includes(name) }, setAttribute: () => {} },
      querySelectorAll: (selector: string) => (selector === 'img[data-src]' ? images : [])
    }
    for (const match of html.matchAll(/<script>([^]*?)<\/script>/g)) new Function('document', match[1]!)(document)
    return { classes, sources: images.map((img) => img.src) }
  }

  test.each([
    ['', [], ['a.jpg', 'b.jpg']],
    ['theme=dark', [], ['a.jpg', 'b.jpg']],
    ['images=blurred', [], ['a.jpg', 'b.jpg']],
    ['images=shown', ['images-shown'], ['a.jpg', 'b.jpg']],
    ['images=hidden', ['images-hidden'], ['', '']],
    ['images=other', [], ['a.jpg', 'b.jpg']],
    // The old blur cookie counts until images is written
    ['blur=0', ['images-shown'], ['a.jpg', 'b.jpg']],
    ['blur=1', [], ['a.jpg', 'b.jpg']],
    ['theme=dark; blur=0', ['images-shown'], ['a.jpg', 'b.jpg']],
    ['blur=0; images=hidden', ['images-hidden'], ['', '']],
    ['blur=1; images=shown', ['images-shown'], ['a.jpg', 'b.jpg']]
  ])('the cookies "%s" give the classes %j before paint and the sources %j after the page', (cookie, classes, sources) => {
    expect(runScripts(Frame(page(), {}), cookie)).toEqual({ classes, sources })
  })

  test('analytics go at the end of the head, as written', () => {
    const html = Frame(page(), { analytics: '<script>track("$&")</script>' })
    expect(html).toContain('</script><script>track("$&")</script></head><body>')
  })
})
