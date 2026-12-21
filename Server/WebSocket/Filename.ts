/**
 * Generate a safe filename that doesn't exceed filesystem limits
 *
 * The name is stored with .zip and the other formats swap that extension
 * (.cbz, .pdf, .epub), so it has to fit 255 bytes with the longest of them.
 * A title too long for that is cut at a character boundary and marked with
 * an ellipsis, rather than dropped in favour of the bare ID.
 * @param galleryID Gallery ID
 * @param titles Object containing title options
 * @returns Sanitized filename within 255 bytes in every archive format
 */
export function generateFilename(galleryID: string | number, titles: { english?: string; pretty?: string }): string {
  const maxBaseBytes = 255 - Buffer.byteLength('.epub')
  // Path characters, controls (invalid in EPUB XML as well) and the bidi marks that disguise an extension
  const sanitize = (text: string) => text.replace(/[/\\?%*:|"<>\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '_')
  const fits = (base: string) => Buffer.byteLength(base) <= maxBaseBytes
  const id = sanitize(String(galleryID))
  const prefix = `[${id}] `

  const candidates = [titles.english, titles.pretty].filter((title): title is string => typeof title === 'string' && Boolean(title.trim())).map(sanitize)
  const whole = candidates.find((title) => fits(`${prefix}${title}`))
  if (whole) return `${prefix}${whole}.zip`

  const longest = candidates[0]
  if (!longest) return `${id}.zip`

  let base = prefix
  for (const char of longest) {
    if (!fits(`${base}${char}…`)) break
    base += char
  }
  return `${base.trimEnd()}….zip`
}
