import './env'
import { describe, expect, test } from 'bun:test'

import Config, { numberEnv, perWorker, oneOfEnv, parseBooleanEnv, parseListEnv, requireURL } from '../Config'

describe('Config', () => {
  test('loads with the test environment', () => {
    expect(Config.apiHost).toBe('https://api.example.test')
    expect(Config.shutdownBudgetMs).toBe(Config.drainTimeoutMs + 25000)
  })

  test('PDF builds default to one and accept a positive whole-number cap', () => {
    const read = (value: string, cluster = '1') =>
      Bun.spawnSync([process.execPath, '--no-env-file', '-e', "import Config from './Config'; console.log(Config.concurrentPDFBuilds)"], {
        env: { ...process.env, CONCURRENT_PDF_BUILDS: value, CLUSTER_COUNT: cluster }
      })
    expect(read('').stdout.toString().trim()).toBe('1')
    expect(read('3').stdout.toString().trim()).toBe('3')
    expect(read('4', '2').stdout.toString().trim()).toBe('2')
    expect(read('3', '2').stdout.toString().trim()).toBe('1')
    expect(read('0').stderr.toString()).toContain('CONCURRENT_PDF_BUILDS must be at least 1')
  })

  test('numbers: default when unset, the value when valid', () => {
    expect(numberEnv('X', 7, {}, {})).toBe(7)
    expect(numberEnv('X', 7, {}, { X: '  ' })).toBe(7)
    expect(numberEnv('X', 7, {}, { X: '2.5' })).toBe(2.5)
    expect(numberEnv('X', 7, { integer: true, min: 0 }, { X: '0' })).toBe(0)
  })

  test('numbers: a bad value names the variable', () => {
    expect(() => numberEnv('RATE_LIMIT', 10, {}, { RATE_LIMIT: '1O' })).toThrow('RATE_LIMIT must be a number')
    expect(() => numberEnv('PORT', 3000, { integer: true }, { PORT: '30.5' })).toThrow('PORT must be a whole number')
    expect(() => numberEnv('ARCHIVE_MAX_GB', 0, { min: 0 }, { ARCHIVE_MAX_GB: '-1' })).toThrow('ARCHIVE_MAX_GB must be at least 0')
    expect(() => numberEnv('PORT', 3000, { max: 65535 }, { PORT: '70000' })).toThrow('PORT must be at most 65535')
    expect(() => numberEnv('X', 1, {}, { X: 'Infinity' })).toThrow('X must be a number')
  })

  test('a cluster splits a per-instance limit between its workers, and 0 stays unlimited', () => {
    expect(perWorker(16, {})).toBe(16)
    expect(perWorker(16, { CLUSTER_COUNT: '1' })).toBe(16)
    expect(perWorker(16, { CLUSTER_COUNT: '4' })).toBe(4)
    expect(perWorker(4, { CLUSTER_COUNT: '4' })).toBe(1)
    expect(perWorker(10, { CLUSTER_COUNT: '4' })).toBe(2)
    expect(perWorker(2, { CLUSTER_COUNT: '4' })).toBe(1)
    expect(perWorker(0, { CLUSTER_COUNT: '4' })).toBe(0)
    expect(perWorker(16, { CLUSTER_COUNT: 'x' })).toBe(16)
  })

  test('URLs must be absolute and lose trailing slashes', () => {
    expect(requireURL('API_URL', { API_URL: 'https://a.test/' })).toBe('https://a.test')
    expect(() => requireURL('API_URL', {})).toThrow('API_URL is not set')
    expect(() => requireURL('IMAGE_URL', { IMAGE_URL: '/images' })).toThrow('IMAGE_URL must be an absolute URL')
  })

  test('booleans, lists and choices', () => {
    expect(parseBooleanEnv('Yes')).toBe(true)
    expect(parseBooleanEnv('0')).toBe(false)
    expect(parseBooleanEnv(undefined)).toBe(false)
    expect(parseListEnv(' 10.0.0.0/8, ,::1 ')).toEqual(['10.0.0.0/8', '::1'])
    expect(oneOfEnv('LOG_FORMAT', ['text', 'json'] as const, 'text', { LOG_FORMAT: 'JSON' })).toBe('json')
    expect(() => oneOfEnv('LOG_FORMAT', ['text', 'json'] as const, 'text', { LOG_FORMAT: 'xml' })).toThrow('LOG_FORMAT must be one of text, json')
  })
})
