import './env'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'

import { BACK_SCRIPT } from '../App/Components/BackScript'
import { HISTORY_SCRIPT } from '../App/Components/HistoryScript'
import { Page, type AppEnv } from '../Server/Render'
import { buildContentSecurityPolicy } from '../Server/Tools/SecurityHeaders'

async function html(pagename: Parameters<typeof Page>[1], args: Record<string, unknown> = {}): Promise<string> {
  const app = new Hono<AppEnv>()
  app.use(async (c, next) => {
    c.set('language', 'en_us')
    await next()
  })
  app.get('/', (c) => Page(c, pagename, args))
  return (await app.request('/')).text()
}

/** What a browser runs in a page, with just enough of the DOM */
function run(code: string, env: { storage?: string | null; referrer?: string; length?: number }) {
  const make = (tag: string) => ({
    tag,
    className: '',
    textContent: '',
    href: '',
    title: '',
    children: [] as unknown[],
    append(...nodes: unknown[]) {
      this.children.push(...nodes)
    }
  })
  const section = { hidden: true }
  const listNode = make('ul')
  const links: Array<{ listeners: Record<string, (event: { preventDefault(): void }) => void> }> = [{ listeners: {} }]
  let back = 0
  const document = {
    referrer: env.referrer ?? '',
    documentElement: { lang: 'en-US' },
    getElementById: (id: string) => (id === 'history' ? section : listNode),
    createElement: make,
    querySelectorAll: () => ({ forEach: (fn: (link: { addEventListener(name: string, handler: (event: { preventDefault(): void }) => void): void }) => void) => links.forEach((link) => fn({ addEventListener: (name, handler) => void (link.listeners[name] = handler) })) })
  }
  const localStorage = { getItem: () => env.storage ?? null }
  new Function('document', 'localStorage', 'location', 'history', 'Intl', code)(document, localStorage, { origin: 'https://nzip.test' }, { length: env.length ?? 2, back: () => void back++ }, Intl)
  return { section, listNode, links, backs: () => back }
}

describe('inline history script', () => {
  const entry = { id: '123', title: 'A title', format: 'cbz', date: Date.UTC(2026, 0, 5) }

  test('shows the section and the saved entries', () => {
    const { section, listNode } = run(HISTORY_SCRIPT, { storage: JSON.stringify([entry, { id: 5 }]) })
    expect(section.hidden).toBe(false)
    expect(listNode.children).toHaveLength(1)
    const item = listNode.children[0] as { className: string; children: Array<{ className: string; href: string; title: string; textContent: string }> }
    expect(item.className).toBe('history-item')
    expect(item.children[0]).toMatchObject({ className: 'text', href: '/g/123', title: 'A title', textContent: 'A title' })
    expect(item.children[1]).toMatchObject({ className: 'history-meta', textContent: `123 · CBZ · ${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(entry.date)}` })
  })

  test.each([null, '[]', '{}', 'not json', JSON.stringify([{ id: 1 }])])('keeps the section hidden for %p', (storage) => {
    const { section, listNode } = run(HISTORY_SCRIPT, { storage })
    expect(section.hidden).toBe(true)
    expect(listNode.children).toHaveLength(0)
  })

  test('is placed right after the history section of the home page', async () => {
    const page = await html('Home', { version: '1.0.0', api: 'https://api.example.test' })
    const section = page.indexOf('id="history"')
    expect(page.indexOf('<script>(function(){try{var h=JSON.parse', section)).toBeGreaterThan(section)
    expect(page.indexOf('</section><script>')).toBeGreaterThan(section)
  })
})

describe('inline back script', () => {
  test('goes back after a page of this site', () => {
    const { links, backs } = run(BACK_SCRIPT, { referrer: 'https://nzip.test/terms' })
    let prevented = false
    links[0]!.listeners['click']!({ preventDefault: () => void (prevented = true) })
    expect(prevented).toBe(true)
    expect(backs()).toBe(1)
  })

  test.each([{ referrer: '' }, { referrer: 'https://other.test/' }, { referrer: 'nonsense' }, { referrer: 'https://nzip.test/', length: 1 }])('leaves the link alone for %p', (env) => {
    expect(run(BACK_SCRIPT, env).links[0]!.listeners).toEqual({})
  })

  test.each(['Terms', 'Privacy', 'DMCA', 'Error'] as const)('%s carries it inline and loads no script', async (pagename) => {
    const page = await html(pagename, { error: 'x' })
    expect(page).toContain(`<script>${BACK_SCRIPT}</script>`)
    expect(page).not.toContain('/Scripts/Back')
  })
})

describe('Content-Security-Policy', () => {
  test('the derived policy allows inline scripts', () => {
    const policy = buildContentSecurityPolicy({ apiHost: 'https://api.example.test', imageHost: 'https://images.example.test', analytics: '', override: '' })!('nzip.test')
    expect(policy).toMatch(/script-src [^;]*'unsafe-inline'/)
  })
})
