/**
 * Prometheus text exposition, without a client library.
 * Counters and histograms are per process; gauges are read when scraped.
 */

type Labels = Record<string, string>

// Callers pass the same few label sets again and again; the rendered key of each is kept
const KEY_MEMO_MAX = 2000
const keyMemo = new Map<string, string>()

function labelKey(labels: Labels): string {
  let memoKey = ''
  for (const name in labels) memoKey += `${name}\0${labels[name]}\0`
  const known = keyMemo.get(memoKey)
  if (known !== undefined) return known

  const names = Object.keys(labels).sort()
  const key = names.length === 0 ? '' : `{${names.map((name) => `${name}="${escapeLabel(labels[name] ?? '')}"`).join(',')}}`
  if (keyMemo.size >= KEY_MEMO_MAX) keyMemo.clear()
  keyMemo.set(memoKey, key)
  return key
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

function withLabel(key: string, name: string, value: string): string {
  const pair = `${name}="${escapeLabel(value)}"`
  return key ? `${key.slice(0, -1)},${pair}}` : `{${pair}}`
}

interface Metric {
  render(): string[]
}

export class Counter implements Metric {
  private values = new Map<string, number>()

  constructor(
    readonly name: string,
    readonly help: string
  ) {}

  inc(labels: Labels = {}, amount = 1): void {
    const key = labelKey(labels)
    this.values.set(key, (this.values.get(key) ?? 0) + amount)
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`]
    if (this.values.size === 0) lines.push(`${this.name} 0`)
    for (const [key, value] of this.values) lines.push(`${this.name}${key} ${value}`)
    return lines
  }
}

export class Gauge implements Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    private read: () => number | Array<[Labels, number]>
  ) {}

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`]
    let value: number | Array<[Labels, number]>
    try {
      value = this.read()
    } catch {
      return []
    }
    if (typeof value === 'number') {
      lines.push(`${this.name} ${value}`)
    } else {
      for (const [labels, entry] of value) lines.push(`${this.name}${labelKey(labels)} ${entry}`)
    }
    return lines
  }
}

export class Histogram implements Metric {
  private series = new Map<string, { counts: number[]; sum: number; count: number }>()

  constructor(
    readonly name: string,
    readonly help: string,
    private buckets: number[]
  ) {}

  observe(labels: Labels, value: number): void {
    const key = labelKey(labels)
    let entry = this.series.get(key)
    if (!entry) {
      entry = { counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 }
      this.series.set(key, entry)
    }
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]!) entry.counts[i]!++
    }
    entry.sum += value
    entry.count++
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    for (const [key, entry] of this.series) {
      this.buckets.forEach((bucket, i) => lines.push(`${this.name}_bucket${withLabel(key, 'le', String(bucket))} ${entry.counts[i]}`))
      lines.push(`${this.name}_bucket${withLabel(key, 'le', '+Inf')} ${entry.count}`)
      lines.push(`${this.name}_sum${key} ${entry.sum}`)
      lines.push(`${this.name}_count${key} ${entry.count}`)
    }
    return lines
  }
}

class Registry {
  private metrics: Metric[] = []

  counter(name: string, help: string): Counter {
    return this.add(new Counter(name, help))
  }

  histogram(name: string, help: string, buckets: number[]): Histogram {
    return this.add(new Histogram(name, help, buckets))
  }

  gauge(name: string, help: string, read: () => number | Array<[Labels, number]>): Gauge {
    return this.add(new Gauge(name, help, read))
  }

  private add<T extends Metric>(metric: T): T {
    this.metrics.push(metric)
    return metric
  }

  render(): string {
    return this.metrics.flatMap((metric) => metric.render()).join('\n') + '\n'
  }
}

export const registry = new Registry()

export const httpRequests = registry.counter('nzip_http_requests_total', 'HTTP requests by route, method and status')
export const rateLimited = registry.counter('nzip_rate_limited_total', 'Requests refused by a rate limit, by kind (search, ws_upgrade, ws_message, download)')
export const wsUpgradeRejected = registry.counter('nzip_ws_upgrade_rejected_total', 'WebSocket upgrades refused with 429, by reason (rate_limit, blocked)')
export const wsClientsBlocked = registry.counter('nzip_ws_clients_blocked_total', 'Clients blocked from WebSocket upgrades for repeated refusals')
export const archiveLookups = registry.counter('nzip_archive_lookups_total', 'Download flows answered from a stored archive (hit) or by downloading (miss)')
export const archiveLookupTimeouts = registry.counter('nzip_archive_lookup_timeouts_total', 'Archive lookups at download start that got no answer from S3 in time and counted as a miss')
export const archiveEvicted = registry.counter('nzip_archive_evicted_total', 'Archives deleted from S3 by eviction')
export const archiveEvictedBytes = registry.counter('nzip_archive_evicted_bytes_total', 'Bytes deleted from S3 by eviction')
export const s3Requests = registry.counter('nzip_s3_requests_total', 'S3 requests by operation and result')
export const s3Duration = registry.histogram('nzip_s3_request_duration_seconds', 'S3 request latency by operation', [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60])
export const coreRestarts = registry.counter('nzip_core_restarts_total', 'Restarts of a core worker')
export const coreCallTimeouts = registry.counter('nzip_core_call_timeouts_total', 'Core commands that got no answer in time, by command')
export const metadataCache = registry.counter('nzip_metadata_cache_total', 'Gallery API lookups by result (hit, shared, miss)')

export const DOWNLOAD_OUTCOMES = ['completed', 'partial', 'failed', 'stopped', 'archive_hit', 'not_found', 'refused'] as const
export type DownloadOutcome = (typeof DOWNLOAD_OUTCOMES)[number]
export const FAILURE_STAGES = ['metadata', 'images', 'pack', 'internal'] as const
export type FailureStage = (typeof FAILURE_STAGES)[number]
export const BUILD_FORMATS = ['zip', 'cbz', 'pdf', 'epub'] as const
export const BUILD_RESULTS = ['ready', 'cached', 'failed'] as const

export const downloads = registry.counter('nzip_downloads_total', 'Download runs on this instance by result (completed, partial, failed, stopped, archive_hit, not_found, refused); followers of another instance and runs handed over on shutdown do not count')
export const downloadFailures = registry.counter('nzip_download_failures_total', 'Failed download runs by stage (metadata, images, pack, internal); the sum equals nzip_downloads_total{result="failed"}')
export const REFUSAL_REASONS = ['ip_hourly_cap'] as const
export type RefusalReason = (typeof REFUSAL_REASONS)[number]
export const downloadsRefused = registry.counter('nzip_downloads_refused_total', 'Downloads refused before they ran, by reason (ip_hourly_cap: the client started MAX_DOWNLOADS_PER_IP_HOUR downloads within the hour)')
export const crawlerDetections = registry.counter('nzip_crawler_detections_total', 'Clients that started CRAWLER_SEQUENTIAL_THRESHOLD galleries with ascending ids within an hour')
export const crawlerStartsQueued = registry.counter('nzip_crawler_starts_queued_total', 'Starts of detected crawlers that waited in line behind every other start')
export const CLIENT_START_BUCKETS = [1, 5, 10, 30, 60, 100, 200, 300, 500] as const

export const formatBuilds = registry.counter('nzip_format_builds_total', 'Archive format requests by format and result (ready: built now, cached: already stored, failed)')
export const downloadDuration = registry.histogram('nzip_download_duration_seconds', 'Seconds from the start of a download run to its link (completed, partial and archive_hit runs)', [1, 2, 5, 10, 20, 30, 60, 120, 300, 600])
export const downloadQueueWait = registry.histogram('nzip_download_queue_wait_seconds', 'Seconds that a download start waited in line for a slot of this instance (MAX_ACTIVE_DOWNLOADS or MAX_DOWNLOADS_PER_IP) before it began; starts that leave the line without running are not counted', [1, 2, 5, 10, 30, 60, 120, 180, 300])
export const downloadPages = registry.histogram('nzip_download_pages', 'Pages of the galleries that download runs fetch images for, and of galleries over MAX_GALLERY_PAGES', [10, 20, 35, 60, 100, 150, 250, 400, 600, 1000])

// Series exist at 0 from the start, so increase() and rate() see the first event
for (const result of DOWNLOAD_OUTCOMES) downloads.inc({ result }, 0)
for (const stage of FAILURE_STAGES) downloadFailures.inc({ stage }, 0)
for (const reason of REFUSAL_REASONS) downloadsRefused.inc({ reason }, 0)
for (const format of BUILD_FORMATS) for (const result of BUILD_RESULTS) formatBuilds.inc({ format, result }, 0)

const FIXED_ROUTES = new Set(['/terms', '/privacy', '/dmca', '/search', '/healthz', '/metrics', '/Languages', '/error', '/favicon.ico', '/robots.txt', '/manifest.webmanifest'])
const ROUTE_PREFIXES = ['g', 'ws/g', 'download', 'Scripts', 'Styles', 'Images', 'dev'].map((name) => [`/${name}/`, `/${name}/*`] as const)

/** Bounded route label for the request counter */
export function routeLabel(pathname: string): string {
  if (pathname === '/' || pathname === '/home') return '/'
  if (FIXED_ROUTES.has(pathname)) return pathname
  for (const [prefix, label] of ROUTE_PREFIXES) {
    if (pathname.startsWith(prefix)) return label
  }
  return 'other'
}

/** Times an S3 call and counts its outcome */
export async function timeS3<T>(op: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now()
  try {
    const result = await run()
    s3Requests.inc({ op, result: 'ok' })
    return result
  } catch (error) {
    s3Requests.inc({ op, result: 'error' })
    throw error
  } finally {
    s3Duration.observe({ op }, (performance.now() - started) / 1000)
  }
}

export default registry
