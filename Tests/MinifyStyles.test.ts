import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { createStaticServer } from '../Server/Routes/Static'
import { minifyStyles } from '../Server/Tools/MinifyStyles'

const source = readFileSync(path.join(import.meta.dir, '..', 'App', 'Styles', 'Main.css'), 'utf8')

let appDir = ''

beforeAll(async () => {
  appDir = mkdtempSync(path.join(tmpdir(), 'nzip-minify-'))
  mkdirSync(path.join(appDir, 'Styles'))
  writeFileSync(path.join(appDir, 'Styles', 'Main.css'), source)
  writeFileSync(path.join(appDir, 'Styles', 'notes.txt'), '  keep   as is  ')
  await minifyStyles(path.join(appDir, 'Styles'))
})

afterAll(() => {
  rmSync(appDir, { recursive: true, force: true })
})

describe('minified stylesheet', () => {
  test('is smaller than the source and keeps its rules', () => {
    const minified = readFileSync(path.join(appDir, 'Styles', 'Main.css'), 'utf8')
    expect(minified.length).toBeLessThan(source.length * 0.85)
    expect(minified.trim().split(String.fromCharCode(10))).toHaveLength(1)
    expect(minified).toContain('.history[hidden]{display:none}')
    expect(minified.match(/\{/g)?.length).toBe(minified.match(/\}/g)?.length)
  })

  test('leaves other files alone', () => {
    expect(readFileSync(path.join(appDir, 'Styles', 'notes.txt'), 'utf8')).toBe('  keep   as is  ')
  })

  test('is served from memory under the ?v= the pages carry', async () => {
    const file = readFileSync(path.join(appDir, 'Styles', 'Main.css'))
    // Frame.tsx hashes the same file
    const version = Bun.hash(file).toString(36)
    const serve = createStaticServer(appDir)

    const res = (await serve(new Request(`http://localhost/Styles/Main.css?v=${version}`), '/Styles/Main.css'))!
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(file))
    expect(res.headers.get('etag')).toBe(`"${version}"`)
  })

  test('minifying again changes nothing', async () => {
    const before = readFileSync(path.join(appDir, 'Styles', 'Main.css'), 'utf8')
    await minifyStyles(path.join(appDir, 'Styles'))
    expect(readFileSync(path.join(appDir, 'Styles', 'Main.css'), 'utf8')).toBe(before)
  })
})
