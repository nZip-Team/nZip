import './env'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import Log, { clientTag } from '../Server/Tools/Log'
import { startInterval } from '../Server/Tools/Interval'
import TTLCache from '../Server/Tools/TTLCache'
import RateLimiter from '../Server/Tools/RateLimiter'
import { Counter, Gauge, Histogram, timeS3, s3Requests, registry } from '../Server/Tools/Metrics'

const root = import.meta.dir + '/..'

/** Runs a script in a fresh process, so Log reads the env it is given */
async function runScript(script: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', script], { cwd: root, env: { PATH: process.env['PATH'] ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' })
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { out, code }
}

describe('startInterval', () => {
  test('fires on wall-clock boundaries until stopped', async () => {
    let calls = 0
    const handle = startInterval(() => void calls++, 20)
    await Bun.sleep(110)
    handle.stop()
    const seen = calls
    expect(seen).toBeGreaterThanOrEqual(3)
    await Bun.sleep(60)
    expect(calls).toBe(seen)
  })

  test('an interval that is not positive and finite is refused', () => {
    for (const bad of [0, -5, NaN, Infinity]) expect(() => startInterval(() => {}, bad)).toThrow(/Invalid intervalMs/)
  })

  test('stopping from inside the callback ends it', async () => {
    let calls = 0
    const handle = startInterval(() => {
      calls++
      handle.stop()
    }, 15)
    await Bun.sleep(80)
    expect(calls).toBe(1)
  })

  test('a slow callback does not delay the next tick, and unref keeps the process free to exit', async () => {
    let running = 0
    let peak = 0
    const handle = startInterval(
      async () => {
        peak = Math.max(peak, ++running)
        await Bun.sleep(50)
        running--
      },
      20,
      { unref: true }
    )
    await Bun.sleep(100)
    handle.stop()
    expect(peak).toBeGreaterThan(1)

    const { out, code } = await runScript(
      `import { startInterval } from './Server/Tools/Interval'
startInterval(() => console.log('tick'), 60000, { unref: true })
console.log('done')`,
      {}
    )
    expect(code).toBe(0)
    expect(out.trim()).toBe('done')
  })
})

describe('TTLCache', () => {
  test('hits, expiry and sharing are reported to the lookup hook', async () => {
    const seen: string[] = []
    const cache = new TTLCache<number>(10, 40, (result) => seen.push(result))
    let loads = 0
    const load = async () => {
      await Bun.sleep(10)
      return ++loads
    }

    const [a, b] = await Promise.all([cache.get('k', load), cache.get('k', load)])
    expect([a, b]).toEqual([1, 1])
    expect(await cache.get('k', load)).toBe(1)
    expect(seen).toEqual(['miss', 'shared', 'hit'])

    await Bun.sleep(60)
    expect(await cache.get('k', load)).toBe(2)
    expect(seen.at(-1)).toBe('miss')
  })

  test('the least recently used entry goes first', async () => {
    const cache = new TTLCache<string>(2, 60000)
    await cache.get('a', async () => 'a')
    await cache.get('b', async () => 'b')
    await cache.get('a', async () => 'unused')
    await cache.get('c', async () => 'c')
    expect(cache.size).toBe(2)
    expect(await cache.get('a', async () => 'reloaded')).toBe('a')
    expect(await cache.get('b', async () => 'reloaded')).toBe('reloaded')
  })

  test('a failed load is not cached and every waiter sees it', async () => {
    const cache = new TTLCache<string>(5, 60000)
    let calls = 0
    const failing = async () => {
      calls++
      await Bun.sleep(5)
      throw new Error('upstream down')
    }
    const results = await Promise.allSettled([cache.get('k', failing), cache.get('k', failing)])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(calls).toBe(1)
    expect(cache.size).toBe(0)
    expect(await cache.get('k', async () => 'ok')).toBe('ok')
  })

  test('clear forgets every entry', async () => {
    const cache = new TTLCache<number>(5, 60000)
    await cache.get('k', async () => 1)
    cache.clear()
    expect(cache.size).toBe(0)
    expect(await cache.get('k', async () => 2)).toBe(2)
  })
})

describe('RateLimiter prefixes', () => {
  test('IPv6 shorthand, case and brackets land in the same /64 bucket', () => {
    const limiter = new RateLimiter(1, 60000)
    expect(limiter.allow('2001:db8:0:0:1:2:3:4')).toBe(true)
    expect(limiter.allow('2001:DB8::9')).toBe(false)
    expect(limiter.allow('[2001:db8::5]')).toBe(false)
    expect(limiter.allow('2001:db8::9%eth0')).toBe(false)
  })

  test('an empty address shares one bucket and an unparsable IPv4 gets its own', () => {
    const limiter = new RateLimiter(1, 60000)
    expect(limiter.allow('')).toBe(true)
    expect(limiter.allow('  ')).toBe(false)
    expect(limiter.allow('1.2.3')).toBe(true)
    expect(limiter.allow('1.2.3')).toBe(false)
    expect(limiter.allow('1.2.4')).toBe(true)
  })

  test('the wait for a token is whole seconds, rounded up', () => {
    const limiter = new RateLimiter(1, 1500)
    expect(limiter.getRetryAfterSeconds('5.5.5.5')).toBe(0)
    limiter.allow('5.5.5.5')
    limiter.allow('5.5.5.5')
    expect(limiter.getRetryAfterMs('5.5.5.5')).toBeGreaterThan(0)
    expect(limiter.getRetryAfterSeconds('5.5.5.5')).toBe(2)
  })
})

describe('clientTag', () => {
  test('a client gets the same short tag every time, and the address is not in it', () => {
    const tag = clientTag('203.0.113.9')
    expect(tag).toMatch(/^client:[0-9a-f]{10}$/)
    expect(clientTag('203.0.113.9')).toBe(tag)
    expect(clientTag('203.0.113.10')).not.toBe(tag)
    expect(tag).not.toContain('203.0.113')
  })

  test('no address is unknown', () => {
    expect(clientTag('')).toBe('unknown')
    expect(clientTag('unknown')).toBe('unknown')
  })

  test('salts differ per process unless LOG_CLIENT_SALT is set; LOG_CLIENT_IP shows the address', async () => {
    const script = `import { clientTag } from './Server/Tools/Log'; console.log(clientTag('203.0.113.9'))`
    const salted = { LOG_CLIENT_SALT: 'fixed' }
    const [one, two, other] = await Promise.all([runScript(script, salted), runScript(script, salted), runScript(script, { LOG_CLIENT_SALT: 'else' })])
    expect(one.out).toBe(two.out)
    expect(one.out).not.toBe(other.out)
    const raw = await runScript(script, { LOG_CLIENT_IP: 'yes' })
    expect(raw.out.trim()).toBe('203.0.113.9')
  })
})

describe('Log', () => {
  afterEach(() => {
    delete process.env['CLUSTER_ID']
    delete process.env['CLUSTER_COUNT']
  })

  test('each level prints its label and the content', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      Log.info('a')
      Log.success('b')
      Log.warn('c', 1)
      Log.error('d')
      Log.debug('e')
      const labels = spy.mock.calls.map((call) => String(call[0]).replace(/\x1b\[\d+m/g, ''))
      expect(labels).toEqual(['[Info]:', '[Success]:', '[Warn]:', '[Error]:', '[Debug]:'])
      expect(spy.mock.calls[2]!.slice(1)).toEqual(['c', 1])
    } finally {
      spy.mockRestore()
    }
  })

  test('a worker is tagged with its id, padded to the width of the worker count', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      process.env['CLUSTER_ID'] = '3'
      process.env['CLUSTER_COUNT'] = '12'
      Log.info('x')
      process.env['CLUSTER_COUNT'] = '4'
      Log.info('y')
      delete process.env['CLUSTER_COUNT']
      Log.infoLines(['z'])
      const heads = spy.mock.calls.map((call) => String(call[0]).replace(/\x1b\[\d+m/g, ''))
      expect(heads).toEqual(['[Info] [03]:', '[Info] [3]:', '[Info] [03]: z'])
    } finally {
      spy.mockRestore()
    }
  })

  test('the date is local time as YYYY-MM-DD HH:MM:SS unless LOG_DATETIME is false', () => {
    expect(Log.datetime()).toBe('')
    process.env['LOG_DATETIME'] = 'true'
    try {
      expect(Log.datetime()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    } finally {
      process.env['LOG_DATETIME'] = 'false'
    }
  })

  test('LOG_FORMAT=json writes one object per line with level, worker and message', async () => {
    const { out, code } = await runScript(
      `import Log from './Server/Tools/Log'
Log.info('plain', { a: 1 })
Log.error(new Error('bad'))
Log.infoLines(['one', 'two'])`,
      { LOG_FORMAT: 'json', CLUSTER_ID: '2' }
    )
    expect(code).toBe(0)
    const lines = out
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines.map((line) => [line.level, line.worker])).toEqual([
      ['info', 2],
      ['error', 2],
      ['info', 2],
      ['info', 2]
    ])
    expect(lines[0].msg).toContain('plain')
    expect(lines[0].msg).toContain('a: 1')
    expect(lines[1].msg).toContain('Error: bad')
    expect(lines.slice(2).map((line) => line.msg)).toEqual(['one', 'two'])
    expect(Number.isNaN(Date.parse(lines[0].time))).toBe(false)
  })

  test('LOG_FORMAT=json without a cluster carries no worker field', async () => {
    const { out } = await runScript(`import Log from './Server/Tools/Log'; Log.warn('w')`, { LOG_FORMAT: 'json' })
    expect(JSON.parse(out)).toMatchObject({ level: 'warn', msg: 'w' })
    expect(JSON.parse(out)).not.toHaveProperty('worker')
  })
})

describe('Metrics', () => {
  test('a gauge renders a number or labelled values, and a gauge that throws renders nothing', () => {
    expect(new Gauge('g_one', 'One', () => 7).render()).toEqual(['# HELP g_one One', '# TYPE g_one gauge', 'g_one 7'])
    expect(
      new Gauge('g_many', 'Many', () => [
        [{ kind: 'a' }, 1],
        [{ kind: 'b' }, 2]
      ])
        .render()
        .slice(2)
    ).toEqual(['g_many{kind="a"} 1', 'g_many{kind="b"} 2'])
    expect(
      new Gauge('g_bad', 'Bad', () => {
        throw new Error('gone')
      }).render()
    ).toEqual([])
  })

  test('counters read back by label set and add amounts', () => {
    const counter = new Counter('c_total', 'C')
    expect(counter.get()).toBe(0)
    counter.inc({ a: '1' }, 5)
    counter.inc({ a: '1' })
    expect(counter.get({ a: '1' })).toBe(6)
    expect(counter.get({ a: '2' })).toBe(0)
  })

  test('histogram series are kept apart and labels with a backslash or newline are escaped', () => {
    const histogram = new Histogram('h_seconds', 'H', [1])
    histogram.observe({ op: 'a\\b' }, 0.5)
    histogram.observe({ op: 'x\ny' }, 2)
    const text = histogram.render().join('\n')
    expect(text).toContain('h_seconds_bucket{op="a\\\\b",le="1"} 1')
    expect(text).toContain('h_seconds_bucket{op="x\\ny",le="1"} 0')
    expect(text).toContain('h_seconds_sum{op="x\\ny"} 2')
  })

  test('timeS3 counts the outcome and passes the result or the error on', async () => {
    const before = { ok: s3Requests.get({ op: 'probe', result: 'ok' }), error: s3Requests.get({ op: 'probe', result: 'error' }) }
    expect(await timeS3('probe', async () => 'value')).toBe('value')
    await expect(
      timeS3('probe', async () => {
        throw new Error('nope')
      })
    ).rejects.toThrow('nope')
    expect(s3Requests.get({ op: 'probe', result: 'ok' })).toBe(before.ok + 1)
    expect(s3Requests.get({ op: 'probe', result: 'error' })).toBe(before.error + 1)
    expect(registry.render()).toContain('nzip_s3_request_duration_seconds_count{op="probe"}')
  })

  test('the registry output ends with a newline and names every counter once', () => {
    const text = registry.render()
    expect(text.endsWith('\n')).toBe(true)
    expect(text.match(/# TYPE nzip_http_requests_total counter/g)).toHaveLength(1)
  })
})
