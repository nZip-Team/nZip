import { version } from './package.json'

type Env = Record<string, string | undefined>

// An empty or relative value must fail at start, not later as broken image URLs
export function requireURL(name: string, env: Env = process.env): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is not set`)

  try {
    new URL(value)
  } catch {
    throw new Error(`${name} must be an absolute URL, got ${JSON.stringify(value)}`)
  }

  return value.replace(/\/+$/, '')
}

export function parseBooleanEnv(value: string | undefined): boolean {
  if (!value) return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

/** A boolean that defaults to `fallback`; an unrecognised value stops the start */
export function booleanEnv(name: string, fallback: boolean, env: Env = process.env): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  throw new Error(`${name} must be true or false, got ${JSON.stringify(raw)}`)
}

export function parseListEnv(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/** A typo such as RATE_LIMIT=1O must stop the start, not become NaN and disable a limit */
export function numberEnv(name: string, fallback: number, options: { integer?: boolean; min?: number; max?: number } = {}, env: Env = process.env): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback

  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`)
  if (options.integer && !Number.isInteger(value)) throw new Error(`${name} must be a whole number, got ${JSON.stringify(raw)}`)
  if (options.min !== undefined && value < options.min) throw new Error(`${name} must be at least ${options.min}, got ${value}`)
  if (options.max !== undefined && value > options.max) throw new Error(`${name} must be at most ${options.max}, got ${value}`)
  return value
}

export function oneOfEnv<T extends string>(name: string, allowed: readonly T[], fallback: T, env: Env = process.env): T {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  const match = allowed.find((value) => value === raw)
  if (!match) throw new Error(`${name} must be one of ${allowed.join(', ')}, got ${JSON.stringify(raw)}`)
  return match
}

/** A limit per instance, shared by the workers of a cluster: each worker gets its share, at least 1; 0 stays unlimited */
export function perWorker(limit: number, env: Env = process.env): number {
  const workers = Number(env['CLUSTER_COUNT'])
  if (limit <= 0 || !Number.isInteger(workers) || workers <= 1) return limit
  return Math.max(1, Math.floor(limit / workers))
}

/** 0 stays off; a run of one gallery is every start, so the smallest threshold is 2, also after the split between workers */
export function sequentialThreshold(value: number): number {
  return value > 0 ? Math.max(2, perWorker(value)) : 0
}

const drainTimeoutMs = numberEnv('DRAIN_TIMEOUT_SECONDS', 60, { min: 0 }) * 1000

export default {
  version,

  httpHost: process.env['HOST'] || 'http://localhost',
  httpPort: numberEnv('PORT', 3000, { integer: true, min: 1, max: 65535 }),

  apiHost: requireURL('API_URL'),
  imageHost: requireURL('IMAGE_URL'),

  concurrentImageDownloads: numberEnv('CONCURRENT_IMAGE_DOWNLOADS', 32, { integer: true, min: 1 }),
  concurrentPDFBuilds: perWorker(numberEnv('CONCURRENT_PDF_BUILDS', 1, { integer: true, min: 1 })),
  rateLimit: numberEnv('RATE_LIMIT', 10, { integer: true, min: 0 }),
  // A client that retries this many refused WebSocket upgrades within a minute before its Retry-After is over is blocked for WS_BLOCK_SECONDS; 0 = never block
  wsBlockRejects: numberEnv('WS_BLOCK_REJECTS', 5, { integer: true, min: 0 }),
  wsBlockSeconds: numberEnv('WS_BLOCK_SECONDS', 600, { integer: true, min: 1 }),
  searchRateLimit: numberEnv('SEARCH_RATE_LIMIT', 20, { min: 0 }),
  searchHourlyLimit: numberEnv('SEARCH_HOURLY_LIMIT', 300, { integer: true, min: 0 }),

  // Per instance, split between the workers of a cluster; 0 = no limit. Downloads over a limit wait in line
  maxActiveDownloads: perWorker(numberEnv('MAX_ACTIVE_DOWNLOADS', 16, { integer: true, min: 0 })),
  maxDownloadsPerIP: perWorker(numberEnv('MAX_DOWNLOADS_PER_IP', 4, { integer: true, min: 0 })),
  // File links: requests for archives that do not exist, per minute per client; open streams per client; 0 = no limit
  downloadMissLimit: numberEnv('DOWNLOAD_MISS_LIMIT', 30, { integer: true, min: 0 }),
  maxStreamsPerIP: numberEnv('MAX_STREAMS_PER_IP', 16, { integer: true, min: 0 }),
  // Galleries with more pages are refused
  maxGalleryPages: numberEnv('MAX_GALLERY_PAGES', 5000, { integer: true, min: 1, max: 65535 }),
  // Heavy clients, both off at 0. Per instance, split between the workers of a cluster.
  // Downloads one client may start per rolling hour (archives already stored do not count); over it a start is refused with an error
  maxDownloadsPerIPHour: perWorker(numberEnv('MAX_DOWNLOADS_PER_IP_HOUR', 0, { integer: true, min: 0, max: 1000 })),
  // A client that starts this many galleries with ascending ids within an hour waits behind every other start in the download queue (at least 2)
  crawlerSequentialThreshold: sequentialThreshold(numberEnv('CRAWLER_SEQUENTIAL_THRESHOLD', 0, { integer: true, min: 0 })),

  analytics: process.env['ANALYTICS'] || '',

  // Empty = derived from API_URL, IMAGE_URL and ANALYTICS; "off" sends none
  contentSecurityPolicy: process.env['CONTENT_SECURITY_POLICY']?.trim() || '',

  trustXForwardedFor: parseBooleanEnv(process.env['TRUST_X_FORWARDED_FOR']),
  trustedProxies: parseListEnv(process.env['TRUSTED_PROXIES']),

  logFormat: oneOfEnv('LOG_FORMAT', ['text', 'json'] as const, 'text'),

  // Local disk only when S3_BUCKET is empty
  s3: {
    endpoint: process.env['S3_ENDPOINT'] || '',
    bucket: process.env['S3_BUCKET'] || '',
    region: process.env['S3_REGION'] || 'us-east-1',
    accessKeyId: process.env['S3_ACCESS_KEY_ID'] || '',
    secretAccessKey: process.env['S3_SECRET_ACCESS_KEY'] || '',
    prefix: (process.env['S3_PREFIX'] || '').replace(/^\/+|\/+$/g, ''),
    virtualHostedStyle: parseBooleanEnv(process.env['S3_VIRTUAL_HOSTED_STYLE']),
    // An archive up to this size is one PUT (Bun's default is 5 MB parts: create + parts + complete, and a block per part in Garage)
    partSizeMB: numberEnv('S3_PART_SIZE_MB', 64, { integer: true, min: 5, max: 5120 }),
    // The wait for the bucket's answer when a download starts; after it the archive counts as not stored and the download proceeds. 0 = wait for the answer
    lookupTimeoutMs: numberEnv('S3_LOOKUP_TIMEOUT_MS', 1500, { integer: true, min: 0 }),
    // Uploads running at once per instance; the rest wait
    uploadConcurrency: numberEnv('S3_UPLOAD_CONCURRENCY', 3, { integer: true, min: 1 }),
    // No uploads and no evictions: finished archives stay on local disk until their session ends (lets a busy bucket catch up)
    uploadsPaused: parseBooleanEnv(process.env['S3_UPLOADS_PAUSED'])
  },

  // 0 = never evict / no cap
  archiveRetentionDays: numberEnv('ARCHIVE_RETENTION_DAYS', 7, { min: 0 }),
  archiveMaxGB: numberEnv('ARCHIVE_MAX_GB', 0, { min: 0 }),
  // Sync a finished archive to disk before it is renamed in; ZFS orders a rename after the write on its own, so false saves the wait there
  archiveFsync: booleanEnv('ARCHIVE_FSYNC', true),

  drainTimeoutMs,
  // Whole shutdown: drain, then running file downloads (15 s more), then the core. stop_grace_period must be longer
  shutdownBudgetMs: drainTimeoutMs + 25000,

  // Bracket access on purpose: Bun.build replaces the dot form with the build's mode, which made every image "development"
  development: process.env['NODE_ENV'] === 'development'
}
