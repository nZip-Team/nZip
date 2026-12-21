import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

import { extractArchiveImages } from '../Server/Core/Pack'
import { formatBuilds } from '../Server/Tools/Metrics'
import FormatBuilder from '../Server/WebSocket/FormatBuilder'

import type { ServerWebSocket } from 'bun'

// Smallest bytes that sniff as a JPEG
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7), Buffer.from([0xff, 0xd9])])

let root: string

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-format-test-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('format builder', () => {
  test('a cut-off extraction is completed before another format is packed', async () => {
    const dir = path.join(root, 'h1')
    fs.mkdirSync(dir, { recursive: true })
    await Bun.Archive.write(path.join(dir, 'Title.zip'), { '1.jpg': JPEG, '2.jpg': JPEG, '3.jpg': JPEG }, { format: 'zip', compress: 'store' })
    // The first extraction died after one page
    fs.writeFileSync(path.join(dir, '1.jpg'), JPEG)

    let packed: string[] = []
    const status: string[] = []
    const deps = {
      downloadDir: root,
      archives: { has: async () => false, restore: async () => false, upload: async () => {} },
      downloadManager: {
        extractArchive: (target: string, filename: string) => extractArchiveImages(path.join(target, filename), target),
        packFormat: async (target: string) => {
          packed = fs.readdirSync(target).filter((name) => name.endsWith('.jpg'))
        }
      }
    }
    const broadcaster = { sendPrepareStatus: (_ws: unknown, _format: string, state: string) => status.push(state) }
    const registry = { touch: async () => {} }
    const builder = new FormatBuilder(deps as never, registry as never, broadcaster as never)

    const session = { id: '1', hash: 'h1', downloadCompleted: true, filename: 'Title.zip' }
    await builder.prepare(session as never, {} as ServerWebSocket, 'cbz')

    expect(status).toEqual(['started', 'ready'])
    expect(packed.sort()).toEqual(['1.jpg', '2.jpg', '3.jpg'])
  })
})

describe('format build metrics', () => {
  function builder(options: { has?: boolean; restore?: boolean; pack?: () => Promise<void> }) {
    const deps = {
      downloadDir: root,
      archives: { has: async () => options.has ?? false, restore: async () => options.restore ?? false, upload: async () => {} },
      downloadManager: { extractArchive: async () => {}, packFormat: options.pack ?? (async () => {}) }
    }
    const broadcaster = { sendPrepareStatus: () => {} }
    return new FormatBuilder(deps as never, { touch: async () => {} } as never, broadcaster as never)
  }

  const session = (hash: string) => ({ id: '1', hash, downloadCompleted: true, filename: 'Title.zip' }) as never
  const counts = (format: string) => ({ ready: formatBuilds.get({ format, result: 'ready' }), cached: formatBuilds.get({ format, result: 'cached' }), failed: formatBuilds.get({ format, result: 'failed' }) })

  test('a format that is built counts ready', async () => {
    fs.mkdirSync(path.join(root, 'm1'), { recursive: true })
    fs.writeFileSync(path.join(root, 'm1', '1.jpg'), JPEG)
    const before = counts('cbz')
    await builder({}).prepare(session('m1'), {} as ServerWebSocket, 'cbz')
    const after = counts('cbz')
    expect(after).toEqual({ ...before, ready: before.ready + 1 })
  })

  test('a format that is stored counts cached and builds nothing', async () => {
    const before = counts('pdf')
    await builder({ has: true }).prepare(session('m2'), {} as ServerWebSocket, 'pdf')
    expect(counts('pdf')).toEqual({ ...before, cached: before.cached + 1 })
  })

  test('a build that throws counts failed', async () => {
    // No images, no zip and nothing to restore
    const before = counts('epub')
    await builder({}).prepare(session('m3'), {} as ServerWebSocket, 'epub')
    expect(counts('epub')).toEqual({ ...before, failed: before.failed + 1 })
  })

  test('clients that join a running build do not count again', async () => {
    fs.mkdirSync(path.join(root, 'm4'), { recursive: true })
    fs.writeFileSync(path.join(root, 'm4', '1.jpg'), JPEG)
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const shared = builder({ pack: () => gate })
    const before = counts('pdf')
    const first = shared.prepare(session('m4'), {} as ServerWebSocket, 'pdf')
    const second = shared.prepare(session('m4'), {} as ServerWebSocket, 'pdf')
    await Bun.sleep(10)
    release()
    await Promise.all([first, second])
    expect(counts('pdf')).toEqual({ ...before, ready: before.ready + 1 })
  })
})
