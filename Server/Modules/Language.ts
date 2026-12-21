import fs, { existsSync, watch, type FSWatcher } from 'fs'
import path from 'path'
import type { MiddlewareHandler } from 'hono'
import { generateCookie, getCookie } from 'hono/cookie'
import { parseAccept } from 'hono/utils/accept'

import Log from '../Tools/Log'
import type { AppEnv } from '../Render'

export interface LanguageData {
  language: string
  symbol: string
  home: Record<string, string>
  download: Record<string, string>
  error: Record<string, string>
  terms: Record<string, string>
  privacy: Record<string, string>
}

/**
 * Languages class to manage and load language files dynamically.
 */
class Languages {
  private languageModules: Record<string, LanguageData>
  private cachedLanguages: Record<string, LanguageData | null>
  private filePath: string
  private watcher: FSWatcher | null = null
  private reloadCallbacks: Array<() => void> = []
  private menu: Array<{ code: string; name: string; symbol: string; tag: string }> | null = null

  /**
   * Creates an instance of Languages.
   */
  constructor() {
    this.languageModules = {}
    this.cachedLanguages = {}

    this.filePath = './App/Languages'

    this.getLanguage = this.getLanguage.bind(this)
    this.getLanguageFromCookie = this.getLanguageFromCookie.bind(this)

    this.loadLanguages()
    this.setupHotReload()
  }

  /**
   * Loads all language files from the specified directory.
   * If a language fails to load, it will use the cached version if available.
   */
  private loadLanguages(): void {
    Log.info('Loading languages...')

    const langDir = path.join(process.cwd(), this.filePath)
    if (!existsSync(langDir)) {
      Log.warn('Languages directory not found')
      return
    }

    this.menu = null
    const files = fs.readdirSync(langDir).filter((file) => file.endsWith('.json'))

    for (const file of files) {
      const langCode = file.replace('.json', '')
      try {
        const langPath = path.join(langDir, file)
        const data = JSON.parse(fs.readFileSync(langPath, 'utf-8'))
        this.languageModules[langCode] = data
        this.cachedLanguages[langCode] = data
        this.debug(`Loaded ${langCode} language`)
      } catch (error) {
        Log.error(`Failed to load ${langCode} language`, error)
        if (this.cachedLanguages[langCode]) {
          this.languageModules[langCode] = this.cachedLanguages[langCode] as LanguageData
          Log.info(`Using cached version of ${langCode} language`)
        }
      }
    }

    Log.success('All languages loaded successfully')
    this.debug(`Available languages: ${Object.keys(this.languageModules).join(', ')}`)
  }

  /**
   * Sets up a file watcher to enable hot reloading of language files during development.
   * Watches the Languages directory for changes and reloads the languages when a change is detected.
   */
  private setupHotReload(): void {
    if (process.env['NODE_ENV'] === 'development') {
      const langDir = path.join(process.cwd(), this.filePath)
      if (existsSync(langDir)) {
        this.watcher = watch(langDir, (eventType, filename) => {
          if (filename && filename.endsWith('.json') && (eventType === 'change' || eventType === 'rename')) {
            Log.info(`Language file changed: ${filename} - reloading...`)
            try {
              this.loadLanguages()
              Log.success('Languages reloaded successfully')
              for (const callback of this.reloadCallbacks) {
                try {
                  callback()
                } catch {
                  // A listener must never break the reload.
                }
              }
            } catch (error) {
              Log.error('Failed to reload languages:', error)
            }
          }
        })
        Log.info('Hot reloading enabled for language files')
      }
    }
  }

  /**
   * Retrieves a language by its code.
   * @param langCode The language code to retrieve (e.g., 'en_us', 'zh_tw').
   * @returns The requested language data or null if not found.
   */
  public getLanguage(langCode: string): LanguageData | null {
    return this.languageModules[langCode] || null
  }

  /**
   * Translate a key within a specific page to the specified language
   * @param langCode The language code to use for translation
   * @param page The page name (home, download, error, terms, privacy)
   * @param key The translation key (English text)
   * @returns The translated text, or the key itself if not found
   */
  public translate(langCode: string, page: string, key: string): string {
    const lang = this.getLanguage(langCode)
    if (!lang) return key
    const pageData = lang[page as keyof LanguageData] as Record<string, string> | undefined
    if (pageData && typeof pageData === 'object' && key in pageData) {
      return pageData[key]
    }
    return key
  }

  /**
   * Get language from cookie header
   * @param cookieHeader Cookie header string
   * @returns Language code (defaults to 'en_us')
   */
  public getLanguageFromCookie(cookieHeader: string | undefined): string {
    if (!cookieHeader) return 'en_us'

    const langIndex = cookieHeader.indexOf('language=')
    if (langIndex === -1) return 'en_us'

    const start = langIndex + 9 // length of 'language='
    const end = cookieHeader.indexOf(';', start)
    const lang = end === -1 ? cookieHeader.slice(start) : cookieHeader.slice(start, end)

    return lang.trim() || 'en_us'
  }

  /**
   * Get language from Accept-Language header
   * @param acceptLanguageHeader Accept-Language header string
   * @returns Language code (defaults to 'en_us')
   */
  public getLanguageFromHeader(acceptLanguageHeader: string | undefined): string {
    if (!acceptLanguageHeader) return 'en_us'

    const languages = acceptLanguageHeader.split(',')

    for (const lang of languages) {
      const normalized = lang.split(';')[0].trim().toLowerCase().replace('-', '_')

      if (this.languageModules[normalized]) {
        return normalized
      }

      const baseLang = normalized.split('_')[0]
      if (baseLang !== normalized && this.languageModules[baseLang]) {
        return baseLang
      }
    }

    return 'en_us'
  }

  /**
   * Returns a list of available language codes with their metadata.
   * @returns An array of language objects with code, name, and symbol.
   */
  public getAvailableLanguages(): Array<{ code: string; name: string; symbol: string }> {
    return Object.entries(this.languageModules).map(([code, data]) => ({
      code,
      name: data.language,
      symbol: data.symbol
    }))
  }

  /**
   * Available languages in menu order: English first, then by name.
   * @returns An array of language objects with code, name, symbol and BCP 47 tag.
   */
  public getLanguageMenu(): Array<{ code: string; name: string; symbol: string; tag: string }> {
    return (this.menu ??= this.getAvailableLanguages()
      .sort((a, b) => (a.code === 'en_us' ? -1 : b.code === 'en_us' ? 1 : a.name.localeCompare(b.name)))
      .map((lang) => ({ ...lang, tag: toLocaleTag(lang.code) })))
  }

  /**
   * Reloads all language files, useful for development to apply changes without restarting the server.
   */
  public reloadLanguages(): void {
    this.loadLanguages()
  }

  /**
   * Register a callback fired after the language files are reloaded.
   * @param callback Function called once the new translations are in place
   */
  public onReload(callback: () => void): void {
    this.reloadCallbacks.push(callback)
  }

  /**
   * Shuts down the language watcher if it exists.
   * This is useful to clean up resources when the server is shutting down.
   */
  public shutdown(): void {
    if (this.watcher) {
      this.watcher.close()
      this.watcher = null
      Log.info('Language watcher closed')
    }
  }

  /**
   * Debugging utility to log messages only in development mode.
   * @param message The message(s) to log.
   */
  private debug(...message: any[]): void {
    if (process.env['NODE_ENV'] === 'development') {
      Log.debug(...message)
    }
  }
}

/**
 * Turn a language file code into a BCP 47 tag ("zh_cn" → "zh-CN", "en_us" → "en-US")
 * @param code Language file code
 * @returns The tag for lang attributes and Intl
 */
export function toLocaleTag(code: string): string {
  const [language, region] = code.split('_')
  return region ? `${language.toLowerCase()}-${region.toUpperCase()}` : language.toLowerCase()
}

/**
 * Map a language tag to a language file ("ja" → ja_jp, "es-MX" → es_es, "zh-Hans" → zh_cn)
 * @param lang Language tag
 * @param supported Available language codes
 * @returns The matching code, or the normalized tag
 */
export function matchLanguage(lang: string, supported: string[]): string {
  const code = lang.toLowerCase().replace(/-/g, '_')
  if (supported.includes(code)) return code

  const [base, ...rest] = code.split('_')
  if (base === 'zh') {
    const traditional = rest.some((part) => ['tw', 'hk', 'mo', 'hant'].includes(part))
    const target = traditional ? 'zh_tw' : 'zh_cn'
    return supported.includes(target) ? target : code
  }

  const alias = base === 'in' ? 'id' : base
  return supported.find((candidate) => candidate.split('_')[0] === alias) ?? code
}

export interface LanguageDetectorOptions {
  supportedLanguages: string[]
  fallbackLanguage: string
  /** Query string parameter, cookie and header that carry the language */
  lookupQueryString: string
  lookupCookie: string
  lookupFromHeaderKey: string
  /** Turns a tag the visitor sent into a supported code (or something unsupported) */
  convertDetectedLanguage: (lang: string) => string
  cookieOptions: Parameters<typeof generateCookie>[2]
}

/**
 * Language middleware: `?lang=`, then the language cookie, then Accept-Language. Sets the language
 * on the context and refreshes the cookie when one of them named a supported language.
 * Same answers as Hono's languageDetector with these options, with the lookups remembered.
 */
export function languageDetector(options: LanguageDetectorOptions): MiddlewareHandler<AppEnv> {
  const supported = options.supportedLanguages
  const lowered = supported.map((code) => code.toLowerCase())
  const MEMO_MAX = 500
  // A visitor can send values of any length; longer ones are worked out each time instead of kept
  const MEMO_KEY_MAX = 256
  const tagMemo = new Map<string, string | null>()
  const headerMemo = new Map<string, string | null>()
  const cookies = new Map<string, string>()

  const remember = <V>(memo: Map<string, V>, key: string, value: V): V => {
    if (key.length > MEMO_KEY_MAX) return value
    if (memo.size >= MEMO_MAX) memo.clear()
    memo.set(key, value)
    return value
  }

  const normalize = (raw: string | undefined): string | null => {
    if (!raw) return null
    const known = tagMemo.get(raw)
    if (known !== undefined) return known

    let found: string | null = null
    try {
      const wanted = options.convertDetectedLanguage(raw.trim()).toLowerCase()
      const exact = lowered.indexOf(wanted)
      if (exact !== -1) {
        found = supported[exact]!
      } else {
        // A longer supported code that is a "-" prefix of the tag ("zh-hans" → "zh")
        let best = -1
        for (let i = 0; i < lowered.length; i++) {
          const candidate = lowered[i]!
          if (candidate.length < wanted.length && candidate.length > (best === -1 ? -1 : lowered[best]!.length) && wanted.startsWith(candidate) && wanted[candidate.length] === '-') best = i
        }
        if (best !== -1) found = supported[best]!
      }
    } catch {
      found = null
    }
    return remember(tagMemo, raw, found)
  }

  const fromHeader = (header: string | undefined): string | null => {
    if (!header) return null
    const known = headerMemo.get(header)
    if (known !== undefined) return known

    let found: string | null = null
    try {
      for (const { type, q } of parseAccept(header)) {
        if (q === 0) continue
        found = normalize(type)
        if (found) break
      }
    } catch {
      found = null
    }
    return remember(headerMemo, header, found)
  }

  return async (c, next) => {
    const detected = normalize(c.req.query(options.lookupQueryString)) ?? normalize(getCookie(c, options.lookupCookie)) ?? fromHeader(c.req.header(options.lookupFromHeaderKey))
    c.set('language', detected ?? options.fallbackLanguage)
    if (detected) {
      let cookie = cookies.get(detected)
      if (cookie === undefined) {
        cookie = generateCookie(options.lookupCookie, detected, options.cookieOptions)
        cookies.set(detected, cookie)
      }
      c.header('Set-Cookie', cookie, { append: true })
    }
    await next()
  }
}

export default new Languages()
export type { LanguageData as LanguageModule }
