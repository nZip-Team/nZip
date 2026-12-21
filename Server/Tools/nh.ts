import Config from '../../Config'

import TTLCache from './TTLCache'
import { isGalleryID } from './GalleryID'
import { metadataCache } from './Metrics'

const REQUEST_TIMEOUT_MS = 15000
// A gallery with 1000 pages is about 200 KiB
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_ERROR_BYTES = 16 * 1024
const GALLERY_TTL_MS = 60 * 60000
const SEARCH_TTL_MS = 60000
const CACHE_ENTRIES = 500
// Ids that do not exist yet or any more get asked for again and again; a short memory spares the API
const NOT_FOUND_TTL_MS = 10000
const NOT_FOUND_ENTRIES = 500

export default class nh {
  private endpoint: string
  private galleries = new TTLCache<GalleryData>(CACHE_ENTRIES, GALLERY_TTL_MS, (result) => metadataCache.inc({ kind: 'gallery', result }))
  private searches = new TTLCache<SearchData>(CACHE_ENTRIES, SEARCH_TTL_MS, (result) => metadataCache.inc({ kind: 'search', result }))
  private notFound = new Map<string, { rejected: Promise<never>; expiresAt: number }>()

  /**
   * @param endpoint - Base URL of the gallery API
   */
  constructor(endpoint: string) {
    this.endpoint = endpoint.replace(/\/+$/, '')
  }

  /**
   * Fetches gallery data from the API.
   * @param id - The ID of the gallery to fetch
   * @returns A promise that resolves to the gallery data
   */
  public async get(id: string | number): Promise<GalleryData> {
    // Interpolated into the API path, so nothing but digits may get through
    if (!isGalleryID(id)) throw new Error(`Invalid gallery ID: ${JSON.stringify(String(id))}`)
    const key = String(id)
    const missing = this.notFound.get(key)
    if (missing) {
      if (missing.expiresAt > Date.now()) {
        metadataCache.inc({ kind: 'gallery', result: 'hit' })
        return missing.rejected
      }
      this.notFound.delete(key)
    }
    const data = await this.galleries.get(key, async () => {
      try {
        const data = await this.fetch<GalleryData>(`${this.endpoint}/api/v2/galleries/${id}`)
        // Keep the parts the gallery page and download flow read
        data.tags = data.cover = data.thumbnail = data.comments = data.related = undefined
        // Per-page thumbnails are not read either
        if (Array.isArray(data.pages)) for (const page of data.pages) page.thumbnail = page.thumbnail_width = page.thumbnail_height = undefined
        return data
      } catch (error) {
        if (error instanceof APIError && error.status === 404) this.rememberMissing(key, error)
        throw error
      }
    })
    // A payload without its pages is a half-built gallery on the API side: whoever asked gets it, the next lookup asks again
    if (!Array.isArray(data.pages) || data.pages.length === 0 || data.pages.length !== data.num_pages) this.galleries.delete(key)
    return data
  }

  /**
   * Searches galleries with the nhentai query syntax.
   * @param query - The search query
   * @param page - The page number, starting at 1
   * @param sort - The sort order
   * @returns A promise that resolves to one page of results
   */
  public async search(query: string, page: number = 1, sort: SearchSort = 'date'): Promise<SearchData> {
    const params = new URLSearchParams({ query, page: String(page) })
    if (sort !== 'date') params.set('sort', sort)
    return this.searches.get(params.toString(), () => this.fetch<SearchData>(`${this.endpoint}/api/v2/search?${params}`))
  }

  private async fetch<T>(url: string): Promise<T> {
    const res = await fetch(url, {
      headers: {
        // Uncompressed, so the length in the header is the size that gets parsed
        'Accept-Encoding': 'identity',
        Accept: 'application/json',
        'User-Agent': `nZip/${Config.version} (+https://github.com/nZip-Team/nZip)`
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })

    if (!res.ok) {
      const errorText = await readText(res, MAX_ERROR_BYTES).catch(() => '')
      throw new APIError(res.status, `HTTP error! status: ${res.status}, message: ${errorText.slice(0, 200)}`)
    }

    const header = res.headers.get('content-length')
    const length = header === null ? NaN : Number(header)
    if (length > MAX_BODY_BYTES) {
      void res.body?.cancel()
      throw new Error(`API response too large: ${length} bytes`)
    }

    // A plain body of known length ends where its header says; anything else is counted while it is read
    const data = (length >= 0 && !res.headers.has('content-encoding') ? await res.json() : JSON.parse(await readText(res, MAX_BODY_BYTES))) as T & { error?: unknown }
    if (data && typeof data === 'object' && data.error) {
      throw new Error(String(data.error))
    }
    return data
  }

  private rememberMissing(key: string, error: Error): void {
    this.notFound.delete(key)
    while (this.notFound.size >= NOT_FOUND_ENTRIES) {
      const oldest = this.notFound.keys().next().value
      if (oldest === undefined) break
      this.notFound.delete(oldest)
    }
    // One rejected promise answers every lookup; rethrowing the Error or rejecting afresh costs more than the lookup
    const rejected = Promise.reject<never>(error)
    rejected.catch(() => {})
    this.notFound.set(key, { rejected, expiresAt: Date.now() + NOT_FOUND_TTL_MS })
  }
}

/** The body as text; rejects once it passes `limit` bytes */
async function readText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      throw new Error(`API response too large: over ${limit} bytes`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

class APIError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

interface TitleData {
  english: string
  japanese: string
  pretty: string
}

interface ImageFile {
  path: string
  width: number
  height: number
}

interface Page {
  number: number
  path: string
  width: number
  height: number
  thumbnail?: string
  thumbnail_width?: number
  thumbnail_height?: number
}

interface Poster {
  id: number
  username: string
  slug?: string
  avatar_url?: string
  is_superuser?: boolean
  is_staff?: boolean
}

interface Comment {
  id: number
  gallery_id: number
  poster: Poster
  post_date: number
  body: string
}

interface Related {
  id: number
  media_id: string
  thumbnail?: string
  thumbnail_width?: number
  thumbnail_height?: number
  english_title?: string
  japanese_title?: string
  tag_ids?: number[]
}

interface DetailedTag extends TagData {
  slug?: string
}

interface GalleryData {
  error?: string
  id: number
  media_id: string
  title: TitleData
  /** Not kept in the cache: cover, thumbnail, tags, comments and related */
  cover?: ImageFile
  thumbnail?: ImageFile
  scanlator: string
  upload_date: number
  tags?: DetailedTag[]
  num_pages: number
  num_favorites: number
  pages: Page[]
  comments?: Comment[]
  related?: Related[]
  is_favorited?: boolean
}

type SearchSort = 'date' | 'popular' | 'popular-today' | 'popular-week' | 'popular-month'

interface SearchResult {
  id: number
  media_id: string
  english_title: string | null
  japanese_title: string | null
  thumbnail: string
  thumbnail_width: number
  thumbnail_height: number
  num_pages: number
  num_favorites: number
  tag_ids: number[]
  blacklisted: boolean
}

interface SearchData {
  result: SearchResult[]
  num_pages: number
  per_page: number
  total: number
}

interface ImageData {
  t: 'j' | 'p' | 'g' | 'w'
  w: number
  h: number
}

interface TagData {
  id: string | number
  type: string
  name: string
  url: string
  count: number
}

export type { GalleryData, ImageData, TagData, SearchData, SearchResult, SearchSort }
