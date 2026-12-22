import './env'
import { describe, expect, test } from 'bun:test'

import fs from 'fs'
import path from 'path'

import Languages, { matchLanguage, toLocaleTag } from '../Server/Modules/Language'
import Preferences from '../App/Components/Preferences'
import suggestStrings from '../App/Components/SuggestStrings'

const root = path.join(import.meta.dir, '..')
const languageDir = path.join(root, 'App', 'Languages')
const files = fs.readdirSync(languageDir).filter((file) => file.endsWith('.json'))
const load = (file: string) => JSON.parse(fs.readFileSync(path.join(languageDir, file), 'utf8')) as Record<string, unknown>
const english = load('en_us.json')
const sections = Object.entries(english).filter((entry): entry is [string, Record<string, string>] => typeof entry[1] === 'object')
const placeholders = (text: string) => (text.match(/\{[^}]*\}/g) ?? []).sort()

describe('language files', () => {
  test('there is English and at least one other language', () => {
    expect(files).toContain('en_us.json')
    expect(files.length).toBeGreaterThan(1)
  })

  test.each(files)('%s has the sections and keys of English, and nothing else', (file) => {
    const data = load(file)
    expect(typeof data['language']).toBe('string')
    expect(typeof data['symbol']).toBe('string')
    for (const [section, keys] of sections) {
      const mine = data[section] as Record<string, string> | undefined
      expect(mine, `${file} has no ${section}`).toBeDefined()
      expect(Object.keys(mine!).sort(), `${file} ${section}`).toEqual(Object.keys(keys).sort())
    }
    expect(Object.keys(data).sort()).toEqual(Object.keys(english).sort())
  })

  test.each(files)('%s keeps the placeholders of every English text and leaves none empty', (file) => {
    const data = load(file)
    for (const [section, keys] of sections) {
      const mine = data[section] as Record<string, string>
      for (const [key, text] of Object.entries(keys)) {
        expect(typeof mine[key], `${file} ${section} "${key}"`).toBe('string')
        expect(mine[key]!.trim(), `${file} ${section} "${key}" is empty`).not.toBe('')
        expect(placeholders(mine[key]!), `${file} ${section} "${key}"`).toEqual(placeholders(text))
        expect(placeholders(key), `English key ${key}`).toEqual(placeholders(text))
      }
    }
  })

  test.each(files)('%s names the GitHub link inside the invitation text, so the link is made', (file) => {
    const preferences = load(file)['Preferences'] as Record<string, string>
    expect(preferences['Open Pull Requests on GitHub to add your own language!']).toContain(preferences['GitHub']!)
  })

  test('every text a page asks for by key exists in the English file', () => {
    const pagesDir = path.join(root, 'App', 'Pages')
    for (const file of fs.readdirSync(pagesDir).filter((name) => name.endsWith('.tsx'))) {
      const page = file.replace(/\.tsx$/, '')
      const source = fs.readFileSync(path.join(pagesDir, file), 'utf8')
      const section = (english[page] ?? {}) as Record<string, string>
      for (const match of source.matchAll(/\bt\((['"`])((?:(?!\1).)*)\1\)/g)) {
        expect(section, `${file}: t(${match[0]})`).toHaveProperty([match[2]!])
      }
    }
  })

  test('the suggestion texts exist in every language', () => {
    const keys = Object.keys(JSON.parse(suggestStrings((_section, key) => key)))
    for (const file of files) {
      const suggest = load(file)['Suggest'] as Record<string, string>
      for (const key of keys) expect(suggest, `${file} Suggest "${key}"`).toHaveProperty([key])
    }
  })
})

describe('Languages', () => {
  test('a text is translated per page, and an unknown language, page or key gives the key back', () => {
    const fr = load('fr_fr.json')
    const [section, keys] = sections.find(([name, entries]) => name !== 'Preferences' && Object.keys(entries).length > 0)!
    const key = Object.keys(keys)[0]!
    const translated = (fr[section] as Record<string, string>)[key]!
    expect(Languages.translate('fr_fr', section, key)).toBe(translated)
    expect(Languages.translate('xx_xx', section, key)).toBe(key)
    expect(Languages.translate('fr_fr', 'Nope', key)).toBe(key)
    expect(Languages.translate('fr_fr', section, 'not a key')).toBe('not a key')
    // A page name that is a plain string in the file is no section
    expect(Languages.translate('fr_fr', 'language', key)).toBe(key)
  })

  test('getLanguage knows the loaded codes only', () => {
    expect(Languages.getLanguage('en_us')?.language).toBe('English (US)')
    expect(Languages.getLanguage('xx_xx')).toBeNull()
  })

  test('the available languages are the files, with name and symbol', () => {
    const available = Languages.getAvailableLanguages()
    expect(available.map((entry) => entry.code).sort()).toEqual(files.map((file) => file.replace('.json', '')).sort())
    expect(available.find((entry) => entry.code === 'ja_jp')).toEqual({ code: 'ja_jp', name: load('ja_jp.json')['language'] as string, symbol: load('ja_jp.json')['symbol'] as string })
  })

  test('the language cookie is read from anywhere in the header', () => {
    const read = Languages.getLanguageFromCookie
    expect(read(undefined)).toBe('en_us')
    expect(read('')).toBe('en_us')
    expect(read('theme=dark')).toBe('en_us')
    expect(read('language=fr_fr')).toBe('fr_fr')
    expect(read('theme=dark; language=ja_jp; blur=0')).toBe('ja_jp')
    expect(read('language= zh_tw ;x=1')).toBe('zh_tw')
    expect(read('language=')).toBe('en_us')
    expect(read('language=;theme=dark')).toBe('en_us')
  })

  test('Accept-Language picks the first language that is loaded, by exact code or base language', () => {
    const read = (header?: string) => Languages.getLanguageFromHeader(header)
    expect(read(undefined)).toBe('en_us')
    expect(read('')).toBe('en_us')
    expect(read('ja_jp')).toBe('ja_jp')
    expect(read('FR-fr,en;q=0.5')).toBe('fr_fr')
    expect(read('xx,ja-JP;q=0.8')).toBe('ja_jp')
    expect(read('de-DE,de;q=0.9')).toBe('en_us')
    expect(read('*')).toBe('en_us')
  })
})

describe('language tags', () => {
  test('a file code becomes a BCP 47 tag', () => {
    expect(toLocaleTag('zh_cn')).toBe('zh-CN')
    expect(toLocaleTag('en_us')).toBe('en-US')
    expect(toLocaleTag('JA_jp')).toBe('ja-JP')
    expect(toLocaleTag('eo')).toBe('eo')
  })

  test('a tag maps to a supported file, Chinese by script or region, and "in" is Indonesian', () => {
    const supported = ['en_us', 'zh_cn', 'zh_tw', 'id_id', 'ja_jp']
    expect(matchLanguage('zh-Hant-TW', supported)).toBe('zh_tw')
    expect(matchLanguage('zh-HK', supported)).toBe('zh_tw')
    expect(matchLanguage('zh-Hans', supported)).toBe('zh_cn')
    expect(matchLanguage('zh', supported)).toBe('zh_cn')
    expect(matchLanguage('in', supported)).toBe('id_id')
    expect(matchLanguage('ja', supported)).toBe('ja_jp')
    expect(matchLanguage('EN-gb', supported)).toBe('en_us')
    expect(matchLanguage('de-DE', supported)).toBe('de_de')
    expect(matchLanguage('zh-TW', ['en_us'])).toBe('zh_tw')
  })
})

describe('Preferences', () => {
  const tr = (_section: string, key: string) => key
  const text = (node: unknown) => String(node)
  const languages = [
    { code: 'en_us', name: 'English (US)', symbol: 'US', tag: 'en-US' },
    { code: 'ja_jp', name: 'Nihongo', symbol: 'JP', tag: 'ja-JP' }
  ]

  test('the current language is marked and every language is offered with its tag', () => {
    const html = text(Preferences({ tr, language: 'ja_jp', languages }))
    expect(html).toContain('data-code="en_us" data-current="false"')
    expect(html).toContain('data-code="ja_jp" data-current="true" aria-current="true"')
    expect(html).toContain('lang="ja-JP"')
    expect(html.match(/aria-current/g)).toHaveLength(1)
  })

  test('without a language list the menu is empty, and without a current language none is marked', () => {
    expect(text(Preferences({ tr }))).toContain('<div id="language_list"></div>')
    expect(text(Preferences({ tr, languages }))).not.toContain('aria-current')
  })

  test('the invitation links GitHub inside the translated sentence', () => {
    const html = text(Preferences({ tr }))
    expect(html).toContain('Open Pull Requests on <a href="https://github.com/nZip-Team/nZip" target="_blank" rel="noopener">GitHub</a> to add your own language!')
  })

  test('the image choices are shown, blurred and hidden, with blurred picked', () => {
    const html = text(Preferences({ tr }))
    expect(html).toContain('<legend>Images</legend>')
    expect(html).toContain('name="preference_images" value="shown"')
    expect(html).toContain('name="preference_images" value="hidden"')
    expect(html).toContain('value="blurred" checked=""')
    expect(html).not.toContain('value="shown" checked')
    expect(html).not.toContain('value="hidden" checked')
    expect(html).not.toContain('preference_blur')
  })

  test('the theme choices default to the system theme', () => {
    const html = text(Preferences({ tr }))
    expect(html).toContain('value="system" checked=""')
    expect(html).not.toContain('value="dark" checked')
    expect(html).not.toContain('value="light" checked')
  })
})
