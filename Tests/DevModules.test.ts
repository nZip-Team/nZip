import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ServerWebSocket } from 'bun'

import LiveReload, { LIVE_RELOAD_CLIENT } from '../Server/Modules/LiveReload'

const modules = path.join(import.meta.dir, '..', 'Server', 'Modules')
let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-dev-'))
})

afterAll(() => {
  LiveReload.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
})

const socket = (send: (payload: string) => void = () => {}) => {
  const closed: Array<[number | undefined, string | undefined]> = []
  const fake = { send, close: (code?: number, reason?: string) => void closed.push([code, reason]) } as unknown as ServerWebSocket
  return { fake, closed }
}

describe('LiveReload', () => {
  test('every connected browser is told what changed, and a socket that fails is dropped', () => {
    const received: string[] = []
    const good = socket((payload) => void received.push(payload))
    const bad = socket(() => {
      throw new Error('closed')
    })
    LiveReload.add(good.fake)
    LiveReload.add(bad.fake)
    try {
      LiveReload.broadcast('page')
      LiveReload.broadcast('script')
      expect(received).toEqual(['{"kind":"page"}', '{"kind":"script"}'])
    } finally {
      LiveReload.remove(good.fake)
      LiveReload.remove(bad.fake)
    }
    LiveReload.broadcast('language')
    expect(received).toHaveLength(2)
  })

  test('a removed socket hears nothing', () => {
    const received: string[] = []
    const one = socket((payload) => void received.push(payload))
    LiveReload.add(one.fake)
    LiveReload.remove(one.fake)
    LiveReload.broadcast('style')
    expect(received).toEqual([])
  })

  test('a changed stylesheet is announced once for a burst of writes; other files are not', async () => {
    const styles = path.join(dir, 'Styles')
    fs.mkdirSync(styles)
    const received: string[] = []
    const watcher = socket((payload) => void received.push(payload))
    LiveReload.add(watcher.fake)
    LiveReload.watchStyles(styles)
    // A second call does not start a second watcher
    LiveReload.watchStyles(styles)
    try {
      fs.writeFileSync(path.join(styles, 'notes.txt'), 'x')
      await Bun.sleep(150)
      expect(received).toEqual([])

      for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(styles, 'Main.css'), `a{order:${i}}`)
      for (let i = 0; i < 50 && received.length === 0; i++) await Bun.sleep(20)
      await Bun.sleep(150)
      expect(received).toEqual(['{"kind":"style"}'])
    } finally {
      LiveReload.remove(watcher.fake)
    }
  })

  test('a stylesheet removed before the pause ends is not announced', async () => {
    const styles = path.join(dir, 'Styles-gone')
    fs.mkdirSync(styles)
    const received: string[] = []
    const watcher = socket((payload) => void received.push(payload))
    const other = path.join(dir, 'Styles-gone-2')
    fs.mkdirSync(other)
    LiveReload.shutdown()
    LiveReload.add(watcher.fake)
    LiveReload.watchStyles(styles)
    fs.writeFileSync(path.join(styles, 'Main.css'), 'a{}')
    fs.rmSync(path.join(styles, 'Main.css'))
    await Bun.sleep(250)
    expect(received).toEqual([])
    LiveReload.remove(watcher.fake)
  })

  test('shutdown closes every socket with the going-away code and stops announcing', () => {
    const one = socket()
    const broken = socket()
    ;(broken.fake as unknown as { close: () => void }).close = () => {
      throw new Error('already gone')
    }
    const received: string[] = []
    const last = socket((payload) => void received.push(payload))
    LiveReload.add(one.fake)
    LiveReload.add(broken.fake)
    LiveReload.add(last.fake)
    LiveReload.shutdown()
    expect(one.closed).toEqual([[1001, 'Server shutting down']])
    expect(last.closed).toEqual([[1001, 'Server shutting down']])
    LiveReload.broadcast('page')
    expect(received).toEqual([])
  })

  test('a missing stylesheet directory is not watched', () => {
    LiveReload.watchStyles(path.join(dir, 'nowhere'))
    LiveReload.shutdown()
  })

  test('the dev client reloads on a regained socket and swaps styles in place', () => {
    expect(LIVE_RELOAD_CLIENT).toContain('/dev/livereload')
    expect(LIVE_RELOAD_CLIENT).toContain('location.reload()')
    expect(() => new Function(LIVE_RELOAD_CLIENT)).not.toThrow()
  })
})

/** Runs a snippet in a project directory with a fresh Scripts module */
async function inProject(project: string, body: string, env: Record<string, string> = {}) {
  const script = `const Scripts = (await import(${JSON.stringify(path.join(modules, 'Scripts'))})).default\n${body}`
  const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
    cwd: project,
    env: { PATH: process.env['PATH'] ?? '', API_URL: 'https://api.example.test', IMAGE_URL: 'https://images.example.test', ...env },
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out: out.trim(), err, code }
}

function project(name: string, files: Record<string, string> = {}): string {
  const root = path.join(dir, name)
  fs.mkdirSync(root, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  return root
}

describe('Scripts', () => {
  test('without a manifest a script is its own name', async () => {
    const { out, code } = await inProject(project('scripts-none'), `console.log(Scripts.getScript('Home'))`)
    expect(code).toBe(0)
    expect(out).toBe('/Scripts/Home.js')
  })

  test('the manifest names the hashed file, and a script it does not list falls back to its name', async () => {
    const root = project('scripts-manifest', { 'App/Scripts/manifest.json': JSON.stringify({ Home: 'Home-abc123.js' }) })
    const { out } = await inProject(root, `console.log(Scripts.getScript('Home'), Scripts.getScript('Search'))`)
    expect(out).toBe('/Scripts/Home-abc123.js /Scripts/Search.js')
  })

  test('a broken manifest is an empty one', async () => {
    const root = project('scripts-broken', { 'App/Scripts/manifest.json': '{not json' })
    const { out, code } = await inProject(root, `console.log(Scripts.getScript('Home'))`)
    expect(code).toBe(0)
    expect(out.split('\n').at(-1)).toBe('/Scripts/Home.js')
    expect(out).toContain('Failed to load script manifest')
  })

  test('the manifest is written from the built files: hash dropped, only scripts, never itself', async () => {
    const root = project('scripts-write', {
      'App/Scripts/Home-1a2b3c.js': '',
      'App/Scripts/Search-9z.js': '',
      'App/Scripts/manifest.js': '',
      'App/Scripts/notes.txt': '',
      'App/Scripts/Download.js': ''
    })
    const { out } = await inProject(
      root,
      `Scripts.writeManifest()
console.log(JSON.stringify(JSON.parse(await Bun.file('App/Scripts/manifest.json').text())), Scripts.getScript('Search'), Scripts.getScript('Download'))`
    )
    // The directory lists the files in the order of the file system
    const [manifest, ...scripts] = out.split(' ')
    expect(JSON.parse(manifest!)).toEqual({ Home: 'Home-1a2b3c.js', Search: 'Search-9z.js', Download: 'Download.js' })
    expect(scripts).toEqual(['/Scripts/Search-9z.js', '/Scripts/Download.js'])
  })

  test('bundling builds every script of the source folder, replaces the old build and tells the listeners', async () => {
    const root = project('scripts-bundle', {
      'Server/Scripts/Home.ts': `const greeting: string = 'hello from home'\nconsole.log(greeting)`,
      'Server/Scripts/Back.ts': `console.log('back')`,
      'Server/Scripts/readme.md': 'not a script',
      'App/Scripts/Stale-old.js': 'stale'
    })
    const { out, code, err } = await inProject(
      root,
      `let notified = 0
Scripts.onReload(() => notified++)
Scripts.onReload(() => { throw new Error('a listener fails') })
Scripts.onReload(() => notified++)
await Scripts.bundle()
const files = (await Array.fromAsync(new Bun.Glob('*').scan('App/Scripts'))).sort()
console.log(JSON.stringify({ files, notified, home: Scripts.getScript('Home'), manifest: JSON.parse(await Bun.file('App/Scripts/manifest.json').text()) }))`
    )
    expect(code, err).toBe(0)
    const result = JSON.parse(out.split('\n').at(-1)!)
    expect(result.notified).toBe(2)
    expect(result.files).not.toContain('Stale-old.js')
    expect(Object.keys(result.manifest).sort()).toEqual(['Back', 'Home'])
    expect(result.home).toMatch(/^\/Scripts\/Home-[a-z0-9]+\.js$/)
    expect(result.files).toContain('manifest.json')
    expect(result.files).toHaveLength(3)
  })

  test('a bundle requested while one runs is run again once, not in parallel', async () => {
    const root = project('scripts-concurrent', { 'Server/Scripts/Home.ts': `console.log('x')` })
    const { out, code, err } = await inProject(
      root,
      `let notified = 0
Scripts.onReload(() => notified++)
await Promise.all([Scripts.bundle(), Scripts.bundle(), Scripts.bundle()])
console.log(notified)`
    )
    expect(code, err).toBe(0)
    expect(out.split('\n').at(-1)).toBe('1')
  })

  test('without a source folder bundling builds nothing', async () => {
    const root = project('scripts-nosource')
    const { out, code } = await inProject(root, `await Scripts.bundle(); console.log(await Bun.file('App/Scripts/manifest.json').exists())`)
    expect(code).toBe(0)
    expect(out).toBe('false')
  })

  test('the source is watched in development only, and shutdown stops the watchers', async () => {
    const root = project('scripts-watch', { 'Server/Scripts/Home.ts': `console.log('x')`, 'App/Scripts/manifest.json': '{}' })
    const production = await inProject(root, `Scripts.watchSource(); Scripts.shutdown(); console.log('exit')`)
    expect(production.out).toBe('exit')
    const development = await inProject(root, `Scripts.watchSource(); Scripts.watchSource(); Scripts.stopWatchingSource(); Scripts.shutdown(); console.log('exit')`, { NODE_ENV: 'development' })
    expect(development.code).toBe(0)
    expect(development.out.split('\n').at(-1)).toBe('exit')
  })

  test('in development a changed manifest is read again', async () => {
    const root = project('scripts-hot', { 'App/Scripts/manifest.json': JSON.stringify({ Home: 'Home-one.js' }) })
    const { out, code } = await inProject(
      root,
      `const before = Scripts.getScript('Home')
await Bun.write('App/Scripts/manifest.json', JSON.stringify({ Home: 'Home-two.js' }))
let after = before
for (let i = 0; i < 50 && after === before; i++) { await Bun.sleep(20); after = Scripts.getScript('Home') }
Scripts.shutdown()
console.log(before, after)`,
      { NODE_ENV: 'development' }
    )
    expect(code).toBe(0)
    expect(out.split('\n').at(-1)).toBe('/Scripts/Home-one.js /Scripts/Home-two.js')
  })
})
