import type { Context } from 'hono'
import { getConnInfo } from '@hono/bun'

import Config from '../../Config'

import Log from './Log'
import { isPrivateAddress, isTrustedProxy, loadTrustedProxies, parseIPAddress, type ParsedIPAddress, type TrustedProxyRule } from './TrustedProxy'

const trustedProxyRules = loadTrustedProxies(Config.trustedProxies, (entry, reason) => {
  Log.warn(`Ignoring invalid TRUSTED_PROXIES entry "${entry}": ${reason}`)
})

if (Config.trustXForwardedFor && trustedProxyRules.length === 0) {
  Log.warn('TRUST_X_FORWARDED_FOR is enabled, but TRUSTED_PROXIES is empty or invalid; X-Forwarded-For will be ignored')
}

export interface ClientIPOptions {
  trustXForwardedFor: boolean
  rules: TrustedProxyRule[]
}

/**
 * Resolve the client address of a request
 * @param remote Address of the TCP peer
 * @param header Reads a request header
 * @param options Which peers may name the client
 * @returns The normalized client address, or 'unknown'
 */
export function resolveClientIP(remote: string | undefined, header: (name: string) => string | undefined, options: ClientIPOptions): string {
  const remoteAddress = parseIPAddress(remote)

  if (options.trustXForwardedFor && remoteAddress && isTrustedProxy(remoteAddress, options.rules)) {
    // Set by Cloudflare, not the visitor
    const cloudflare = parseIPAddress(header('CF-Connecting-IP'))
    if (cloudflare) return cloudflare.normalized

    // Visitors can prepend their own entries: use the last address that is not our proxy
    const forwardedFor = header('X-Forwarded-For')
    if (forwardedFor) {
      let first: ParsedIPAddress | null = null
      let end = forwardedFor.length
      while (end >= 0) {
        const start = end === 0 ? 0 : forwardedFor.lastIndexOf(',', end - 1) + 1
        const entry = parseIPAddress(forwardedFor.slice(start, end))
        if (entry) {
          if (!isTrustedProxy(entry, options.rules)) return entry.normalized
          first = entry
        }
        end = start - 1
      }
      if (first) return first.normalized
    }
  }

  return remoteAddress?.normalized || 'unknown'
}

// Visitors come back: the tag of a peer and its forwarding headers is worked out once. A visitor can send
// headers of any length, so longer ones are worked out each time instead of kept.
const TAG_MEMO_MAX = 10000
const TAG_KEY_MAX = 256

/**
 * Remembers the log tag of the client behind a peer and its forwarding headers
 * @param options Which peers may name the client
 * @param tag Turns a client address into its log tag
 * @returns A function giving the tag of a peer address and the request headers
 */
export function createClientTagger(options: ClientIPOptions, tag: (ip: string) => string): (remote: string | undefined, headers: Headers) => string {
  const tags = new Map<string, string>()
  return (remote, headers) => {
    const key = `${remote}|${headers.get('cf-connecting-ip')}|${headers.get('x-forwarded-for')}`
    const known = tags.get(key)
    if (known !== undefined) return known

    const found = tag(resolveClientIP(remote, (name) => headers.get(name) ?? undefined, options))
    if (key.length <= TAG_KEY_MAX) {
      if (tags.size >= TAG_MEMO_MAX) tags.clear()
      tags.set(key, found)
    }
    return found
  }
}

/** Address of the TCP peer; Bun loses it once the response is sent */
export function getRemoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address
  } catch {
    return undefined
  }
}

/**
 * Get the IP address of the client
 * @param c Context containing request and response information
 * @returns The IP address as a string
 */
export function getIP(c: Context): string {
  try {
    return resolveClientIP(getRemoteAddress(c), (name) => c.req.header(name), { trustXForwardedFor: Config.trustXForwardedFor, rules: trustedProxyRules })
  } catch {
    return 'unknown'
  }
}

/** Requests through the Cloudflare tunnel carry CF-Connecting-IP; internal endpoints answer only the LAN */
export function isInternalRequest(c: Context): boolean {
  if (c.req.header('CF-Connecting-IP')) return false
  return isPrivateAddress(getRemoteAddress(c)) && isPrivateAddress(getIP(c))
}
