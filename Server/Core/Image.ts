import { Readable } from 'stream'
import zlib from 'zlib'

// Decoders allocate from the header alone, so a tiny crafted file can OOM-kill the process
export const maxImagePixels = 100_000_000
export const maxImageDimension = 65_535

const SNIFF_LEN = 512

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** Formats Go's image.Decode reads in nZip core */
export type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp'

export interface ImageMetadata {
  format: ImageFormat
  width: number
  height: number
}

/** SOF and APP14 fields Bun.Image does not report */
export interface JPEGInfo {
  components: 1 | 3 | 4
  /** Transform byte of an Adobe APP14 segment, null without one */
  adobeTransform: number | null
}

/** IHDR fields Bun.Image does not report */
export interface PNGHeader {
  bitDepth: number
  colorType: number
  interlaced: boolean
}

export interface PNGChunk {
  type: string
  data: Uint8Array
}

/** Signatures Go's http.DetectContentType reports as image/* */
const IMAGE_SIGNATURES: { pattern: number[]; mask?: number[] }[] = [{ pattern: [0x00, 0x00, 0x01, 0x00] }, { pattern: [0x00, 0x00, 0x02, 0x00] }, { pattern: ascii('BM') }, { pattern: ascii('GIF87a') }, { pattern: ascii('GIF89a') }, { pattern: ascii('RIFF\0\0\0\0WEBPVP'), mask: [0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] }, { pattern: PNG_SIGNATURE }, { pattern: [0xff, 0xd8, 0xff] }]

const DECODABLE_FORMATS = new Set<string>(['jpeg', 'png', 'gif', 'webp'])

function ascii(text: string): number[] {
  return Array.from(text, (c) => c.charCodeAt(0))
}

function latin1(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes)
}

function hasSignature(head: Uint8Array, pattern: number[], mask?: number[]): boolean {
  if (head.length < pattern.length) return false
  return pattern.every((byte, i) => (head[i]! & (mask?.[i] ?? 0xff)) === byte)
}

/** True when the bytes sniff as image/* the way Go's http.DetectContentType does */
export function isImageContent(head: Uint8Array): boolean {
  if (head.length === 0) return false
  const sniffed = head.subarray(0, SNIFF_LEN)
  return IMAGE_SIGNATURES.some(({ pattern, mask }) => hasSignature(sniffed, pattern, mask))
}

/** True when the file exists and starts like an image */
export async function isImageFile(path: string): Promise<boolean> {
  try {
    return isImageContent(await Bun.file(path).slice(0, SNIFF_LEN).bytes())
  } catch {
    return false
  }
}

const PNG_END = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]
/** Enough to hold the PNG end chunk and any zero padding after a JPEG */
const TAIL_LEN = 32

/** Whether the end of an image is intact: the format's terminator, or the RIFF length for WebP. Formats without a terminator pass. */
function hasIntactEnd(head: Uint8Array, tail: Uint8Array, size: number): boolean {
  if (hasSignature(head, [0xff, 0xd8, 0xff])) {
    // Some encoders pad with zeros after the end marker
    let end = tail.length
    while (end > 0 && tail[end - 1] === 0) end--
    return end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9
  }
  if (hasSignature(head, PNG_SIGNATURE)) return size >= 20 && PNG_END.every((byte, i) => tail[tail.length - PNG_END.length + i] === byte)
  if (hasSignature(head, ascii('GIF8'))) return tail[tail.length - 1] === 0x3b
  if (hasSignature(head, ascii('RIFF')) && head.length >= 12 && latin1(head.subarray(8, 12)) === 'WEBP') return new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(4, true) + 8 === size
  return true
}

/** True when the file starts like an image and its end is intact; a page cut off by a crash after its rename fails this. Reads the head and tail only. */
export async function isCompleteImageFile(path: string): Promise<boolean> {
  try {
    const file = Bun.file(path)
    const { size } = await file.stat()
    const head = await file.slice(0, SNIFF_LEN).bytes()
    if (!isImageContent(head)) return false
    const tail = await file.slice(Math.max(0, size - TAIL_LEN), size).bytes()
    return hasIntactEnd(head, tail, size)
  } catch {
    return false
  }
}

/** Validates header dimensions before anything allocates from them */
export function checkImageBounds(width: number, height: number): void {
  if (!(width > 0) || !(height > 0)) throw new Error(`invalid image dimensions ${width}x${height}`)
  if (width > maxImageDimension || height > maxImageDimension) throw new Error(`image dimensions ${width}x${height} exceed the ${maxImageDimension} pixel per-side limit`)
  if (width * height > maxImagePixels) throw new Error(`image ${width}x${height} exceeds the ${maxImagePixels} pixel limit`)
}

/** Format and dimensions from the header alone; Bun.Image allocates no pixels for this */
export async function readImageMetadata(data: Uint8Array): Promise<ImageMetadata> {
  let metadata: Bun.Image.Metadata
  try {
    // Uncapped so oversized headers reach checkImageBounds and fail with its message
    metadata = await new Bun.Image(data, { maxPixels: Number.MAX_SAFE_INTEGER }).metadata()
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_IMAGE_UNKNOWN_FORMAT') throw new Error('image: unknown format', { cause: err })
    throw err
  }
  if (!DECODABLE_FORMATS.has(metadata.format)) throw new Error('image: unknown format')
  return metadata as ImageMetadata
}

/** Reads the component count and Adobe transform the way Go's image/jpeg does, stopping at the first scan */
export function readJPEGInfo(data: Uint8Array): JPEGInfo {
  let components: JPEGInfo['components'] | null = null
  let jfif = false
  let adobeTransform: number | null = null
  let pos = 2

  while (true) {
    while (pos < data.length && data[pos] !== 0xff) pos++
    while (pos < data.length && data[pos] === 0xff) pos++
    if (pos >= data.length) throw new Error('unexpected EOF')
    const marker = data[pos++]!

    // Standalone markers carry no length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xda) {
      if (!components) throw new Error('jpeg: invalid format: missing SOF marker')
      return { components, adobeTransform }
    }
    if (marker === 0xd9) throw new Error('jpeg: invalid format: missing SOS marker')
    if (pos + 2 > data.length) throw new Error('unexpected EOF')

    const length = (data[pos]! << 8) | data[pos + 1]!
    if (length < 2) throw new Error('jpeg: invalid format: short segment length')
    const end = pos + length
    if (end > data.length) throw new Error('unexpected EOF')
    const segment = data.subarray(pos + 2, end)

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (components) throw new Error('jpeg: invalid format: multiple SOF markers')
      if (segment.length < 6) throw new Error('jpeg: invalid format: SOF has wrong length')
      if (segment[0] !== 8) throw new Error('jpeg: unsupported JPEG feature: precision')
      const count = segment[5]!
      if (count !== 1 && count !== 3 && count !== 4) throw new Error('jpeg: unsupported JPEG feature: number of components')
      if (segment.length !== 6 + 3 * count) throw new Error('jpeg: invalid format: SOF has wrong length')
      components = count
      // Like Go, a JFIF file is done at SOF; otherwise an Adobe segment may still follow it
      if (jfif) return { components, adobeTransform }
    } else if (marker === 0xe0) {
      if (segment.length >= 5 && latin1(segment.subarray(0, 5)) === 'JFIF\0') jfif = true
    } else if (marker === 0xee) {
      if (segment.length >= 12 && latin1(segment.subarray(0, 5)) === 'Adobe') adobeTransform = segment[11]!
    } else if (marker < 0xc0) {
      throw new Error('jpeg: invalid format: unknown marker')
    } else if (marker !== 0xc4 && marker !== 0xdb && marker !== 0xdd && !(marker >= 0xe1 && marker <= 0xef) && marker !== 0xfe) {
      throw new Error('jpeg: unsupported JPEG feature: unknown marker')
    }

    pos = end
  }
}

/** Reads the IHDR fields that decide whether a PNG embeds without a decode */
export function readPNGHeader(data: Uint8Array): PNGHeader {
  if (data.length < 29 || !hasSignature(data, PNG_SIGNATURE) || latin1(data.subarray(12, 16)) !== 'IHDR') throw new Error('png: invalid format: missing IHDR')
  return { bitDepth: data[24]!, colorType: data[25]!, interlaced: data[28] !== 0 }
}

/** Splits a PNG into its chunks after the signature, up to IEND */
export function readPNGChunks(data: Uint8Array): PNGChunk[] {
  if (!hasSignature(data, PNG_SIGNATURE)) throw new Error('png: invalid format: not a PNG file')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const chunks: PNGChunk[] = []
  let pos = 8

  while (pos + 12 <= data.length) {
    const length = view.getUint32(pos)
    const type = latin1(data.subarray(pos + 4, pos + 8))
    const end = pos + 12 + length
    if (end > data.length) throw new Error('unexpected EOF')
    chunks.push({ type, data: data.subarray(pos + 8, pos + 8 + length) })
    if (type === 'IEND') return chunks
    pos = end
  }

  throw new Error('unexpected EOF')
}

/** Reverses one PNG row filter: src holds the filtered bytes from off, prev the row above and cur receives the result */
export function unfilterPNGRow(filter: number, src: Uint8Array, off: number, cur: Uint8Array, prev: Uint8Array, bpp: number): void {
  const n = cur.length
  const lead = Math.min(bpp, n)
  switch (filter) {
    case 0:
      cur.set(src.subarray(off, off + n))
      return
    case 1:
      for (let i = 0; i < lead; i++) cur[i] = src[off + i]!
      for (let i = bpp; i < n; i++) cur[i] = src[off + i]! + cur[i - bpp]!
      return
    case 2:
      for (let i = 0; i < n; i++) cur[i] = src[off + i]! + prev[i]!
      return
    case 3:
      for (let i = 0; i < lead; i++) cur[i] = src[off + i]! + (prev[i]! >> 1)
      for (let i = bpp; i < n; i++) cur[i] = src[off + i]! + ((cur[i - bpp]! + prev[i]!) >> 1)
      return
    case 4:
      // With no pixel to the left the Paeth predictor is the byte above
      for (let i = 0; i < lead; i++) cur[i] = src[off + i]! + prev[i]!
      for (let i = bpp; i < n; i++) {
        const a = cur[i - bpp]!
        const b = prev[i]!
        const c = prev[i - bpp]!
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - c - c)
        cur[i] = src[off + i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
      }
      return
    default:
      throw new Error(`png: invalid format: bad filter type ${filter}`)
  }
}

/** Joins small IDAT chunks into blocks of about 256 KiB; every hand-off to the inflater is a thread hop */
function* coalesce(parts: Uint8Array[]): Generator<Uint8Array> {
  let group: Uint8Array[] = []
  let bytes = 0
  for (const part of parts) {
    group.push(part)
    bytes += part.length
    if (bytes < 1 << 18) continue
    yield group.length === 1 ? group[0]! : Buffer.concat(group)
    group = []
    bytes = 0
  }
  if (group.length > 0) yield group.length === 1 ? group[0]! : Buffer.concat(group)
}

/**
 * Streams the unfiltered rows of a non-interlaced PNG, inflating its IDAT data piece by piece.
 * Every yield is the same buffer, valid until the next one; stopping early releases the inflater.
 */
export async function* readPNGRows(idat: Uint8Array[], stride: number, height: number, bpp: number): AsyncGenerator<Uint8Array> {
  const inflater = zlib.createInflate({ chunkSize: 1 << 18 })
  const source = Readable.from(coalesce(idat), { objectMode: false })
  source.on('error', (err) => inflater.destroy(err))
  source.pipe(inflater)

  const partial = new Uint8Array(stride + 1)
  let filled = 0
  let prev: Uint8Array = new Uint8Array(stride)
  let cur: Uint8Array = new Uint8Array(stride)
  let y = 0
  try {
    for await (const chunk of inflater as AsyncIterable<Uint8Array>) {
      let pos = 0
      while (pos < chunk.length) {
        let src = chunk
        let off = pos
        if (filled === 0 && chunk.length - pos >= stride + 1) {
          pos += stride + 1
        } else {
          const take = Math.min(stride + 1 - filled, chunk.length - pos)
          partial.set(chunk.subarray(pos, pos + take), filled)
          filled += take
          pos += take
          if (filled < stride + 1) break
          src = partial
          off = 0
          filled = 0
        }
        unfilterPNGRow(src[off]!, src, off + 1, cur, prev, bpp)
        yield cur
        ;[prev, cur] = [cur, prev]
        if (++y === height) return
      }
    }
    throw new Error('png: short pixel data')
  } finally {
    inflater.destroy()
    source.destroy()
  }
}
