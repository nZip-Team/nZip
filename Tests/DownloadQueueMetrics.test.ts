import './env'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'fs'
import os from 'os'
import path from 'path'

import Config from '../Config'
import type { DownloadResult } from '../Server/Modules/Core'
import registry from '../Server/Tools/Metrics'
import DownloadFlow from '../Server/WebSocket/DownloadFlow'
import type { DownloadSession } from '../Server/WebSocket/Session'

let root: string
const saved = { maxActive: Config.maxActiveDownloads, perIP: Config.maxDownloadsPerIP, threshold: Config.crawlerSequentialThreshold }

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-queuemetrics-test-'))
})

afterAll(() => {
  Config.maxActiveDownloads = saved.maxActive
  Config.maxDownloadsPerIP = saved.perIP
  Config.crawlerSequentialThreshold = saved.threshold
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  Config.maxActiveDownloads = 1
  Config.maxDownloadsPerIP = 0
  Config.crawlerSequentialThreshold = 2
})

function waits() {
  const text = registry.render()
  const read = (name: string) => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(text)?.[1] ?? 0)
  return { count: read('nzip_download_queue_wait_seconds_count'), sum: read('nzip_download_queue_wait_seconds_sum'), text }
}

/** A flow whose downloads run until the test releases them */
function setup() {
  const release: Array<() => void> = []
  const sessions = new Map<string, DownloadSession>()
  const state = { draining: false, closing: false }
  const deps = {
    state,
    downloadDir: root,
    nh: { get: async (id: string) => ({ id, title: 'T', pages: [{ path: '/1.jpg' }] }) },
    sessionStore: { tryAcquireLock: async () => true, get: async () => null, update: async () => {}, refreshLock: async () => true, releaseLock: async () => {}, delete: async () => {} },
    archives: { status: async () => 'missing', touch: () => {}, upload: async () => {} },
    downloadManager: {
      run: () => new Promise<DownloadResult>((resolve) => release.push(() => resolve({ success: true }))),
      cleanTempFiles: () => {},
      hasActiveDownload: () => false,
      stopDownload: async () => {}
    }
  }
  const lookup = { get: (hash: string) => sessions.get(hash), detach: () => {}, removeDir: () => {}, values: () => [][Symbol.iterator]() }
  const broadcaster = { broadcast: () => {}, broadcastLink: async () => {}, closeClients: () => {}, flushDownloadStatus: async () => {}, progress: () => {}, queued: () => {}, missingPagesWarning: () => null }
  const flow = new DownloadFlow(deps as never, lookup as never, broadcaster as never, { follow: () => {}, stop: () => {} } as never)
  const open = (id: string) => {
    const socket = { readyState: 1 }
    const session = { id, hash: `hash-qm${id}`, clients: new Set([socket]), downloadCompleted: false, isAborting: false } as unknown as DownloadSession
    sessions.set(session.hash, session)
    return { session, socket }
  }
  const finish = async () => {
    release.shift()!()
    await Bun.sleep(10)
  }
  return { flow, open, state, finish }
}

describe('download queue metrics', () => {
  test('a start that waits for a slot is counted while it waits and timed when it begins', async () => {
    const { flow, open, finish } = setup()
    const first = open('801')
    const second = open('802')
    const before = waits()

    await flow.maybeStart('801', first.session, '203.0.113.21')
    expect(flow.queueLength()).toBe(0)
    await flow.maybeStart('802', second.session, '203.0.113.21')
    expect(flow.queueLength()).toBe(1)
    await Bun.sleep(30)
    expect(waits().count).toBe(before.count)

    await finish()
    while (!second.session.downloadPromise) await Bun.sleep(2)
    expect(flow.queueLength()).toBe(0)
    const after = waits()
    expect(after.count).toBe(before.count + 1)
    expect(after.sum - before.sum).toBeGreaterThan(0.02)
    expect(after.sum - before.sum).toBeLessThan(5)
    expect(after.text).toContain('nzip_download_queue_wait_seconds_bucket{le="1"}')

    await finish()
    while (second.session.downloadPromise) await Bun.sleep(2)
  })

  test('the per-client limit queues a start while the global limit has room', async () => {
    Config.maxActiveDownloads = 5
    Config.maxDownloadsPerIP = 1
    const { flow, open, finish } = setup()
    const first = open('811')
    const second = open('812')
    const other = open('813')

    await flow.maybeStart('811', first.session, '203.0.113.22')
    await flow.maybeStart('812', second.session, '203.0.113.22')
    expect(flow.queueLength()).toBe(1)
    await flow.maybeStart('813', other.session, '203.0.113.23')
    expect(flow.queueLength()).toBe(1)

    await finish()
    while (!second.session.downloadPromise) await Bun.sleep(2)
    expect(flow.queueLength()).toBe(0)
    await finish()
    await finish()
    while (first.session.downloadPromise || second.session.downloadPromise || other.session.downloadPromise) await Bun.sleep(2)
  })

  test('starts of detected crawlers wait behind the others and count in the length and the wait', async () => {
    const { flow, open, finish } = setup()
    const holder = open('821')
    await flow.maybeStart('821', holder.session, '203.0.113.24')

    const crawlerA = open('901')
    const crawlerB = open('902')
    await flow.maybeStart('901', crawlerA.session, '203.0.113.25')
    await flow.maybeStart('902', crawlerB.session, '203.0.113.25')
    const regular = open('822')
    await flow.maybeStart('822', regular.session, '203.0.113.26')
    expect(flow.queueLength()).toBe(3)

    // 901 queued before the client was seen as a crawler; 902 is the first crawler start and goes last
    const before = waits().count
    await finish()
    while (!crawlerA.session.downloadPromise) await Bun.sleep(2)
    expect(flow.queueLength()).toBe(2)
    expect(waits().count).toBe(before + 1)

    await finish()
    while (!regular.session.downloadPromise) await Bun.sleep(2)
    expect(crawlerB.session.downloadPromise).toBeUndefined()
    expect(flow.queueLength()).toBe(1)
    await finish()
    while (!crawlerB.session.downloadPromise) await Bun.sleep(2)
    expect(flow.queueLength()).toBe(0)
    expect(waits().count).toBe(before + 3)
    await finish()
  })

  test('a start whose client left is dropped from the length and is not timed', async () => {
    const { flow, open, finish } = setup()
    const first = open('831')
    const second = open('832')
    await flow.maybeStart('831', first.session, '203.0.113.27')
    await flow.maybeStart('832', second.session, '203.0.113.27')
    expect(flow.queueLength()).toBe(1)

    const before = waits().count
    second.socket.readyState = 3
    expect(flow.queueLength()).toBe(0)

    await finish()
    await Bun.sleep(10)
    expect(second.session.downloadPromise).toBeUndefined()
    expect(waits().count).toBe(before)
  })

  test('a drain releases the line without timing the starts', async () => {
    const { flow, open, state, finish } = setup()
    const first = open('841')
    const second = open('842')
    await flow.maybeStart('841', first.session, '203.0.113.28')
    await flow.maybeStart('842', second.session, '203.0.113.28')
    expect(flow.queueLength()).toBe(1)

    const before = waits().count
    state.draining = true
    flow.releaseWaiting()
    expect(flow.queueLength()).toBe(0)
    await finish()
    await Bun.sleep(10)
    expect(waits().count).toBe(before)
  })
})
