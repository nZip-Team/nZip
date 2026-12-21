import './env'
import { describe, expect, test } from 'bun:test'

import { isTrustedProxy, loadTrustedProxies, parseIPAddress } from '../Server/Tools/TrustedProxy'

// The BigInt implementation the word-based parser replaced
function referenceParse(value: string): { family: 4 | 6; normalized: string; value: bigint } | null {
  let normalized = value.trim()
  if (!normalized) return null
  if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1)
  const zone = normalized.indexOf('%')
  if (zone !== -1) normalized = normalized.slice(0, zone)
  const mapped = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  if (mapped) normalized = mapped[1]!
  const v4 = referenceV4(normalized)
  if (v4 !== null) return { family: 4, normalized, value: v4 }
  const v6 = referenceV6(normalized)
  if (v6 !== null) return { family: 6, normalized: normalized.toLowerCase(), value: v6 }
  return null
}

function referenceV4(value: string): bigint | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  let result = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null
    result = (result << 8n) | BigInt(Number(part))
  }
  return result
}

function referenceSide(side: string): number[] | null {
  if (!side) return []
  const groups: number[] = []
  const tokens = side.split(':')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (!token) return null
    if (token.includes('.')) {
      const v4 = i === tokens.length - 1 ? referenceV4(token) : null
      if (v4 === null) return null
      groups.push(Number(v4 >> 16n), Number(v4 & 0xffffn))
    } else if (/^[0-9a-fA-F]{1,4}$/.test(token)) {
      groups.push(parseInt(token, 16))
    } else {
      return null
    }
  }
  return groups
}

function referenceV6(value: string): bigint | null {
  const parts = value.split('::')
  if (parts.length > 2) return null
  const left = referenceSide(parts[0] || '')
  const right = referenceSide(parts.length === 2 ? parts[1] || '' : '')
  if (!left || !right) return null
  let groups = left
  if (parts.length === 2) {
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...new Array(missing).fill(0), ...right]
  }
  if (groups.length !== 8) return null
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n)
}

function referenceMatch(address: { family: 4 | 6; value: bigint }, entries: string[]): boolean {
  return entries.some((entry) => {
    const [text, bits] = entry.split('/')
    const rule = referenceParse(text!)!
    const max = rule.family === 4 ? 32 : 128
    const prefix = bits === undefined ? max : Number(bits)
    if (rule.family !== address.family) return false
    const shift = BigInt(max - prefix)
    return address.value >> shift === rule.value >> shift
  })
}

let seed = 20261220
const random = (n: number) => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed % n
}
const pick = <T>(list: T[]) => list[random(list.length)]!
const hex = () => random(65536).toString(16)

const addresses = (): string => {
  const kinds = [() => `${random(256)}.${random(256)}.${random(256)}.${random(256)}`, () => `10.${random(256)}.${random(256)}.${random(256)}`, () => `172.${random(40)}.${random(256)}.${random(256)}`, () => `192.168.${random(256)}.${random(256)}`, () => `::ffff:${random(256)}.${random(4)}.${random(256)}.1`, () => `::ffff:${hex()}:${hex()}`, () => `${pick(['fe80', 'fc00', 'fd12', '2001:db8', '2a00', '::1'])}::${hex()}:${hex()}`, () => Array.from({ length: 8 }, hex).join(':'), () => `${hex()}:${hex()}::${random(256)}.${random(256)}.1.2`, () => pick(['::', '::1', '1::', '1:2:3:4:5:6:7::', '::2:3:4:5:6:7:8', '1::2::3', ':::', '1:2:3', '1.2.3', '256.1.1.1', '01.002.3.4', '1.2.3.4.5', '[::1]', 'fe80::1%eth0', 'g::1', '12345::1', ''])]
  return pick(kinds)()
}

describe('parseIPAddress against the BigInt reference', () => {
  test('family and normalized form agree over many addresses', () => {
    let valid = 0
    for (let i = 0; i < 20000; i++) {
      const text = addresses()
      const expected = referenceParse(text)
      const actual = parseIPAddress(text)
      expect(actual === null).toBe(expected === null)
      if (expected && actual) {
        valid++
        expect([actual.family, actual.normalized]).toEqual([expected.family, expected.normalized])
      }
    }
    expect(valid).toBeGreaterThan(10000)
  })

  test('IPv4-mapped IPv6 reads as IPv4', () => {
    expect(parseIPAddress('::ffff:10.1.2.3')).toMatchObject({ family: 4, normalized: '10.1.2.3' })
    expect(parseIPAddress('::FFFF:10.1.2.3')).toMatchObject({ family: 4, normalized: '10.1.2.3' })
    expect(parseIPAddress('::ffff:0a01:0203')).toMatchObject({ family: 6 })
  })
})

describe('isTrustedProxy against the BigInt reference', () => {
  const entries = ['10.0.0.0/8', '172.16.0.0/12', '192.168.1.0/24', '203.0.113.7', '127.0.0.0/8', '0.0.0.0/0', '2001:db8::/32', 'fc00::/7', 'fe80::/10', '::1', '2a00:1450:4000::/36', '2001:db8:1:2::/64', '2001:db8::5/128']
  const subsets = [entries.slice(0, 4), entries.slice(4, 5), entries.slice(5, 6), entries.slice(6), entries.slice(0, 4).concat(entries.slice(6, 9)), entries]

  test('every prefix length matches', () => {
    for (const subset of subsets) {
      const rules = loadTrustedProxies(subset)
      expect(rules).toHaveLength(subset.length)
      for (let i = 0; i < 6000; i++) {
        const text = addresses()
        const address = parseIPAddress(text)
        if (!address) continue
        expect(isTrustedProxy(address, rules)).toBe(referenceMatch(referenceParse(text)!, subset))
      }
    }
  })

  test('boundaries of a prefix', () => {
    const rules = loadTrustedProxies(['172.16.0.0/12', '2001:db8::/33'])
    const trusted = (text: string) => isTrustedProxy(parseIPAddress(text)!, rules)
    expect(trusted('172.16.0.0')).toBe(true)
    expect(trusted('172.31.255.255')).toBe(true)
    expect(trusted('172.32.0.0')).toBe(false)
    expect(trusted('172.15.255.255')).toBe(false)
    expect(trusted('2001:db8:7fff:ffff::1')).toBe(true)
    expect(trusted('2001:db8:8000::1')).toBe(false)
    expect(trusted('::ffff:172.20.1.1')).toBe(true)
  })
})
