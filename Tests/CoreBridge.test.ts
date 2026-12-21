import './env'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

import { Core, type DownloadConfig } from '../Server/Modules/Core'
import { coreCallTimeouts } from '../Server/Tools/Metrics'
import { errorMessage, fail, failCode, ok, okValue, ProgressThrottle } from '../Server/Core/Protocol'
import type { CoreCommand, CoreResponse } from '../Server/Core/Protocol'

type Sent = CoreCommand & Record<string, unknown>

class FakeWorker {
  sent: Sent[] = []
  terminated = false
  postMessage(message: Sent) {
    this.sent.push(message)
  }
  terminate() {
    this.terminated = true
  }
}

interface Internals {
  workers: Map<string, { worker: FakeWorker; closed: Promise<void> }>
  pending: Map<string, unknown>
  handleResponse(resp: CoreResponse): void
  restarting: Set<string>
}

const cores: Core[] = []

// Requests still waiting at the end of a test would keep their 30 s timers alive
afterEach(() => {
  for (const core of cores.splice(0)) {
    core.prepareForShutdown()
    ;(core as unknown as { rejectAll(error: Error): void }).rejectAll(new Error('test over'))
  }
})

function fakeCore() {
  const core = new Core()
  cores.push(core)
  const internals = core as unknown as Internals
  const session = new FakeWorker()
  const job = new FakeWorker()
  internals.workers.set('SessionWorker', { worker: session, closed: Promise.resolve() })
  internals.workers.set('JobWorker', { worker: job, closed: Promise.resolve() })
  const answer = (reqId: string, rest: Partial<CoreResponse>) => internals.handleResponse({ reqId, type: 'result', ...rest })
  return { core, internals, session, job, answer }
}

describe('core calls', () => {
  test('session commands go to the session worker, the rest to the job worker, each with its own request id', () => {
    const { core, session, job } = fakeCore()
    core.call({ cmd: 'session.get', hash: 'h' }).catch(() => {})
    core.call({ cmd: 'download.stop', hash: 'h' }).catch(() => {})
    core.call({ cmd: 'ping' }).catch(() => {})
    expect(session.sent.map((m) => m.cmd)).toEqual(['session.get'])
    expect(job.sent.map((m) => m.cmd)).toEqual(['download.stop', 'ping'])
    const ids = [...session.sent, ...job.sent].map((m) => m.reqId)
    expect(new Set(ids).size).toBe(3)
    core.prepareForShutdown()
  })

  test('a scalar value wins over data, and no payload resolves to null', async () => {
    const { core, session, answer } = fakeCore()
    const a = core.call({ cmd: 'session.exists', hash: 'h' })
    const b = core.call({ cmd: 'session.get', hash: 'h' })
    const c = core.call({ cmd: 'session.getAll' })
    answer(session.sent[0]!.reqId, { ok: true, value: false, data: 'ignored' })
    answer(session.sent[1]!.reqId, { ok: true, data: { id: '1' } })
    answer(session.sent[2]!.reqId, { ok: true })
    expect(await a).toBe(false)
    expect(await b).toEqual({ id: '1' })
    expect(await c).toBeNull()
  })

  test('an error code resolves as a typed failure; a plain error rejects with its message', async () => {
    const { core, job, answer } = fakeCore()
    const coded = core.call({ cmd: 'download.start', hash: 'h' })
    const plain = core.call({ cmd: 'download.packFormat' })
    const bare = core.call({ cmd: 'download.extractArchive' })
    answer(job.sent[0]!.reqId, { ok: false, errorCode: 0x03 })
    answer(job.sent[1]!.reqId, { ok: false, error: 'no files to pack' })
    answer(job.sent[2]!.reqId, { ok: false })
    expect(await coded).toEqual({ success: false, errorCode: 3 })
    await expect(plain).rejects.toThrow('no files to pack')
    await expect(bare).rejects.toThrow('Core: unknown error')
  })

  test('progress and pack-start reach the callbacks, and a late or unknown answer is ignored', async () => {
    const { core, internals, job, answer } = fakeCore()
    const events: string[] = []
    const run = core.callStreaming({ cmd: 'download.start', hash: 'h' }, { onProgress: (done, total) => events.push(`p${done}/${total}`), onPackStart: () => events.push('pack') })
    const id = job.sent[0]!.reqId
    internals.handleResponse({ reqId: id, type: 'progress', completed: 2, total: 5 })
    internals.handleResponse({ reqId: id, type: 'progress' })
    internals.handleResponse({ reqId: id, type: 'packStart' })
    internals.handleResponse({ reqId: 'r999', type: 'progress', completed: 1, total: 1 })
    answer(id, { ok: true, data: { success: true } })
    expect(await run).toEqual({ success: true })
    internals.handleResponse({ reqId: id, type: 'progress', completed: 9, total: 9 })
    answer(id, { ok: true })
    expect(events).toEqual(['p2/5', 'p0/0', 'pack'])
    expect(internals.pending.size).toBe(0)
  })

  test('a command with no answer times out, is counted by command, and a late answer does nothing', async () => {
    const { core, internals, job, answer } = fakeCore()
    const before = coreCallTimeouts.get({ cmd: 'download.hasActive' })
    const call = core.callStreaming({ cmd: 'download.hasActive', hash: 'h' }, { timeoutMs: 20 })
    await expect(call).rejects.toThrow('Core: download.hasActive timed out after 20 ms')
    expect(coreCallTimeouts.get({ cmd: 'download.hasActive' })).toBe(before + 1)
    answer(job.sent[0]!.reqId, { ok: true, value: true })
    expect(internals.pending.size).toBe(0)
  })

  test('downloads and archive builds wait without a limit, other commands for 30 s', () => {
    const { core, internals, job } = fakeCore()
    const timers = (cmd: string) => {
      void core.call({ cmd }).catch(() => {})
      const entry = [...internals.pending.values()].at(-1) as { timer?: unknown }
      return entry.timer !== undefined
    }
    expect(timers('download.start')).toBe(false)
    expect(timers('download.packFormat')).toBe(false)
    expect(timers('download.extractArchive')).toBe(false)
    expect(timers('download.stop')).toBe(true)
    expect(job.sent).toHaveLength(4)
    core.prepareForShutdown()
  })

  test('a call without a worker says why', async () => {
    const core = new Core()
    const internals = core as unknown as Internals
    await expect(core.call({ cmd: 'session.get' })).rejects.toThrow('Core: not started')
    internals.restarting.add('SessionWorker')
    await expect(core.call({ cmd: 'session.get' })).rejects.toThrow('Core: restarting')
    core.prepareForShutdown()
    await expect(core.call({ cmd: 'session.get' })).rejects.toThrow('Core: closed')
    expect(await core.ping()).toBe(false)
    expect(core.isAlive()).toBe(false)
  })

  test('closing fails every waiting call, stops the workers and leaves none running', async () => {
    const { core, internals, session, job } = fakeCore()
    const waiting = core.call({ cmd: 'download.start', hash: 'h' })
    const settled = waiting.then(
      () => 'resolved',
      (error: Error) => error.message
    )
    const closing = core.close(10)
    // Neither worker answers the shutdown; the 5 s limit is not waited for here
    for (const worker of [session, job]) {
      const shutdown = worker.sent.find((m) => m.cmd === 'shutdown')
      expect(shutdown).toBeDefined()
      internals.handleResponse({ reqId: shutdown!.reqId, type: 'result', ok: true })
    }
    await closing
    expect(await settled).toBe('Core: closed')
    expect(session.terminated && job.terminated).toBe(true)
    expect(core.isAlive()).toBe(false)
    expect(internals.workers.size).toBe(0)
  })

  test('a worker that does not answer ping makes the core not alive', async () => {
    const { core, internals, session, job } = fakeCore()
    expect(core.isAlive()).toBe(true)
    const alive = core.ping(500)
    for (const worker of [session, job]) internals.handleResponse({ reqId: worker.sent[0]!.reqId, type: 'result', ok: true })
    expect(await alive).toBe(true)
    // A success counts for a second; let it lapse
    ;(core as unknown as { pingOkUntil: number }).pingOkUntil = 0
    expect(await core.ping(15)).toBe(false)
    core.prepareForShutdown()
  })
})

describe('session store bridge', () => {
  test('update sends nullable keys as null when cleared and leaves other undefined keys out', async () => {
    const { core, session, answer } = fakeCore()
    const update = core.sessionStore.update('h', { filename: undefined, downloadLink: undefined, isDownloading: undefined, lastPackStatus: 'ok', downloadCompleted: false })
    const sent = session.sent[0]!
    expect(sent).toMatchObject({ cmd: 'session.update', hash: 'h', data: { filename: null, downloadLink: null, lastPackStatus: 'ok', downloadCompleted: false } })
    expect(sent.data).not.toHaveProperty('isDownloading')
    answer(sent.reqId, { ok: true })
    await update
  })

  test('getAll turns no answer into an empty list, and locks carry the process id', async () => {
    const { core, session, answer } = fakeCore()
    const all = core.sessionStore.getAll()
    answer(session.sent[0]!.reqId, { ok: true })
    expect(await all).toEqual([])

    const locked = core.sessionStore.tryAcquireLock('h', 'proc-1')
    expect(session.sent[1]).toMatchObject({ cmd: 'session.tryAcquireLock', hash: 'h', processId: 'proc-1' })
    answer(session.sent[1]!.reqId, { ok: true, value: true })
    expect(await locked).toBe(true)

    core.sessionStore.refreshLock('h', 'proc-1').catch(() => {})
    core.sessionStore.releaseLock('h', 'proc-1').catch(() => {})
    expect(session.sent.slice(2).map((m) => [m.cmd, m.processId])).toEqual([
      ['session.refreshLock', 'proc-1'],
      ['session.releaseLock', 'proc-1']
    ])
    await core.sessionStore.close()
  })

  test('getOrCreate passes the gallery id and the hash', () => {
    const { core, session } = fakeCore()
    core.sessionStore.getOrCreate('228922', 'abc').catch(() => {})
    expect(session.sent[0]).toMatchObject({ cmd: 'session.getOrCreate', hash: 'abc', galleryId: '228922' })
  })
})

describe('download manager bridge', () => {
  const config = (extra: Partial<DownloadConfig> = {}): DownloadConfig => ({
    hash: 'abc',
    images: ['https://i.example.test/1.jpg'],
    filename: 'g.zip',
    downloadDir: '/tmp/x',
    concurrentDownloads: 4,
    onProgress: () => {},
    onPackStart: () => {},
    isAborting: () => false,
    ...extra
  })

  test('a run is active until its answer, and the command carries the whole config', async () => {
    const { core, job, answer } = fakeCore()
    const manager = core.downloadManager
    const run = manager.run(config())
    expect(manager.hasActiveDownload('abc')).toBe(true)
    expect(job.sent[0]).toMatchObject({ cmd: 'download.start', hash: 'abc', images: ['https://i.example.test/1.jpg'], filename: 'g.zip', downloadDir: '/tmp/x', concurrentDownloads: 4, debug: false })
    answer(job.sent[0]!.reqId, { ok: true, data: { success: true, missingPages: [2] } })
    expect(await run).toEqual({ success: true, missingPages: [2] })
    expect(manager.hasActiveDownload('abc')).toBe(false)
  })

  test('a failed run is no longer active and surfaces its error', async () => {
    const { core, job, answer } = fakeCore()
    const run = core.downloadManager.run(config())
    answer(job.sent[0]!.reqId, { ok: false, error: 'disk full' })
    await expect(run).rejects.toThrow('disk full')
    expect(core.downloadManager.hasActiveDownload('abc')).toBe(false)
  })

  test('an abort is forwarded to the worker once, and the run ends with the worker answer', async () => {
    const { core, job, answer } = fakeCore()
    let aborting = false
    const run = core.downloadManager.run(config({ isAborting: () => aborting }))
    aborting = true
    for (let i = 0; i < 60 && !job.sent.some((m) => m.cmd === 'download.stop'); i++) await Bun.sleep(20)
    await Bun.sleep(450)
    expect(job.sent.filter((m) => m.cmd === 'download.stop')).toHaveLength(1)
    expect(job.sent.find((m) => m.cmd === 'download.stop')).toMatchObject({ hash: 'abc' })
    answer(job.sent[0]!.reqId, { ok: true, data: { success: false } })
    await run
  })

  test('pack, extract, clean and stop commands name the directory and file', () => {
    const { core, job } = fakeCore()
    const manager = core.downloadManager
    manager.packFormat('/d', 'g.zip', 'abc', 'pdf', ['u']).catch(() => {})
    manager.extractArchive('/d', 'g.zip').catch(() => {})
    manager.cleanTempFiles('/d', 'g.zip')
    manager.stopAll()
    manager.stopDownload('abc').catch(() => {})
    expect(job.sent.map(({ reqId: _reqId, ...rest }) => rest)).toEqual([{ cmd: 'download.packFormat', downloadDir: '/d', filename: 'g.zip', hash: 'abc', format: 'pdf', images: ['u'] }, { cmd: 'download.extractArchive', downloadDir: '/d', filename: 'g.zip' }, { cmd: 'download.cleanTempFiles', downloadDir: '/d', filename: 'g.zip' }, { cmd: 'download.stopAll' }, { cmd: 'download.stop', hash: 'abc' }])
    core.prepareForShutdown()
  })
})

describe('protocol helpers', () => {
  test('error text comes from an Error message or the value itself', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage('plain')).toBe('plain')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
  })

  test('replies are posted as result messages', () => {
    const posted: unknown[] = []
    const original = globalThis.postMessage
    globalThis.postMessage = ((message: unknown) => void posted.push(message)) as typeof postMessage
    try {
      ok('r1')
      ok('r2', { a: 1 })
      okValue('r3', false)
      fail('r4', 'bad')
      failCode('r5', 0x11)
    } finally {
      globalThis.postMessage = original
    }
    expect(posted).toEqual([
      { reqId: 'r1', type: 'result', ok: true, data: null },
      { reqId: 'r2', type: 'result', ok: true, data: { a: 1 } },
      { reqId: 'r3', type: 'result', ok: true, value: false },
      { reqId: 'r4', type: 'result', ok: false, error: 'bad' },
      { reqId: 'r5', type: 'result', ok: false, errorCode: 0x11 }
    ])
  })

  test('a flush sends the held report once and nothing when none is held', () => {
    const sent: number[] = []
    const throttle = new ProgressThrottle((done) => sent.push(done), 50)
    throttle.flush()
    throttle.report(1, 5)
    throttle.report(2, 5)
    throttle.flush()
    throttle.flush()
    // The first report goes out at once, the held second one on flush
    expect(sent).toEqual([1, 2])
  })
})

describe('worker scripts', () => {
  let dir: string
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-workers-'))
  })
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** Starts a worker script and returns a request function */
  function open(name: 'SessionWorker' | 'JobWorker', env: Record<string, string> = {}) {
    const worker = new Worker(path.join(import.meta.dir, '..', 'Server', 'Core', `${name}.ts`), {
      env: { ...process.env, NZIP_SESSION_DB: path.join(dir, `${name}-${Math.random().toString(36).slice(2)}.db`), NZIP_PROCESS_ID: 'proc-a', NZIP_VERSION: '9.9.9', ...env }
    })
    const waiting = new Map<string, (message: CoreResponse) => void>()
    const events: CoreResponse[] = []
    let closed!: () => void
    const closedPromise = new Promise<void>((resolve) => (closed = resolve))
    worker.addEventListener('message', (event: MessageEvent<CoreResponse | { type: 'closed' }>) => {
      if (event.data.type === 'closed') return closed()
      const message = event.data as CoreResponse
      if (message.type === 'result') waiting.get(message.reqId)?.(message)
      else events.push(message)
    })
    let counter = 0
    const request = (cmd: Omit<CoreCommand, 'reqId'>) =>
      new Promise<CoreResponse>((resolve) => {
        const reqId = `t${++counter}`
        waiting.set(reqId, resolve)
        worker.postMessage({ reqId, ...cmd })
      })
    return { worker, request, events, closed: closedPromise }
  }

  test('the session worker serves the session commands against its database', async () => {
    const { worker, request, closed } = open('SessionWorker')
    try {
      expect(await request({ cmd: 'ping' })).toMatchObject({ ok: true })
      expect(await request({ cmd: 'session.exists', hash: 'abc' })).toMatchObject({ ok: true, value: false })

      const created = await request({ cmd: 'session.getOrCreate', hash: 'abc', galleryId: '123' })
      expect(created.data).toMatchObject({ id: '123', hash: 'abc', downloadCompleted: false })
      expect(await request({ cmd: 'session.exists', hash: 'abc' })).toMatchObject({ value: true })

      await request({ cmd: 'session.update', hash: 'abc', data: { filename: 'g.zip', isAborting: true } })
      expect((await request({ cmd: 'session.get', hash: 'abc' })).data).toMatchObject({ filename: 'g.zip', isAborting: true })
      expect((await request({ cmd: 'session.getAll' })).data).toHaveLength(1)
      expect(await request({ cmd: 'session.update', hash: 'abc', data: { filename: 5 } })).toMatchObject({ ok: false, error: expect.stringContaining('invalid data') })

      expect(await request({ cmd: 'session.tryAcquireLock', hash: 'abc', processId: 'proc-a' })).toMatchObject({ value: true })
      expect(await request({ cmd: 'session.tryAcquireLock', hash: 'abc', processId: 'proc-b' })).toMatchObject({ value: false })
      expect(await request({ cmd: 'session.refreshLock', hash: 'abc', processId: 'proc-b' })).toMatchObject({ value: false })
      expect(await request({ cmd: 'session.refreshLock', hash: 'abc', processId: 'proc-a' })).toMatchObject({ value: true })
      await request({ cmd: 'session.releaseLock', hash: 'abc', processId: 'proc-a' })
      expect(await request({ cmd: 'session.tryAcquireLock', hash: 'abc', processId: 'proc-b' })).toMatchObject({ value: true })
      // A finished gallery is never locked again
      await request({ cmd: 'session.update', hash: 'abc', data: { downloadCompleted: true } })
      await request({ cmd: 'session.releaseLock', hash: 'abc', processId: 'proc-b' })
      expect(await request({ cmd: 'session.tryAcquireLock', hash: 'abc', processId: 'proc-a' })).toMatchObject({ value: false })

      await request({ cmd: 'session.touch', hash: 'abc' })
      await request({ cmd: 'session.delete', hash: 'abc' })
      expect(await request({ cmd: 'session.get', hash: 'abc' })).toMatchObject({ ok: true, data: null })

      expect(await request({ cmd: 'session.nope' })).toMatchObject({ ok: false, error: 'unknown command: session.nope' })
      expect(await request({ cmd: 'download.start' })).toMatchObject({ ok: false, error: 'unknown command: download.start' })

      const shutdown = await request({ cmd: 'shutdown' })
      expect(shutdown.ok).toBe(true)
      await closed
    } finally {
      worker.terminate()
    }
  })

  test('the job worker answers ping with the version and refuses unknown commands', async () => {
    const { worker, request } = open('JobWorker')
    try {
      expect(await request({ cmd: 'ping' })).toMatchObject({ ok: true, data: { version: '9.9.9' } })
      expect(await request({ cmd: 'session.get' })).toMatchObject({ ok: false, error: 'unknown command: session.get' })
      expect(await request({ cmd: 'download.hasActive', hash: 'abc' })).toMatchObject({ ok: true, value: false })
      expect(await request({ cmd: 'download.stop', hash: 'abc' })).toMatchObject({ ok: true })
      expect(await request({ cmd: 'download.stopAll' })).toMatchObject({ ok: true })
    } finally {
      worker.terminate()
    }
  })

  test('the job worker refuses a file name that leaves the download directory', async () => {
    const { worker, request } = open('JobWorker')
    try {
      for (const filename of ['', '..', '../x.zip', 'a/b.zip', 'a\\b.zip']) {
        expect(await request({ cmd: 'download.start', hash: 'abc', filename, downloadDir: dir, images: [] })).toMatchObject({ ok: false, errorCode: 0x01 })
        expect(await request({ cmd: 'download.packFormat', hash: 'abc', filename, downloadDir: dir, format: 'zip' })).toMatchObject({ ok: false, error: expect.stringContaining('invalid filename') })
        expect(await request({ cmd: 'download.extractArchive', filename, downloadDir: dir })).toMatchObject({ ok: false, error: expect.stringContaining('invalid filename') })
      }
    } finally {
      worker.terminate()
    }
  })

  test('the job worker packs a format from the pages on disk and reports a bad request as an error', async () => {
    const { worker, request } = open('JobWorker')
    const d = path.join(dir, 'job-pack')
    fs.mkdirSync(d, { recursive: true })
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7), Buffer.from([0xff, 0xd9])])
    fs.writeFileSync(path.join(d, '2.jpg'), jpeg)
    fs.writeFileSync(path.join(d, '10.jpg'), jpeg)
    fs.writeFileSync(path.join(d, '1.jpg'), jpeg)
    try {
      expect(await request({ cmd: 'download.packFormat', hash: 'abc', filename: 'g.zip', downloadDir: d, format: 'cbz', images: [] })).toMatchObject({ ok: true })
      const names = [...(await new Bun.Archive(Bun.file(path.join(d, 'g.cbz'))).files()).keys()]
      expect(names).toEqual(['01.jpg', '02.jpg', '10.jpg'])

      expect(await request({ cmd: 'download.packFormat', hash: 'abc', filename: 'g.zip', downloadDir: d, format: 'rar', images: [] })).toMatchObject({ ok: false, error: 'unsupported archive format: rar' })
      expect(await request({ cmd: 'download.packFormat', hash: 'abc', filename: 'g.zip', downloadDir: path.join(d, 'missing'), format: 'zip', images: [] })).toMatchObject({ ok: false })
      expect(await request({ cmd: 'download.extractArchive', filename: 'absent.zip', downloadDir: d })).toMatchObject({ ok: false, error: expect.stringContaining('open archive') })
    } finally {
      worker.terminate()
    }
  })

  test('the job worker cleans stale temp files and keeps pages', async () => {
    const { worker, request } = open('JobWorker')
    const d = path.join(dir, 'job-clean')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, '1.jpg'), 'page')
    fs.writeFileSync(path.join(d, 'old.tmp'), 'x')
    fs.writeFileSync(path.join(d, 'new.tmp'), 'x')
    const old = new Date(Date.now() - 60 * 60000)
    fs.utimesSync(path.join(d, 'old.tmp'), old, old)
    try {
      expect(await request({ cmd: 'download.cleanTempFiles', downloadDir: d, filename: 'g.zip' })).toMatchObject({ ok: true })
      expect(fs.readdirSync(d).sort()).toEqual(['1.jpg', 'new.tmp'])
    } finally {
      worker.terminate()
    }
  })

  test('the job worker runs a download to the end and shuts down once its jobs finish', async () => {
    const d = path.join(dir, 'job-download')
    fs.mkdirSync(d, { recursive: true })
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 3), Buffer.from([0xff, 0xd9])])
    const server = Bun.serve({ port: 0, fetch: () => new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } }) })
    const { worker, request, events, closed } = open('JobWorker')
    try {
      const images = [1, 2, 3].map((n) => `http://localhost:${server.port}/${n}.jpg`)
      const done = await request({ cmd: 'download.start', hash: 'abc', filename: 'g.zip', downloadDir: d, images, concurrentDownloads: 2 })
      expect(done).toMatchObject({ ok: true, data: { success: true } })
      expect(events.some((e) => e.type === 'packStart')).toBe(true)
      const progress = events.filter((e) => e.type === 'progress')
      expect(progress.at(-1)).toMatchObject({ completed: 3, total: 3 })
      expect([...(await new Bun.Archive(Bun.file(path.join(d, 'g.zip'))).files()).keys()]).toEqual(['1.jpg', '2.jpg', '3.jpg'])

      expect(await request({ cmd: 'shutdown' })).toMatchObject({ ok: true })
      await closed
    } finally {
      worker.terminate()
      server.stop(true)
    }
  })

  test('the job worker answers a download of pages nobody can serve with the no-pages code', async () => {
    const d = path.join(dir, 'job-gone')
    fs.mkdirSync(d, { recursive: true })
    const server = Bun.serve({ port: 0, fetch: () => new Response('gone', { status: 404 }) })
    const { worker, request } = open('JobWorker')
    try {
      const images = [1, 2].map((n) => `http://localhost:${server.port}/${n}.jpg`)
      expect(await request({ cmd: 'download.start', hash: 'abc', filename: 'g.zip', downloadDir: d, images })).toMatchObject({ ok: false, errorCode: 0x03 })
      expect(fs.existsSync(path.join(d, 'g.zip'))).toBe(false)
    } finally {
      worker.terminate()
      server.stop(true)
    }
  })
})
