import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

// Cluster.ts with two workers on one port, in a project directory of its own
const PORT = 3532
const base = `http://localhost:${PORT}`
const repo = path.join(import.meta.dir, '..')

let project: string
let proc: ReturnType<typeof Bun.spawn>
let output = ''

const get = (pathname: string) => fetch(base + pathname, { redirect: 'manual' })

async function waitFor(check: () => Promise<boolean> | boolean, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await Promise.resolve(check()).catch(() => false)) return true
    await Bun.sleep(50)
  }
  return false
}

/** Process ids of the workers the cluster started */
function workers(): number[] {
  const result = Bun.spawnSync(['pgrep', '-P', String(proc.pid)])
  return result.stdout
    .toString()
    .split('\n')
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b)
}

beforeAll(async () => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-cluster-'))
  // The bundle is built into App/Scripts of the project, so the rest of App is linked
  fs.mkdirSync(path.join(project, 'App'))
  for (const entry of fs.readdirSync(path.join(repo, 'App'))) {
    if (entry !== 'Scripts') fs.symlinkSync(path.join(repo, 'App', entry), path.join(project, 'App', entry))
  }
  fs.mkdirSync(path.join(project, 'Server', 'Cache'), { recursive: true })
  fs.symlinkSync(path.join(repo, 'Server', 'Scripts'), path.join(project, 'Server', 'Scripts'))
  fs.symlinkSync(path.join(repo, 'tsconfig.json'), path.join(project, 'tsconfig.json'))
  // The workers start ./Main.ts of the working directory
  fs.symlinkSync(path.join(repo, 'Main.ts'), path.join(project, 'Main.ts'))

  proc = Bun.spawn([process.execPath, '--no-env-file', path.join(repo, 'Cluster.ts'), '2'], {
    cwd: project,
    env: {
      PATH: `${path.dirname(process.execPath)}:${process.env['PATH'] ?? ''}`,
      PORT: String(PORT),
      HOST: base,
      API_URL: 'http://localhost:3533',
      IMAGE_URL: 'https://images.example.test',
      DRAIN_TIMEOUT_SECONDS: '1',
      LOG_DATETIME: 'false'
    },
    stdout: 'pipe',
    stderr: 'pipe'
  })
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of stream) output += decoder.decode(chunk)
    })()
  }
  const up = await waitFor(async () => (await get('/healthz')).status === 200 && workers().length === 2)
  if (!up) throw new Error(`cluster did not start:\n${output}`)
}, 40000)

afterAll(async () => {
  if (proc.exitCode === null) {
    for (const pid of workers()) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone
      }
    }
    proc.kill('SIGKILL')
  }
  await proc.exited
  fs.rmSync(project, { recursive: true, force: true })
})

describe('cluster', () => {
  test('the bundle is built once before the workers start, and each worker knows its place', () => {
    expect(output.match(/Bundling Scripts/g)).toHaveLength(1)
    expect(fs.existsSync(path.join(project, 'App', 'Scripts', 'manifest.json'))).toBe(true)
    expect(output).toContain('[0]')
    expect(output).toContain('[1]')
  })

  test('both workers serve the same port', async () => {
    const statuses = await Promise.all(Array.from({ length: 10 }, async () => (await get('/')).status))
    expect(statuses.every((status) => status === 200)).toBe(true)
  })

  test('a worker that dies is replaced, and the site stays up', async () => {
    const before = workers()
    expect(before).toHaveLength(2)
    process.kill(before[0]!, 'SIGKILL')

    expect(await waitFor(() => output.includes('exited (code=null, signal=SIGKILL), restarting'))).toBe(true)
    expect((await get('/healthz')).status).toBe(200)

    expect(
      await waitFor(async () => {
        const now = workers()
        return now.length === 2 && !now.includes(before[0]!) && (await get('/healthz')).status === 200
      })
    ).toBe(true)
  }, 40000)

  test('a signal stops every worker and the cluster exits cleanly', async () => {
    proc.kill('SIGTERM')
    const code = await Promise.race([proc.exited, Bun.sleep(40000).then(() => -1)])
    expect(code).toBe(0)
    expect(output).toContain('shutting down cluster gracefully')
    expect(output).toContain('All workers stopped')
    expect(output).not.toContain('Force killing')
    expect(workers()).toEqual([])
    await expect(get('/healthz')).rejects.toThrow()
  }, 60000)
})
