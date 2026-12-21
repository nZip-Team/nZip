import './env'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { languageDetector as honoDetector } from 'hono/language'

import Languages, { languageDetector, matchLanguage } from '../Server/Modules/Language'

const supported = ['en_us', 'es_es', 'fr_fr', 'id_id', 'ja_jp', 'zh_cn', 'zh_tw']

const options = {
  supportedLanguages: supported,
  fallbackLanguage: 'en_us',
  lookupQueryString: 'lang',
  lookupCookie: 'language',
  lookupFromHeaderKey: 'accept-language',
  convertDetectedLanguage: (lang: string) => matchLanguage(lang, supported),
  cookieOptions: { sameSite: 'Lax' as const, httpOnly: false, secure: false, maxAge: 365 * 24 * 60 * 60 }
}

function appWith(detector: ReturnType<typeof languageDetector>): Hono {
  const app = new Hono()
  app.use(detector)
  app.get('*', (c) => c.text(String(c.get('language' as never))))
  return app
}

// What the site used before: Hono's own detector with the same options
const reference = appWith(honoDetector({ ...options, order: ['querystring', 'cookie', 'header'], caches: ['cookie'] }) as ReturnType<typeof languageDetector>)
const detector = appWith(languageDetector(options))

const requests: Array<[string, Record<string, string>]> = [
  ['/', {}],
  ['/?lang=ja', {}],
  ['/?lang=ja_jp', {}],
  ['/?lang=JA-jp', {}],
  ['/?lang=zh-Hant', {}],
  ['/?lang=zh-TW', {}],
  ['/?lang=zh', {}],
  ['/?lang=es-MX', {}],
  ['/?lang=in', {}],
  ['/?lang=xx', {}],
  ['/?lang=', {}],
  ['/?lang=%20fr%20', {}],
  ['/?lang=fr+fr', {}],
  ['/?lang=ja&lang=fr', {}],
  ['/?other=1&lang=fr', {}],
  ['/?lang=ja', { Cookie: 'language=fr_fr' }],
  ['/', { Cookie: 'language=fr_fr' }],
  ['/', { Cookie: 'theme=dark; language=zh_tw; blur=0' }],
  ['/', { Cookie: 'xlanguage=fr_fr' }],
  ['/', { Cookie: 'language=' }],
  ['/', { Cookie: 'language=de_de' }],
  ['/', { Cookie: 'language=de_de', 'Accept-Language': 'ja' }],
  ['/', { Cookie: 'language=%66r_fr' }],
  ['/', { 'Accept-Language': 'ja,en;q=0.5' }],
  ['/', { 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8' }],
  ['/', { 'Accept-Language': 'de,fr;q=0.2,ja;q=0.9' }],
  ['/', { 'Accept-Language': 'en-US,en;q=0.9' }],
  ['/', { 'Accept-Language': 'zh-Hans-CN,zh;q=0.8' }],
  ['/', { 'Accept-Language': 'ja;q=0,fr;q=0.5' }],
  ['/', { 'Accept-Language': '*' }],
  ['/', { 'Accept-Language': 'de' }],
  ['/', { 'Accept-Language': ';;;,,,' }],
  ['/', { 'Accept-Language': 'ID-id' }]
]

describe('languageDetector', () => {
  test.each(requests)("%s %j gives the language and cookie Hono's detector does", async (path, headers) => {
    const expected = await reference.request(path, { headers })
    const actual = await detector.request(path, { headers })
    expect(await actual.text()).toBe(await expected.text())
    expect(actual.headers.getSetCookie()).toEqual(expected.headers.getSetCookie())
  })

  test('a repeated request gets the same answer', async () => {
    for (let i = 0; i < 3; i++) {
      const response = await detector.request('/', { headers: { 'Accept-Language': 'ja,en;q=0.5' } })
      expect(await response.text()).toBe('ja_jp')
      expect(response.headers.getSetCookie()).toEqual(['language=ja_jp; Max-Age=31536000; Path=/; SameSite=Lax'])
    }
  })

  test('no language named: the fallback and no cookie', async () => {
    const response = await detector.request('/')
    expect(await response.text()).toBe('en_us')
    expect(response.headers.getSetCookie()).toEqual([])
  })

  test('long values a visitor sends are worked out each time instead of kept', async () => {
    const long = `x-${'a'.repeat(400)}`
    let converted = 0
    const app = appWith(languageDetector({ ...options, convertDetectedLanguage: (lang) => (lang === long && converted++, matchLanguage(lang, supported)) }))
    for (let i = 0; i < 2; i++) {
      expect(await (await app.request(`/?lang=${long}`)).text()).toBe('en_us')
      expect(await (await app.request('/', { headers: { 'Accept-Language': `${long},ja;q=0.5` } })).text()).toBe('ja_jp')
    }
    expect(converted).toBe(4)
  })
})

describe('Languages', () => {
  test('the menu lists English first and is built once', () => {
    const menu = Languages.getLanguageMenu()
    expect(menu[0]?.code).toBe('en_us')
    expect(menu.map((entry) => entry.code).sort()).toEqual(
      Languages.getAvailableLanguages()
        .map((entry) => entry.code)
        .sort()
    )
    expect(Languages.getLanguageMenu()).toBe(menu)
  })
})
