// Scratch space of the IPv6 parser; declared first because the private ranges below parse at load
const groups = new Uint16Array(8)
const words = new Int32Array(4)

/** An address as four 32-bit words, most significant first; IPv4 uses only w3 */
export type ParsedIPAddress = {
  family: 4 | 6
  normalized: string
  w0: number
  w1: number
  w2: number
  w3: number
}

export type TrustedProxyRule = {
  family: 4 | 6
  prefix: number
  n0: number
  n1: number
  n2: number
  n3: number
  m0: number
  m1: number
  m2: number
  m3: number
}

export function loadTrustedProxies(entries: string[], onInvalidEntry?: (entry: string, reason: string) => void): TrustedProxyRule[] {
  const rules: TrustedProxyRule[] = []

  for (const entry of entries) {
    const trimmed = entry.trim()
    if (!trimmed) {
      continue
    }

    try {
      if (trimmed.includes('/')) {
        const [rawAddress, rawPrefix] = trimmed.split('/', 2)
        const address = parseIPAddress(rawAddress)
        const prefix = Number.parseInt(rawPrefix, 10)
        const maxPrefix = address?.family === 4 ? 32 : 128

        if (!address || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
          throw new Error('invalid CIDR entry')
        }

        rules.push(makeRule(address, prefix))
      } else {
        const address = parseIPAddress(trimmed)

        if (!address) {
          throw new Error('invalid IP entry')
        }

        rules.push(makeRule(address, address.family === 4 ? 32 : 128))
      }
    } catch (error) {
      onInvalidEntry?.(trimmed, error instanceof Error ? error.message : String(error))
    }
  }

  return rules
}

export function isTrustedProxy(address: ParsedIPAddress, rules: TrustedProxyRule[]): boolean {
  for (const rule of rules) {
    if (rule.family !== address.family) {
      continue
    }

    if ((address.w3 & rule.m3) !== rule.n3) {
      continue
    }

    if (rule.family === 4 || ((address.w0 & rule.m0) === rule.n0 && (address.w1 & rule.m1) === rule.n1 && (address.w2 & rule.m2) === rule.n2)) {
      return true
    }
  }

  return false
}

export function isLoopbackAddress(value: string | ParsedIPAddress | undefined | null): boolean {
  const address = typeof value === 'string' ? parseIPAddress(value) : value

  if (!address) {
    return false
  }

  if (address.family === 4) {
    return address.normalized === '127.0.0.1'
  }

  return address.normalized === '::1'
}

const PRIVATE_RANGES = loadTrustedProxies(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'])

/** Loopback, RFC 1918, link-local and IPv6 unique-local addresses */
export function isPrivateAddress(value: string | ParsedIPAddress | undefined | null): boolean {
  const address = typeof value === 'string' ? parseIPAddress(value) : value
  if (!address) return false
  return isTrustedProxy(address, PRIVATE_RANGES)
}

/** What one subscriber holds: the address for IPv4, the /64 for IPv6, inside which one host rotates through addresses */
export function subscriberKey(ip: string): string {
  const address = parseIPAddress(ip)
  if (!address || address.family === 4) return ip
  const groups = (word: number) => `${(word >>> 16).toString(16)}:${(word & 0xffff).toString(16)}`
  return `${groups(address.w0)}:${groups(address.w1)}::/64`
}

export function parseIPAddress(value: string | undefined | null): ParsedIPAddress | null {
  if (!value) {
    return null
  }

  let normalized = value.trim()
  if (!normalized) {
    return null
  }

  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1)
  }

  const zoneIndex = normalized.indexOf('%')
  if (zoneIndex !== -1) {
    normalized = normalized.slice(0, zoneIndex)
  }

  if (normalized.length > 7 && normalized.charCodeAt(0) === 58 && normalized.slice(0, 7).toLowerCase() === '::ffff:') {
    const mapped = parseIPv4Address(normalized.slice(7))
    if (mapped !== -1) {
      return { family: 4, normalized: normalized.slice(7), w0: 0, w1: 0, w2: 0, w3: mapped | 0 }
    }
  }

  const ipv4Value = parseIPv4Address(normalized)
  if (ipv4Value !== -1) {
    return { family: 4, normalized, w0: 0, w1: 0, w2: 0, w3: ipv4Value | 0 }
  }

  if (parseIPv6Address(normalized)) {
    return { family: 6, normalized: normalized.toLowerCase(), w0: words[0], w1: words[1], w2: words[2], w3: words[3] }
  }

  return null
}

/** Four decimal octets of one to three digits as an unsigned 32-bit number, or -1 */
function parseIPv4Address(value: string): number {
  let result = 0
  let octets = 0
  let digits = 0
  let octet = 0

  for (let i = 0; i <= value.length; i++) {
    const code = i < value.length ? value.charCodeAt(i) : 46
    if (code >= 48 && code <= 57) {
      if (++digits > 3) {
        return -1
      }
      octet = octet * 10 + code - 48
    } else if (code === 46 && digits > 0 && octet <= 255) {
      result = result * 256 + octet
      octets++
      digits = 0
      octet = 0
    } else {
      return -1
    }
  }

  return octets === 4 ? result : -1
}

/** Fills `words` from an IPv6 address: hex groups, one optional `::`, an optional IPv4 tail before the end or the `::` */
function parseIPv6Address(value: string): boolean {
  const length = value.length
  let count = 0
  let gap = -1
  let i = 0

  if (value.charCodeAt(0) === 58) {
    if (value.charCodeAt(1) !== 58) {
      return false
    }
    gap = 0
    i = 2
  }

  while (i < length) {
    let end = value.indexOf(':', i)
    if (end === -1) {
      end = length
    }

    const size = end - i
    if (size === 0 || count >= 8) {
      return false
    }

    const dot = value.indexOf('.', i)
    if (dot !== -1 && dot < end) {
      const ipv4 = parseIPv4Address(value.slice(i, end))
      if (ipv4 === -1 || count > 6 || (end < length && value.charCodeAt(end + 1) !== 58)) {
        return false
      }
      groups[count++] = ipv4 >>> 16
      groups[count++] = ipv4 & 0xffff
    } else {
      if (size > 4) {
        return false
      }
      let group = 0
      for (let k = i; k < end; k++) {
        const digit = hexValue(value.charCodeAt(k))
        if (digit === -1) {
          return false
        }
        group = group * 16 + digit
      }
      groups[count++] = group
    }

    if (end === length) {
      break
    }

    if (value.charCodeAt(end + 1) === 58) {
      if (gap !== -1) {
        return false
      }
      gap = count
      i = end + 2
    } else {
      i = end + 1
      if (i === length) {
        return false
      }
    }
  }

  const missing = 8 - count
  if (gap === -1 ? missing !== 0 : missing < 1) {
    return false
  }

  for (let k = 0; k < 4; k++) {
    words[k] = (groupAt(2 * k, gap, missing) << 16) | groupAt(2 * k + 1, gap, missing)
  }
  return true
}

function groupAt(index: number, gap: number, missing: number): number {
  if (gap === -1 || index < gap) {
    return groups[index]
  }
  return index < gap + missing ? 0 : groups[index - missing]
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return -1
}

function makeRule(address: ParsedIPAddress, prefix: number): TrustedProxyRule {
  const ipv4 = address.family === 4
  const m0 = ipv4 ? 0 : wordMask(prefix)
  const m1 = ipv4 ? 0 : wordMask(prefix - 32)
  const m2 = ipv4 ? 0 : wordMask(prefix - 64)
  const m3 = wordMask(ipv4 ? prefix : prefix - 96)
  return { family: address.family, prefix, n0: address.w0 & m0, n1: address.w1 & m1, n2: address.w2 & m2, n3: address.w3 & m3, m0, m1, m2, m3 }
}

/** Mask for the leading `bits` bits of one 32-bit word */
function wordMask(bits: number): number {
  if (bits <= 0) {
    return 0
  }
  return bits >= 32 ? -1 : -1 << (32 - bits)
}
