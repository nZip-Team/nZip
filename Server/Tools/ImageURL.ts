/**
 * The URL of a gallery page image
 * @param path Path from the gallery API
 * @param host Image host, an absolute URL without trailing slash
 * @returns The URL, or null when it leaves the image host's origin or path prefix
 */
export function imageURL(path: unknown, host: string): string | null {
  if (typeof path !== 'string' || !path) return null

  const base = new URL(`${host}/`)
  let url: URL
  try {
    url = new URL(path, base)
  } catch {
    return null
  }

  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return null
  return url.href
}
