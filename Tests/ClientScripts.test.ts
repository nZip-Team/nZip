import { afterEach, describe, expect, test } from 'bun:test'
import path from 'path'

import { claim } from '../Server/Scripts/Shared/Once'

const scripts = path.join(import.meta.dir, '..', 'Server', 'Scripts')

/** One page script as the browser gets it: a single file */
async function bundle(entry: string): Promise<string> {
  const result = await Bun.build({ entrypoints: [path.join(scripts, `${entry}.ts`)], target: 'browser', format: 'esm', minify: true })
  expect(result.outputs).toHaveLength(1)
  return result.outputs[0]!.text()
}

describe('claim', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  test('is true the first time a name is claimed on a page and false after', () => {
    Object.assign(globalThis, { window: {} })
    expect(claim('preferences')).toBe(true)
    expect(claim('preferences')).toBe(false)
    expect(claim('suggest')).toBe(true)
  })

  test('starts over on a new page', () => {
    Object.assign(globalThis, { window: {} })
    expect(claim('preferences')).toBe(true)
    Object.assign(globalThis, { window: {} })
    expect(claim('preferences')).toBe(true)
  })
})

describe('page scripts', () => {
  test('each page script carries the scripts its page shares with others', async () => {
    const home = await bundle('Home')
    const search = await bundle('Search')
    const download = await bundle('Download')

    for (const code of [home, search, download]) expect(code).toContain('preferences_button')
    for (const code of [home, search]) expect(code).toContain('input[data-suggest]')
    expect(download).not.toContain('input[data-suggest]')
  })

  test('the standalone Preferences and Suggest scripts stay available to pages that still load them', async () => {
    expect(await bundle('Preferences')).toContain('preferences_button')
    expect(await bundle('Suggest')).toContain('input[data-suggest]')
  })
})
