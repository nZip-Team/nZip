import './env'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'fs'
import os from 'os'
import path from 'path'

import Config from '../Config'
import type { DownloadResult } from '../Server/Modules/Core'
import registry, { downloadFailures, downloads } from '../Server/Tools/Metrics'
import DownloadFlow from '../Server/WebSocket/DownloadFlow'
import type { DownloadSession } from '../Server/WebSocket/Session'

let root: string
const savedMaxPages = Config.maxGalleryPages
const savedHourlyCap = Config.maxDownloadsPerIPHour
const savedMaxActive = Config.maxActiveDownloads
const savedThreshold = Config.crawlerSequentialThreshold

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-dlmetrics-test-'))
})

afterAll(() => {
  Config.maxGalleryPages = savedMaxPages
  Config.maxDownloadsPerIPHour = savedHourlyCap
  Config.maxActiveDownloads = savedMaxActive
  Config.crawlerSequentialThreshold = savedThreshold
  fs.rmSync(root, { recursive: true, force: true })
})

const RESULTS = ['completed', 'partial', 'failed', 'stopped', 'archive_hit', 'not_found']
const STAGES = ['metadata', 'images', 'pack', 'internal']

/** Counter values and histogram counts, to compare before and after one run */
function snapshot() {
  const text = registry.render()
  const read = (name: string) => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(text)?.[1] ?? 0)
  return {
    results: Object.fromEntries(RESULTS.map((result) => [result, downloads.get({ result })])),
    stages: Object.fromEntries(STAGES.map((stage) => [stage, downloadFailures.get({ stage })])),
    durations: read('nzip_download_duration_seconds_count'),
    pages: read('nzip_download_pages_count'),
    pageSum: read('nzip_download_pages_sum')
  }
}

type Scenario = {
  gallery?: (id: string) => unknown
  result?: (session: DownloadSession) => DownloadResult
  archive?: 'exists' | 'missing'
  lock?: boolean
  closing?: boolean
  /** The client already started this many downloads this hour, under a cap of the same size */
  hourlyCapUsed?: number
}

let counter = 0

/** Starts one download on a flow with fakes and waits until it has finished; returns what was counted */
async function runFlow(scenario: Scenario) {
  const id = String(100 + counter++)
  const hash = `hash${id}`
  const session = { id, hash, clients: new Set(), downloadCompleted: false, isAborting: false } as unknown as DownloadSession
  const state = { draining: false, closing: scenario.closing ?? false }
  const calls = { follow: 0, run: 0 }

  const deps = {
    state,
    downloadDir: root,
    nh: { get: async (asked: string) => (scenario.gallery ? scenario.gallery(asked) : { id, title: 'Title', pages: [{ path: '/1.jpg' }, { path: '/2.jpg' }, { path: '/3.jpg' }] }) },
    sessionStore: {
      tryAcquireLock: async () => scenario.lock ?? true,
      get: async () => null,
      update: async () => {},
      refreshLock: async () => true,
      releaseLock: async () => {},
      delete: async () => {}
    },
    archives: { status: async () => scenario.archive ?? 'missing', touch: () => {}, upload: async () => {} },
    downloadManager: {
      run: async () => {
        calls.run++
        return scenario.result ? scenario.result(session) : { success: true }
      },
      cleanTempFiles: () => {},
      hasActiveDownload: () => false,
      stopDownload: async () => {}
    }
  }
  const sessions = { values: () => [][Symbol.iterator](), get: () => session, detach: () => {}, removeDir: () => {} }
  const broadcaster = {
    broadcast: () => {},
    broadcastLink: async () => {},
    closeClients: () => {},
    flushDownloadStatus: async () => {},
    progress: () => {},
    queued: () => {},
    missingPagesWarning: () => null
  }
  const follower = { follow: () => calls.follow++, stop: () => {} }
  const flow = new DownloadFlow(deps as never, sessions as never, broadcaster as never, follower as never)

  if (scenario.hourlyCapUsed) {
    Config.maxDownloadsPerIPHour = scenario.hourlyCapUsed
    for (let i = 0; i < scenario.hourlyCapUsed; i++) flow.activity.tryStart('203.0.113.1', 0)
  }

  const before = snapshot()
  await flow.maybeStart(id, session, '203.0.113.1')
  while (session.downloadPromise) await Bun.sleep(2)
  await Bun.sleep(5)
  const after = snapshot()

  const delta = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries(Object.keys(a).map((key) => [key, b[key]! - a[key]!]))
  return {
    results: delta(before.results, after.results),
    stages: delta(before.stages, after.stages),
    durations: after.durations - before.durations,
    pages: after.pages - before.pages,
    pageSum: after.pageSum - before.pageSum,
    calls
  }
}

const only = (keys: string[], name: string) => Object.fromEntries(keys.map((key) => [key, key === name ? 1 : 0]))
const none = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, 0]))

describe('download metrics', () => {
  beforeEach(() => {
    Config.maxGalleryPages = savedMaxPages
    Config.maxDownloadsPerIPHour = savedHourlyCap
    Config.maxActiveDownloads = savedMaxActive
    Config.crawlerSequentialThreshold = savedThreshold
  })

  test('a complete download counts completed with its duration and gallery size', async () => {
    const seen = await runFlow({})
    expect(seen.results).toEqual(only(RESULTS, 'completed'))
    expect(seen.stages).toEqual(none(STAGES))
    expect(seen.durations).toBe(1)
    expect(seen.pages).toBe(1)
    expect(seen.pageSum).toBe(3)
  })

  test('a download that skipped missing pages counts partial', async () => {
    const seen = await runFlow({ result: () => ({ success: true, missingPages: [2] }) })
    expect(seen.results).toEqual(only(RESULTS, 'partial'))
    expect(seen.stages).toEqual(none(STAGES))
    expect(seen.durations).toBe(1)
  })

  test('an archive hit counts archive_hit without running the downloader', async () => {
    const seen = await runFlow({ archive: 'exists' })
    expect(seen.results).toEqual(only(RESULTS, 'archive_hit'))
    expect(seen.calls.run).toBe(0)
    expect(seen.durations).toBe(1)
  })

  test('image failures count failed at the images stage once, after the retries', async () => {
    const seen = await runFlow({ result: () => ({ success: false, errorCode: 0x01 }) })
    expect(seen.calls.run).toBe(3)
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'images'))
    expect(seen.durations).toBe(0)
  })

  test('a gallery without any available page counts at the images stage', async () => {
    const seen = await runFlow({ result: () => ({ success: false, errorCode: 0x03 }) })
    expect(seen.calls.run).toBe(1)
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'images'))
  })

  test('a pack error counts at the pack stage', async () => {
    const seen = await runFlow({ result: () => ({ success: false, errorCode: 0x11 }) })
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'pack'))
  })

  test('gallery data that does not match counts at the metadata stage', async () => {
    const seen = await runFlow({ gallery: () => ({ id: 'other', title: 'x', pages: [{ path: '/1.jpg' }] }) })
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'metadata'))
    expect(seen.calls.run).toBe(0)
  })

  test('a gallery over the page limit counts at the metadata stage and in the size histogram', async () => {
    Config.maxGalleryPages = 2
    const seen = await runFlow({})
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'metadata'))
    expect(seen.pages).toBe(1)
  })

  test('image paths outside the image host count at the metadata stage', async () => {
    const seen = await runFlow({ gallery: (id) => ({ id, title: 'x', pages: [{ path: 'https://evil.example.test/1.jpg' }] }) })
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'metadata'))
  })

  test('an unexpected error counts at the internal stage', async () => {
    const seen = await runFlow({
      gallery: () => {
        throw new Error('boom')
      }
    })
    expect(seen.results).toEqual(only(RESULTS, 'failed'))
    expect(seen.stages).toEqual(only(STAGES, 'internal'))
  })

  test('an unknown gallery counts not_found and no failure stage', async () => {
    const seen = await runFlow({ gallery: () => ({ error: true }) })
    expect(seen.results).toEqual(only(RESULTS, 'not_found'))
    expect(seen.stages).toEqual(none(STAGES))
  })

  test('a run cut off while it downloads counts stopped', async () => {
    const seen = await runFlow({
      result: (session) => {
        session.isAborting = true
        return { success: false, errorCode: 0x01 }
      }
    })
    expect(seen.results).toEqual(only(RESULTS, 'stopped'))
    expect(seen.stages).toEqual(none(STAGES))
    expect(seen.durations).toBe(0)
  })

  test('a shutdown that interrupts the run counts nothing: the instance that resumes it counts the result', async () => {
    const seen = await runFlow({
      closing: true,
      gallery: () => {
        throw new Error('stopped by shutdown')
      }
    })
    expect(seen.results).toEqual(none(RESULTS))
    expect(seen.stages).toEqual(none(STAGES))
  })

  test('a run that lost its lock to another instance counts nothing', async () => {
    const seen = await runFlow({
      result: (session) => {
        session.lockLost = true
        session.isAborting = true
        return { success: false, errorCode: 0x01 }
      }
    })
    expect(seen.results).toEqual(none(RESULTS))
    expect(seen.stages).toEqual(none(STAGES))
  })

  test('a run that finished while the instance shuts down still counts its result', async () => {
    const seen = await runFlow({ closing: true })
    expect(seen.results).toEqual(only(RESULTS, 'completed'))
  })

  test('a run refused by the hourly cap does not record the gallery size', async () => {
    const seen = await runFlow({ hourlyCapUsed: 1 })
    expect(seen.results).toEqual(only(RESULTS, 'refused'))
    expect(seen.calls.run).toBe(0)
    expect(seen.pages).toBe(0)
    expect(seen.pageSum).toBe(0)
  })

  test('an archive hit does not record the gallery size', async () => {
    const seen = await runFlow({ archive: 'exists' })
    expect(seen.pages).toBe(0)
  })

  test('a queued start that retries notes its gallery once', async () => {
    Config.maxActiveDownloads = 1
    Config.crawlerSequentialThreshold = 5
    const release: Array<() => void> = []
    const sessions = new Map<string, DownloadSession>()
    const open = (id: string) => {
      const session = { id, hash: `hash-q${id}`, clients: new Set([{ readyState: 1 }]), downloadCompleted: false, isAborting: false } as unknown as DownloadSession
      sessions.set(session.hash, session)
      return session
    }
    const deps = {
      state: { draining: false, closing: false },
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
    const registry = { get: (hash: string) => sessions.get(hash), detach: () => {}, removeDir: () => {}, values: () => [][Symbol.iterator]() }
    const broadcaster = { broadcast: () => {}, broadcastLink: async () => {}, closeClients: () => {}, flushDownloadStatus: async () => {}, progress: () => {}, queued: () => {}, missingPagesWarning: () => null }
    const flow = new DownloadFlow(deps as never, registry as never, broadcaster as never, { follow: () => {}, stop: () => {} } as never)
    const noted: string[] = []
    const original = flow.activity.noteGallery.bind(flow.activity)
    flow.activity.noteGallery = (key, id, threshold) => {
      noted.push(`${key}:${id}`)
      return original(key, id, threshold)
    }

    const first = open('501')
    const second = open('502')
    await flow.maybeStart('501', first, '203.0.113.9')
    await flow.maybeStart('502', second, '203.0.113.9')
    expect(second.downloadPromise).toBeUndefined()
    expect(noted).toEqual(['203.0.113.9:501', '203.0.113.9:502'])

    // The slot frees and the queued start runs: its id is not noted again
    release.shift()!()
    while (!second.downloadPromise) await Bun.sleep(2)
    expect(noted).toEqual(['203.0.113.9:501', '203.0.113.9:502'])
    release.shift()!()
    while (second.downloadPromise) await Bun.sleep(2)
  })

  test('a follower of another instance counts nothing', async () => {
    const seen = await runFlow({ lock: false })
    expect(seen.calls.follow).toBe(1)
    expect(seen.calls.run).toBe(0)
    expect(seen.results).toEqual(none(RESULTS))
    expect(seen.stages).toEqual(none(STAGES))
    expect(seen.durations).toBe(0)
    expect(seen.pages).toBe(0)
  })

  test('every series is exposed at 0 before the first event', () => {
    const text = registry.render()
    for (const result of RESULTS) expect(text).toContain(`nzip_downloads_total{result="${result}"}`)
    for (const stage of STAGES) expect(text).toContain(`nzip_download_failures_total{stage="${stage}"}`)
    expect(text).toContain('nzip_format_builds_total{format="cbz",result="cached"}')
  })
})
