import './env'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

import { Core } from '../Server/Modules/Core'

let root: string

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-ping-test-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('core ping', () => {
  test('a success is reused for a second and calls in flight share one round trip', async () => {
    const core = new Core()
    ;(core as unknown as { dbPath: string }).dbPath = path.join(root, 'sessions.db')
    await core.start()
    try {
      const calls = spyOn(core as unknown as { callStreaming: () => Promise<unknown> }, 'callStreaming')
      expect(await Promise.all([core.ping(), core.ping(), core.ping()])).toEqual([true, true, true])
      expect(calls).toHaveBeenCalledTimes(2)
      expect(await core.ping()).toBe(true)
      expect(calls).toHaveBeenCalledTimes(2)

      await Bun.sleep(1100)
      expect(await core.ping()).toBe(true)
      expect(calls).toHaveBeenCalledTimes(4)
    } finally {
      await core.close(1000)
    }
  })

  test('a dying worker fails the next ping at once', async () => {
    const core = new Core()
    const internals = core as unknown as { dbPath: string; restartRetryMs: number; workers: Map<string, { worker: Worker }> }
    internals.dbPath = path.join(root, 'sessions2.db')
    internals.restartRetryMs = 50
    await core.start()
    try {
      expect(await core.ping()).toBe(true)
      internals.workers.get('JobWorker')!.worker.terminate()
      for (let i = 0; i < 100 && core.isAlive(); i++) await Bun.sleep(10)
      expect(await core.ping()).toBe(false)
    } finally {
      await core.close(1000)
    }
  })

  test('a failed round trip is not remembered', async () => {
    const core = new Core()
    ;(core as unknown as { dbPath: string }).dbPath = path.join(root, 'sessions3.db')
    await core.start()
    try {
      const calls = spyOn(core as unknown as { callStreaming: () => Promise<unknown> }, 'callStreaming')
      calls.mockRejectedValueOnce(new Error('timeout'))
      expect(await core.ping()).toBe(false)
      expect(await core.ping()).toBe(true)
    } finally {
      await core.close(1000)
    }
  })
})
