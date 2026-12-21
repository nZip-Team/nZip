import path from 'path'
import type { Context } from 'hono'
import { raw } from 'hono/html'

import Config from '../Config'

import Log from './Tools/Log'
import Pages, { type PageName } from './Modules/Pages'
import Languages from './Modules/Language'
import { escapeHTML } from './Modules/Frame'
import Scripts from './Modules/Scripts'
import LiveReload from './Modules/LiveReload'

export type AppEnv = { Variables: { language: string } }
export type AppContext = Context<AppEnv>

const analytics: string | null = Config.analytics || null

const CacheStore = new Map<string, string>()
const CACHE_MAX_SIZE = 200

// Pieces of a page that only depend on the language, as HTML; see RenderPage's memo()
const FragmentStore = new Map<string, string>()
const FRAGMENT_MAX_SIZE = 4000

const TemplateStore = new Map<string, Template | null>()
const TEMPLATE_MAX_SIZE = 200

/** Drops everything rendered from a page (or from every page) */
function dropRendered(pageName?: string): void {
  if (pageName === undefined) {
    CacheStore.clear()
    TemplateStore.clear()
  } else {
    for (const key of Array.from(CacheStore.keys())) {
      if (key.startsWith(`${pageName}:`)) CacheStore.delete(key)
    }
    for (const key of Array.from(TemplateStore.keys())) {
      if (key.startsWith(`${pageName}:`)) TemplateStore.delete(key)
    }
  }
  FragmentStore.clear()
  pageMemos = new WeakMap()
}

/** In development, drop rendered pages when their source changes */
export function watchForReloads(appDir: string): void {
  Pages.onReload((pageName) => {
    dropRendered(pageName)
    Log.info(`Cache cleared for page: ${pageName}`)
    LiveReload.broadcast('page')
  })
  // Pages name the scripts by their hash, and the rebuild deletes the old files
  Scripts.onReload(() => {
    dropRendered()
    LiveReload.broadcast('script')
  })
  Languages.onReload(() => {
    dropRendered()
    LiveReload.broadcast('language')
  })
  LiveReload.watchStyles(path.join(appDir, 'Styles'))
}

/**
 * Get language of the user from the context.
 * @param c Context containing request and response information
 * @returns Language code (defaults to 'en_us')
 */
export function getLang(c: AppContext): string {
  return c.get('language')
}

const argsKeys = new WeakMap<object, string>()

/**
 * Serve a page that only depends on its arguments and the language, rendered once
 * @param c Context containing request and response information
 * @param pagename The name of the page to serve
 * @param args Optional arguments to pass to the page; pass the same object each time to skip serializing it
 * @returns A Response object containing the cached page
 */
export function StaticPage(c: AppContext, pagename: PageName, args?: Record<string, unknown>): Response {
  const lang = getLang(c)
  let argsKey = ''
  if (args) {
    argsKey = argsKeys.get(args) ?? JSON.stringify(args)
    argsKeys.set(args, argsKey)
  }
  const cacheKey = `${pagename}:${lang}:${argsKey}`

  const cached = CacheStore.get(cacheKey)
  if (cached) return c.html(cached)

  const html = RenderPage(c, pagename, args)
  if (CacheStore.size >= CACHE_MAX_SIZE) {
    const oldestKey = CacheStore.keys().next().value
    if (oldestKey !== undefined) CacheStore.delete(oldestKey)
  }
  CacheStore.set(cacheKey, html)
  return c.html(html)
}

/**
 * Serve the HTML of a page
 * @param c Context containing request and response information
 * @param pagename The name of the page to render
 * @param args Optional arguments to pass to the page
 * @returns A Response object containing the rendered page
 */
export function Page(c: AppContext, pagename: PageName, args?: null | Record<string, unknown>): Response {
  return c.html(RenderPage(c, pagename, args))
}

/**
 * Render a page and return HTML string
 * @param c Context containing request and response information
 * @param pagename The page to render
 * @param args Optional arguments to pass to the page
 * @returns A string containing the rendered HTML of the page
 */
export function RenderPage(c: AppContext, pagename: PageName, args?: null | Record<string, unknown>): string {
  try {
    const lang = getLang(c)
    const Args = {
      ...args,
      t: (key: string) => Languages.translate(lang, pagename, key),
      tr: (section: string, key: string) => Languages.translate(lang, section, key),
      script: (name: string) => Scripts.getScript(name),
      memo: (key: string, build: () => { toString(): string }) => memoFragment(`${lang}\0${key}`, build)
    }

    return Pages.page(pagename, Args).render({ analytics, lang })
  } catch (error) {
    setImmediate(() => Log.error(error))
    return '<!DOCTYPE html><html><body>Page Not Found</body></html>'
  }
}

/** HTML a page builds the same way every time in one language (or for one key), built once */
function memoFragment(key: string, build: () => { toString(): string }): ReturnType<typeof raw> {
  let html = FragmentStore.get(key)
  if (html === undefined) {
    html = build().toString()
    if (FragmentStore.size >= FRAGMENT_MAX_SIZE) FragmentStore.clear()
    FragmentStore.set(key, html)
  }
  return raw(html)
}

let pageMemos = new WeakMap<object, Map<string, string>>()
// Of one page, a result that several languages ask for would otherwise stay in memory once per language
const PAGE_MEMO_LANGUAGES = 2

/**
 * Serve a page rendered from `source`: while the same object is around (a cached API answer), the
 * page of one language is rendered once
 * @param c Context containing request and response information
 * @param pagename The name of the page to render
 * @param args Makes the arguments to pass to the page; all of them follow from `source` and `variant`
 * @param source The data the page shows
 * @param variant What else the arguments depend on (the request's query)
 * @returns A Response object containing the rendered page
 */
export function PageFrom(c: AppContext, pagename: PageName, args: () => Record<string, unknown>, source: object, variant: string): Response {
  let renders = pageMemos.get(source)
  if (!renders) {
    renders = new Map()
    pageMemos.set(source, renders)
  }
  const key = `${pagename}:${getLang(c)}:${variant}`
  let html = renders.get(key)
  if (html === undefined) {
    html = RenderPage(c, pagename, args())
    if (renders.size >= PAGE_MEMO_LANGUAGES) renders.delete(renders.keys().next().value!)
    renders.set(key, html)
  }
  return c.html(html)
}

interface Template {
  /** Text between the slots; one more than `slots` */
  parts: string[]
  /** Which argument fills each gap */
  slots: string[]
}

export type TemplateValue = string | number | null | undefined

function fill(template: Template, values: Record<string, TemplateValue>): string {
  let html = template.parts[0]!
  for (let i = 0; i < template.slots.length; i++) html += escapeHTML(String(values[template.slots[i]!])) + template.parts[i + 1]!
  return html
}

// A value that no page text contains, so a page rendered with it can be cut at the values
const SLOT_MARK = `slot${crypto.randomUUID().replaceAll('-', '')}`

/**
 * Serve a page whose arguments only show up as text, attribute values and style values: it is
 * rendered once per language and shape of the arguments, and each visit fills in the values
 * @param c Context containing request and response information
 * @param pagename The name of the page to serve
 * @param args Arguments of the page. Truthy strings and numbers are the values filled in; any other
 *   value (missing, empty, 0) is part of the shape, so the page decides on it while rendering
 * @returns A Response object containing the page
 */
export function TemplatePage(c: AppContext, pagename: PageName, args: Record<string, TemplateValue>): Response {
  const lang = getLang(c)
  const names = Object.keys(args)
  const isSlot = (name: string) => (typeof args[name] === 'string' && args[name] !== '') || (typeof args[name] === 'number' && Number.isFinite(args[name]) && args[name] !== 0)

  const shape = names.map((name) => (isSlot(name) ? `${name}~${typeof args[name]}` : `${name}=${typeof args[name]}:${String(args[name])}`)).join(',')
  const key = `${pagename}:${lang}:${shape}`

  let template = TemplateStore.get(key)
  if (template === undefined) {
    template = buildTemplate(c, pagename, args, names.filter(isSlot))
    if (TemplateStore.size >= TEMPLATE_MAX_SIZE) TemplateStore.clear()
    TemplateStore.set(key, template)
  }

  return c.html(template ? fill(template, args) : RenderPage(c, pagename, args))
}

/** The page cut at its values, or null when the page does more with them than show them */
function buildTemplate(c: AppContext, pagename: PageName, args: Record<string, TemplateValue>, slotNames: string[]): Template | null {
  const marked: Record<string, TemplateValue> = { ...args }
  slotNames.forEach((name, i) => (marked[name] = `${SLOT_MARK}${i}x`))

  const pieces = RenderPage(c, pagename, marked).split(new RegExp(`${SLOT_MARK}(\\d+)x`))
  const template: Template = { parts: [], slots: [] }
  pieces.forEach((piece, i) => {
    if (i % 2 === 0) template.parts.push(piece)
    else template.slots.push(slotNames[Number(piece)]!)
  })

  // Values with every character that needs escaping must come out as a render with them does
  const probe: Record<string, TemplateValue> = { ...args }
  slotNames.forEach((name, i) => (probe[name] = typeof args[name] === 'number' ? 7 + i : `a&b<c>"d'e ${i} Ü`))
  if (fill(template, probe) === RenderPage(c, pagename, probe)) return template

  Log.warn(`Page ${pagename} does more with its arguments than show them; rendering it each time`)
  return null
}
