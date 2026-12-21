import type { Hono } from 'hono'

import Config from '../../Config'

import { Page, type AppContext, type AppEnv } from '../Render'
import { sanitizePath } from '../Tools/Paths'

const IMMUTABLE = 'public, max-age=31536000, immutable'
// Image names carry no hash, so a changed image has to show up within a day
const IMAGES = 'public, max-age=86400'
const REVALIDATE = 'no-cache'

const versions = new Map<string, { modified: number; version: string }>()

/** The ?v= the pages put on a stylesheet: a hash of its contents */
async function fileVersion(fullPath: string, file: ReturnType<typeof Bun.file>): Promise<string> {
  const cached = versions.get(fullPath)
  if (cached && cached.modified === file.lastModified) return cached.version
  const version = Bun.hash(await file.arrayBuffer()).toString(36)
  versions.set(fullPath, { modified: file.lastModified, version })
  return version
}

// Files up to this size are kept in memory
const KEEP_MAX_BYTES = 1024 * 1024
// How long a kept file is trusted before its modification time is looked at again
const RECHECK_MS = 60000

const STATIC_DIRS: Record<string, { type: string; cacheControl: (version: string, query: string | null) => string }> = {
  Scripts: { type: 'text/javascript', cacheControl: () => IMMUTABLE },
  // Immutable only for this replica's version: during a rolling update the other one may get the new URL first
  Styles: { type: 'text/css', cacheControl: (version, query) => (query === version ? IMMUTABLE : REVALIDATE) },
  Images: { type: 'auto', cacheControl: () => IMAGES }
}

interface Kept {
  bytes: ArrayBuffer
  modified: number
  checkedAt: number
  type: string
  version: string
  etag: string
}

/** Whether an If-None-Match header names this entity tag */
function matchesETag(header: string, etag: string): boolean {
  if (header === '*') return true
  for (const candidate of header.split(',')) {
    const tag = candidate.trim()
    if (tag === etag || tag === `W/${etag}`) return true
  }
  return false
}

/**
 * Serves GET and HEAD of /Scripts, /Styles and /Images from memory with a content ETag; the files do not change while the
 * server runs. Anything it does not know (unknown or large files, ranges, odd names, development)
 * is left to the routes below.
 * @param appDir The App directory
 * @returns A function that answers a request, or null when it is not for it
 */
export function createStaticServer(appDir: string): (req: Request, pathname: string) => Promise<Response | null> | Response | null {
  const kept = new Map<string, Kept>()

  const lookup = async (dir: string, name: string): Promise<Kept | null> => {
    const key = `${dir}/${name}`
    const known = kept.get(key)
    const now = Date.now()
    if (known && now - known.checkedAt < RECHECK_MS) return known

    const fullPath = sanitizePath(name, `${appDir}/${dir}`)
    if (!fullPath) return null
    const file = Bun.file(fullPath)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > KEEP_MAX_BYTES) {
        kept.delete(key)
        return null
      }
      if (known && known.modified === stat.mtimeMs) {
        known.checkedAt = now
        return known
      }
      const bytes = await file.arrayBuffer()
      const version = Bun.hash(bytes).toString(36)
      const entry: Kept = { bytes, modified: stat.mtimeMs, checkedAt: now, type: STATIC_DIRS[dir]!.type === 'auto' ? file.type : STATIC_DIRS[dir]!.type, version, etag: `"${version}"` }
      kept.set(key, entry)
      return entry
    } catch {
      kept.delete(key)
      return null
    }
  }

  const respond = (req: Request, dir: string, entry: Kept): Response => {
    const query = dir === 'Styles' && req.url.includes('?') ? new URL(req.url).searchParams.get('v') : null
    const headers = { 'Content-Type': entry.type, 'Cache-Control': STATIC_DIRS[dir]!.cacheControl(entry.version, query), ETag: entry.etag }

    const condition = req.headers.get('if-none-match')
    if (condition && matchesETag(condition, entry.etag)) return new Response(null, { status: 304, headers })
    const full = { ...headers, 'Content-Length': String(entry.bytes.byteLength) }
    return new Response(req.method === 'HEAD' ? null : entry.bytes, { headers: full })
  }

  return (req, pathname) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || Config.development || req.headers.has('range')) return null
    const second = pathname.indexOf('/', 1)
    if (second === -1) return null
    const dir = pathname.slice(1, second)
    if (!Object.hasOwn(STATIC_DIRS, dir)) return null
    const name = pathname.slice(second + 1)
    // One plain file name: anything else gets the full path handling of the routes
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') return null

    const known = kept.get(`${dir}/${name}`)
    if (known && Date.now() - known.checkedAt < RECHECK_MS) return respond(req, dir, known)
    return lookup(dir, name).then((entry) => (entry ? respond(req, dir, entry) : null))
  }
}

export default function registerStatic(app: Hono<AppEnv>, deps: { appDir: string }): void {
  // Bundled as [name]-[hash].js, so a name always means the same contents
  app.get('/Scripts/:script', (c) =>
    serve(c, deps.appDir, c.req.param('script'), 'Scripts', 'text/javascript', async () => (Config.development ? REVALIDATE : IMMUTABLE), {
      error: "console.error('Script Not Found')"
    })
  )

  app.get('/Styles/:style', (c) =>
    serve(
      c,
      deps.appDir,
      c.req.param('style'),
      'Styles',
      'text/css',
      // Immutable only for this replica's version: during a rolling update the other one may get the new URL first
      async (fullPath, file) => (!Config.development && c.req.query('v') === (await fileVersion(fullPath, file)) ? IMMUTABLE : REVALIDATE),
      { error: 'What style? Do you mean <a href="/g/228922">this</a>?' }
    )
  )

  app.get('/Images/:image', (c) =>
    serve(c, deps.appDir, c.req.param('image'), 'Images', 'auto', async () => IMAGES, {
      error: "The image you're trying to find does not exist. You probably have some mental disorders, please contact your doctor for professional help."
    })
  )
}

/**
 * Serve a static file from a directory
 * @param c Context containing request and response information
 * @param appDir The App directory
 * @param fileName The requested file name
 * @param dir The directory to serve files from
 * @param contentType The content type of the file, or 'auto'
 * @param cacheControl Picks the Cache-Control header of a found file
 * @param errorPage The error page data to use if the file is not found
 * @returns A Response object containing the file or an error page
 */
async function serve(c: AppContext, appDir: string, fileName: string | undefined, dir: string, contentType: string, cacheControl: (fullPath: string, file: ReturnType<typeof Bun.file>) => Promise<string>, errorPage: Record<string, unknown>): Promise<Response> {
  const fullPath = fileName ? sanitizePath(fileName, `${appDir}/${dir}`) : null
  const file = fullPath ? Bun.file(fullPath) : null

  if (!fullPath || !file || !(await file.exists())) {
    c.status(404)
    c.header('Cache-Control', 'no-store')
    return Page(c, 'Error', errorPage)
  }

  return new Response(file, {
    headers: {
      'Content-Type': contentType === 'auto' ? file.type : contentType,
      'Cache-Control': await cacheControl(fullPath, file)
    }
  })
}
