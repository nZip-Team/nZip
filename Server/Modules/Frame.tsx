import type { PageModule } from './Pages'
import { LIVE_RELOAD_CLIENT } from './LiveReload'
import { toLocaleTag } from './Language'

import { readFileSync } from 'fs'
import path from 'path'

import Config from '../../Config'
import { PRECONNECT_ORIGINS } from '../Tools/Preconnect'

// Changes with the file, so CDN and browser caches never serve an old stylesheet
const STYLE_VERSION = Bun.hash(readFileSync(path.join(process.cwd(), 'App/Styles/Main.css'))).toString(36)

// Absolute URLs (canonical, og:url, og:image) only when HOST is a real public origin
const ORIGIN = /^https?:\/\/(localhost|127\.|\[::1\])/i.test(Config.httpHost) ? '' : Config.httpHost.replace(/\/+$/, '')

const THEME_COLORS = { dark: '#000000', light: '#ffffff' }

// Cookie preferences applied before paint (images-shown or images-hidden, forced theme); Server/Scripts/Shared/Preferences.ts keeps them in sync
// The images cookie falls back to the old blur cookie (0 was clear), as imagesMode() in Shared/Images.ts does
const PREFERENCES_SCRIPT = `(function(){var c=document.cookie,r=document.documentElement,i=c.match(/(?:^|;\\s*)images=(shown|blurred|hidden)(?:;|$)/),k=i?i[1]:/(?:^|;\\s*)blur=0(?:;|$)/.test(c)?'shown':'blurred';if(k!=='blurred')r.classList.add('images-'+k);var m=c.match(/(?:^|;\\s*)theme=(light|dark)(?:;|$)/);if(m){r.setAttribute('data-theme',m[1]);document.querySelectorAll('meta[name="theme-color"]').forEach(function(e){e.setAttribute('content',m[1]==='light'?'${THEME_COLORS.light}':'${THEME_COLORS.dark}')})}})()`

/** Escapes text and attribute values the way hono/jsx does */
export function escapeHTML(value: string): string {
  return Bun.escapeHTML(value).replaceAll('&#x27;', '&#39;')
}

/** Everything of the head that only depends on the language */
interface LanguageHead {
  /** From the doctype to the last preconnect link */
  start: string
  ogLocale: string
}

const languageHeads = new Map<string, LanguageHead>()

function languageHead(code: string): LanguageHead {
  let head = languageHeads.get(code)
  if (!head) {
    const tag = toLocaleTag(code)
    head = {
      start: `<!DOCTYPE html><html lang="${escapeHTML(tag)}" data-language="${escapeHTML(code)}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/>${PRECONNECT_ORIGINS.map((origin) => `<link rel="preconnect" href="${escapeHTML(origin)}"/>`).join('')}`,
      ogLocale: `<meta property="og:locale" content="${escapeHTML(tag.replace('-', '_'))}"/>`
    }
    languageHeads.set(code, head)
  }
  return head
}

const OPEN_GRAPH = `<meta property="og:type" content="website"/><meta property="og:site_name" content="nZip"/>`
const OG_IMAGE = ORIGIN ? `<meta property="og:image" content="${escapeHTML(`${ORIGIN}/Images/logo.png`)}"/>` : ''

// From the color scheme to the end of the head
const HEAD_END = `<meta name="twitter:card" content="summary"/><meta name="color-scheme" content="dark light"/>` + `<meta name="theme-color" content="${THEME_COLORS.dark}" media="(prefers-color-scheme: dark)"/>` + `<meta name="theme-color" content="${THEME_COLORS.light}" media="(prefers-color-scheme: light)"/>` + `<link rel="icon" href="/Images/icon.ico"/><link rel="apple-touch-icon" href="/Images/icon.png"/><link rel="manifest" href="/manifest.webmanifest"/>` + `<link rel="stylesheet" href="/Styles/Main.css?v=${escapeHTML(STYLE_VERSION)}"/>` + `<script>${PREFERENCES_SCRIPT}</script></head>`

// The pages leave covers and thumbnails at data-src, so one HTML serves every visitor; this sets src unless images are hidden
const IMAGES_SCRIPT = `<script>(function(){if(document.documentElement.classList.contains('images-hidden'))return;var a=document.querySelectorAll('img[data-src]');for(var i=0;i<a.length;i++)a[i].src=a[i].getAttribute('data-src')})()</script>`

const LIVE_RELOAD = Config.development ? `<script>${LIVE_RELOAD_CLIENT}</script>` : ''

/**
 * Frame that wraps around each page's content to provide a consistent HTML structure.
 * Written as strings: it runs for every page that is not served from a cache.
 * @param page The page object containing title, description, keywords, and content.
 * @param args Additional arguments, including optional analytics script URL.
 * @returns A complete HTML document as a string.
 */
export default (page: ReturnType<PageModule>, args: { analytics?: string | null; lang?: string }) => {
  const code = args.lang || 'en_us'
  const url = ORIGIN && page.path ? escapeHTML(ORIGIN + page.path) : ''
  const language = languageHead(code)

  const title = escapeHTML(page.title)
  const description = escapeHTML(page.description)

  let head =
    language.start +
    `<title>${title}</title><meta name="title" content="${title}"/><meta name="description" content="${description}"/>` +
    (page.keywords ? `<meta name="keywords" content="${escapeHTML(page.keywords)}"/>` : '') +
    (page.noindex ? `<meta name="robots" content="noindex"/>` : '') +
    (url ? `<link rel="canonical" href="${url}"/>` : '') +
    OPEN_GRAPH +
    `<meta property="og:title" content="${title}"/><meta property="og:description" content="${description}"/>` +
    language.ogLocale +
    (url ? `<meta property="og:url" content="${url}"/>` : '') +
    // Only ever the site logo, never a gallery cover
    OG_IMAGE +
    HEAD_END

  if (args.analytics) head = head.replace('</head>', () => args.analytics + '</head>')

  return `${head}<body${page.bodyClass ? ` class="${escapeHTML(page.bodyClass)}"` : ''}>${page.content}${IMAGES_SCRIPT}${LIVE_RELOAD}</body></html>`
}
