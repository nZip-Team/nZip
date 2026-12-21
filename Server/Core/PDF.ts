import type { FileSink } from 'bun'
import { once } from 'events'
import zlib from 'zlib'

import { checkImageBounds, readImageMetadata, readJPEGInfo, readPNGChunks, readPNGHeader, readPNGRows, type ImageMetadata, type PNGChunk, type PNGHeader } from './Image'

// A re-encode holds the source, the decoder's RGBA pixels and its uncompressed PNG copy, then that copy and the split planes, about 8 bytes a pixel
export const maxPDFReencodePixels = 40_000_000
// PDF readers reject pages past 14,400pt (200in) on a side
export const maxPDFPageSide = 14_400
// Pages read before they are written, and the bytes they may hold together; a page over the byte limit is read on its own
const READ_AHEAD = 8
const READ_AHEAD_BYTES = 32 << 20
// Pages re-encoded at once: one is split in JS while the next decodes on Bun's threads
const REENCODE_AHEAD = 2
// Pixel bytes handed to a deflate stream at a time
const PLANE_BLOCK = 1 << 20
// The sink writes out once this much has gathered
const WRITE_BUFFER = 4 << 20

const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

interface PDFImage {
  width: number
  height: number
  colorSpace: string
  bitsPerComponent: number
  filter: '/DCTDecode' | '/FlateDecode'
  decodeParms?: string
  decode?: string
  data: Uint8Array | Uint8Array[]
  /** Deflated 8-bit alpha plane */
  smask?: Uint8Array[]
}

/** Objects written in order with their byte offsets, closed by an xref table */
class PDFWriter {
  private offsets: number[] = [0]
  position = 0

  constructor(private out: FileSink) {}

  allocate(): number {
    return this.offsets.push(-1) - 1
  }

  /** Hands the parts to the sink; a write() that had to flush returns a promise, which carries any write error */
  async write(...parts: (string | Uint8Array)[]): Promise<void> {
    for (const part of parts) {
      const bytes = typeof part === 'string' ? Buffer.from(part, 'latin1') : part
      this.position += bytes.length
      const pending = this.out.write(bytes)
      if (pending instanceof Promise) await pending
    }
  }

  /** Writes object id; a stream's /Length goes at the end of its dictionary */
  async object(id: number, dict: string, stream?: Uint8Array | Uint8Array[]): Promise<void> {
    this.offsets[id] = this.position
    if (!stream) return this.write(`${id} 0 obj\n${dict}\nendobj\n`)
    const parts = Array.isArray(stream) ? stream : [stream]
    const length = parts.reduce((sum, part) => sum + part.length, 0)
    await this.write(`${id} 0 obj\n${dict.slice(0, -2)}/Length ${length} >>\nstream\n`, ...parts, '\nendstream\nendobj\n')
  }

  async finish(root: number): Promise<void> {
    const missing = this.offsets.findIndex((offset) => offset < 0)
    if (missing >= 0) throw new Error(`pdf object ${missing} was never written`)

    const xref = this.position
    const entries = this.offsets.map((offset, id) => (id === 0 ? '0000000000 65535 f \n' : `${String(offset).padStart(10, '0')} 00000 n \n`))
    await this.write(`xref\n0 ${this.offsets.length}\n${entries.join('')}trailer\n<< /Size ${this.offsets.length} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  }
}

/** Formats a PDF number with at most four decimals */
function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/\.?0+$/, '')
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Maps pixels to points one to one, scaled down to fit the PDF page limit */
export function pdfPageSize(width: number, height: number): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (longest <= maxPDFPageSide) return { width, height }
  const scale = maxPDFPageSide / longest
  return { width: width * scale, height: height * scale }
}

/** Writes a PDF of full-bleed pages, one per image, to outPath. Streams page by page: the page being written and a bounded read-ahead are in memory. */
export async function writePDF(filePaths: string[], outPath: string, signal: AbortSignal): Promise<void> {
  const sink = Bun.file(outPath).writer({ highWaterMark: WRITE_BUFFER })
  const pdf = new PDFWriter(sink)
  try {
    await writePages(pdf, filePaths, signal)
    await sink.end()
  } catch (err) {
    await Promise.resolve(sink.end()).catch(() => {})
    throw err
  }
  // flush() and end() resolve even after a failed write; the length on disk is the proof
  const written = Bun.file(outPath).size
  if (written !== pdf.position) throw new Error(`write pdf: ${written} of ${pdf.position} bytes reached the disk`)
}

/** Whether another page may be read: up to READ_AHEAD pages and READ_AHEAD_BYTES together, and always a first one */
export function canReadAhead(queuedPages: number, queuedBytes: number, nextBytes: number): boolean {
  return queuedPages === 0 || (queuedPages < READ_AHEAD && queuedBytes + nextBytes <= READ_AHEAD_BYTES)
}

/** Runs re-encodes in arrival order: up to REENCODE_AHEAD at once within maxPDFReencodePixels together, or one alone */
export class ReencodeGate {
  private running = 0
  private pixels = 0
  private waiting: { pixels: number; start: () => void }[] = []

  async run<T>(pixels: number, work: () => Promise<T>): Promise<T> {
    if (this.waiting.length === 0 && this.fits(pixels)) this.admit(pixels)
    else await new Promise<void>((start) => this.waiting.push({ pixels, start }))
    try {
      return await work()
    } finally {
      this.running--
      this.pixels -= pixels
      while (this.waiting.length > 0 && this.fits(this.waiting[0]!.pixels)) {
        const next = this.waiting.shift()!
        this.admit(next.pixels)
        next.start()
      }
    }
  }

  private fits(pixels: number): boolean {
    return this.running === 0 || (this.running < REENCODE_AHEAD && this.pixels + pixels <= maxPDFReencodePixels)
  }

  private admit(pixels: number): void {
    this.running++
    this.pixels += pixels
  }
}

interface PreparedPage {
  config: ImageMetadata
  image: PDFImage
  /** Bytes of the image streams */
  bytes: number
}

async function writePages(pdf: PDFWriter, filePaths: string[], signal: AbortSignal): Promise<void> {
  await pdf.write('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')

  const catalog = pdf.allocate()
  const pages = pdf.allocate()
  const kids: number[] = []

  // The next pages are read and prepared while this one is written, so a decode on Bun's threads overlaps the JS and deflate
  // work of the page before it. A page counts its source bytes until prepared, then its stream bytes, until it is written.
  const stop = new AbortController()
  const prepareSignal = AbortSignal.any([signal, stop.signal])
  const gate = new ReencodeGate()
  const ahead: { page: Promise<PreparedPage | Error>; size: number }[] = []
  let queued = 0
  let next = 0
  try {
    for (let i = 0; i < filePaths.length; i++) {
      while (next < filePaths.length) {
        const size = Bun.file(filePaths[next]!).size
        if (!canReadAhead(ahead.length, queued, size)) break
        const entry = { page: preparePage(filePaths[next++]!, gate, prepareSignal), size }
        void entry.page.then((page) => {
          if (page instanceof Error) return
          queued += page.bytes - entry.size
          entry.size = page.bytes
        })
        ahead.push(entry)
        queued += size
      }
      signal.throwIfAborted()
      const entry = ahead[0]!
      const page = await entry.page
      signal.throwIfAborted()
      if (page instanceof Error) throw page
      kids.push(await writePage(pdf, pages, page))
      ahead.shift()
      queued -= entry.size
    }
  } finally {
    // Pages still queued for a re-encode stop at the gate
    stop.abort()
  }
  signal.throwIfAborted()

  await pdf.object(pages, `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] /Count ${kids.length} >>`)
  await pdf.object(catalog, `<< /Type /Catalog /Pages ${pages} 0 R >>`)
  await pdf.finish(catalog)
}

/** Reads one file and prepares its image; a failure settles as its error, so a prefetch never rejects unhandled */
async function preparePage(src: string, gate: ReencodeGate, signal: AbortSignal): Promise<PreparedPage | Error> {
  try {
    let data: Uint8Array
    try {
      data = await Bun.file(src).bytes()
    } catch (err) {
      throw new Error(`read ${src}: ${message(err)}`, { cause: err })
    }

    let config: ImageMetadata
    try {
      config = await readImageMetadata(data)
    } catch (err) {
      throw new Error(`decode ${src}: ${message(err)}`, { cause: err })
    }

    try {
      checkImageBounds(config.width, config.height)
    } catch (err) {
      throw new Error(`reject ${src}: ${message(err)}`, { cause: err })
    }

    let image: PDFImage
    try {
      image = await preparePDFImage(data, config, gate, signal)
    } catch (err) {
      throw new Error(`prepare ${src} for pdf: ${message(err)}`, { cause: err })
    }
    const parts = [image.data, image.smask ?? []].flat()
    return { config, image, bytes: parts.reduce((sum, part) => sum + part.length, 0) }
  } catch (err) {
    return err instanceof Error ? err : new Error(message(err))
  }
}

/** Writes one prepared image as a full-bleed page and returns the page object */
async function writePage(pdf: PDFWriter, parent: number, { config, image }: PreparedPage): Promise<number> {
  const size = pdfPageSize(config.width, config.height)
  const width = num(size.width)
  const height = num(size.height)

  const imageId = pdf.allocate()
  let smaskRef = ''
  if (image.smask) {
    const smaskId = pdf.allocate()
    await pdf.object(smaskId, `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>`, image.smask)
    smaskRef = ` /SMask ${smaskId} 0 R`
  }

  const decodeParms = image.decodeParms ? ` /DecodeParms ${image.decodeParms}` : ''
  const decode = image.decode ? ` /Decode ${image.decode}` : ''
  await pdf.object(imageId, `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace ${image.colorSpace} /BitsPerComponent ${image.bitsPerComponent} /Filter ${image.filter}${decodeParms}${decode}${smaskRef} >>`, image.data)

  const contentId = pdf.allocate()
  await pdf.object(contentId, '<< >>', Buffer.from(`q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`, 'latin1'))

  const pageId = pdf.allocate()
  await pdf.object(pageId, `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`)
  return pageId
}

/**
 * JPEGs and opaque 8-bit PNGs embed without a decode, as Go's gofpdf took them; 8-bit PNGs with alpha are unfiltered row by row
 * and split into colour and alpha planes without a decode, like gofpdf. 16-bit, interlaced and tRNS PNGs, GIF and WebP are
 * decoded with Bun.Image and re-encoded under the re-encode limit. Splits and decodes run through the gate.
 */
async function preparePDFImage(data: Uint8Array, config: ImageMetadata, gate: ReencodeGate, signal: AbortSignal): Promise<PDFImage> {
  if (config.format === 'jpeg') return jpegImage(data, config)

  const pixels = config.width * config.height
  const reencode = (work: () => Promise<PDFImage>) =>
    gate.run(Math.min(pixels, maxPDFReencodePixels), async () => {
      signal.throwIfAborted()
      return work()
    })

  if (config.format === 'png') {
    const header = readPNGHeader(data)
    if (header.bitDepth <= 8 && !header.interlaced) {
      if (header.colorType === 4 || header.colorType === 6) return reencode(() => splitPNG(readPNGChunks(data), config.width, config.height, PNG_CHANNELS[header.colorType]!))
      const chunks = readPNGChunks(data)
      if (!chunks.some((chunk) => chunk.type === 'tRNS')) return pngImage(chunks, config, header)
    }
  }

  if (pixels > maxPDFReencodePixels) throw new Error(`image ${config.width}x${config.height} is too large to re-encode for pdf (limit ${maxPDFReencodePixels} pixels)`)
  return reencode(() => decodedImage(data))
}

function jpegImage(data: Uint8Array, config: ImageMetadata): PDFImage {
  const { components, adobeTransform } = readJPEGInfo(data)
  const colorSpace = components === 1 ? '/DeviceGray' : components === 3 ? '/DeviceRGB' : '/DeviceCMYK'
  // Adobe writes CMYK JPEGs inverted
  const decode = components === 4 && adobeTransform !== null ? '[1 0 1 0 1 0 1 0]' : undefined
  return { width: config.width, height: config.height, colorSpace, bitsPerComponent: 8, filter: '/DCTDecode', decode, data }
}

function idatParts(chunks: PNGChunk[]): Uint8Array[] {
  const parts = chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)
  if (parts.length === 0) throw new Error('png: invalid format: missing IDAT')
  return parts
}

/** Embeds the PNG's own zlib stream; PDF's PNG predictors undo its row filters */
function pngImage(chunks: PNGChunk[], config: ImageMetadata, header: PNGHeader): PDFImage {
  let colorSpace = header.colorType === 0 ? '/DeviceGray' : '/DeviceRGB'
  if (header.colorType === 3) {
    const palette = chunks.find((chunk) => chunk.type === 'PLTE')?.data
    if (!palette || palette.length === 0 || palette.length % 3 !== 0 || palette.length > 768) throw new Error('png: invalid format: bad PLTE')
    colorSpace = `[/Indexed /DeviceRGB ${palette.length / 3 - 1} <${Buffer.from(palette).toString('hex')}>]`
  }

  const colors = header.colorType === 2 ? 3 : 1
  return {
    width: config.width,
    height: config.height,
    colorSpace,
    bitsPerComponent: header.bitDepth,
    filter: '/FlateDecode',
    decodeParms: `<< /Predictor 15 /Colors ${colors} /BitsPerComponent ${header.bitDepth} /Columns ${config.width} >>`,
    data: idatParts(chunks)
  }
}

// Stream buffering a plane block deep keeps the deflate thread fed while the next rows are unfiltered; every output chunk costs a callback
const DEFLATE_OPTIONS = { chunkSize: PLANE_BLOCK, highWaterMark: PLANE_BLOCK }

/** Deflates what it is given as it arrives and keeps only the compressed parts */
class Deflater {
  private stream = zlib.createDeflate(DEFLATE_OPTIONS)
  private parts: Uint8Array[] = []
  private done: Promise<void>

  constructor() {
    this.stream.on('data', (part: Uint8Array) => this.parts.push(part))
    this.done = new Promise((resolve, reject) => {
      this.stream.on('end', resolve)
      this.stream.on('error', reject)
    })
    this.done.catch(() => {})
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.stream.write(bytes)) await Promise.race([once(this.stream, 'drain'), this.done])
  }

  async finish(): Promise<Uint8Array[]> {
    this.stream.end()
    await this.done
    return this.parts
  }

  destroy(): void {
    this.stream.destroy()
  }
}

/** The rows of one output plane gathered into blocks for a Deflater; callers flush when full(), fill block from length and bump length */
class Plane {
  readonly deflater = new Deflater()
  block: Uint8Array
  length = 0

  constructor(readonly rowBytes: number) {
    this.block = new Uint8Array(Math.max(PLANE_BLOCK, rowBytes))
  }

  /** Whether the block lacks room for one more row */
  full(): boolean {
    return this.length + this.rowBytes > this.block.length
  }

  async flush(): Promise<void> {
    if (this.length === 0) return
    const full = this.block.subarray(0, this.length)
    this.block = new Uint8Array(this.block.length)
    this.length = 0
    await this.deflater.write(full)
  }

  async finish(): Promise<Uint8Array[]> {
    await this.flush()
    return this.deflater.finish()
  }
}

const ZLIB_HEADER = new Uint8Array([0x78, 0x9c])

/**
 * Deflates a whole plane in one call into the parts of a zlib stream, as FlateDecode reads it. Bun.deflateSync writes raw
 * deflate only, so the zlib header and Adler-32 trailer go around it; it takes about two thirds of the time of node:zlib at the same level.
 */
function deflatePlane(plane: Uint8Array<ArrayBuffer>): Uint8Array[] {
  const trailer = new Uint8Array(4)
  new DataView(trailer.buffer).setUint32(0, Bun.hash.adler32(plane))
  return [ZLIB_HEADER, Bun.deflateSync(plane, { level: 6 }), trailer]
}

const TRANSLUCENT = 1
const COLORED = 2

/** TRANSLUCENT when a pixel in the row has alpha under 255, COLORED when one has unequal colour channels */
function rowTraits(row: Uint8Array, channels: number, colorIn: number): number {
  let alpha = 255
  let spread = 0
  if (colorIn === 3) for (let i = 0; i < row.length; i += channels) spread |= (row[i]! ^ row[i + 1]!) | (row[i]! ^ row[i + 2]!)
  if (colorIn !== channels) for (let i = colorIn; i < row.length; i += channels) alpha &= row[i]!
  return (alpha === 255 ? 0 : TRANSLUCENT) | (spread === 0 ? 0 : COLORED)
}

/**
 * Copies a row's colour samples, all three or the first, into color from c, and its alpha samples into alpha from a.
 * Returns the row's traits, alpha counting only when alpha is given.
 */
function splitRow(row: Uint8Array, channels: number, colorIn: number, colorOut: number, color: Uint8Array, c: number, alpha: Uint8Array | null, a: number): number {
  if (colorOut === channels) {
    color.set(row, c)
    return rowTraits(row, channels, colorIn)
  }
  let opaque = 255
  let spread = 0
  for (let i = 0; i < row.length; i += channels) {
    const r = row[i]!
    color[c++] = r
    if (colorIn === 3) {
      const g = row[i + 1]!
      const b = row[i + 2]!
      spread |= (r ^ g) | (r ^ b)
      if (colorOut === 3) {
        color[c++] = g
        color[c++] = b
      }
    }
    if (alpha) {
      const value = row[i + colorIn]!
      opaque &= value
      alpha[a++] = value
    }
  }
  return (opaque === 255 ? 0 : TRANSLUCENT) | (spread === 0 ? 0 : COLORED)
}

/** Keeps the first of every three samples, in place, and returns them */
function firstOfThree(plane: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const n = plane.length / 3
  for (let i = 0; i < n; i++) plane[i] = plane[i * 3]!
  return plane.subarray(0, n)
}

/**
 * Splits a non-interlaced 8-bit PNG into a deflated Gray or RGB plane plus an alpha SMask when any pixel is translucent.
 * Bun has no row-unfilter API, so rows are unfiltered in JS as they stream out of the inflater. Within the re-encode
 * limit one pass gathers the colour and alpha planes whole, about 4 bytes a pixel, and settles gray and opaque at the end.
 * A larger image is never held whole: a first pass settles gray and opaque, stopping once both are settled, and the
 * second streams the planes into deflaters. The per-pixel loops live in plain functions: locals of an async function
 * that live across an await are several times slower.
 */
export async function splitPNG(chunks: PNGChunk[], width: number, height: number, channels: number, whole = width * height <= maxPDFReencodePixels): Promise<PDFImage> {
  const parts = idatParts(chunks)
  const stride = width * channels
  const colorIn = channels === 2 || channels === 4 ? channels - 1 : channels
  const image = { width, height, bitsPerComponent: 8, filter: '/FlateDecode' } as const

  if (whole) {
    let color = new Uint8Array(width * height * colorIn)
    const alpha = colorIn === channels ? null : new Uint8Array(width * height)
    let traits = 0
    let y = 0
    for await (const row of readPNGRows(parts, stride, height, channels)) {
      traits |= splitRow(row, channels, colorIn, colorIn, color, y * width * colorIn, alpha, y * width)
      y++
    }
    if (colorIn === 3 && !(traits & COLORED)) color = firstOfThree(color)
    const smask = alpha && traits & TRANSLUCENT ? deflatePlane(alpha) : undefined
    return { ...image, colorSpace: traits & COLORED ? '/DeviceRGB' : '/DeviceGray', data: deflatePlane(color), smask }
  }

  const possible = (colorIn === channels ? 0 : TRANSLUCENT) | (colorIn === 3 ? COLORED : 0)
  let traits = 0
  if (possible !== 0) {
    for await (const row of readPNGRows(parts, stride, height, channels)) {
      traits |= rowTraits(row, channels, colorIn)
      if (traits === possible) break
    }
  }

  const colorOut = traits & COLORED ? 3 : 1
  const color = new Plane(width * colorOut)
  const alpha = traits & TRANSLUCENT ? new Plane(width) : null
  try {
    for await (const row of readPNGRows(parts, stride, height, channels)) {
      if (color.full()) await color.flush()
      if (alpha?.full()) await alpha.flush()
      splitRow(row, channels, colorIn, colorOut, color.block, color.length, alpha?.block ?? null, alpha?.length ?? 0)
      color.length += color.rowBytes
      if (alpha) alpha.length += width
    }
    const [data, smask] = await Promise.all([color.finish(), alpha?.finish()])
    return { ...image, colorSpace: colorOut === 1 ? '/DeviceGray' : '/DeviceRGB', data, smask }
  } catch (err) {
    color.deflater.destroy()
    alpha?.deflater.destroy()
    throw err
  }
}

/**
 * Decodes with Bun.Image into 8-bit Gray or RGB, plus an alpha SMask when any pixel is translucent.
 * Bun.Image has no raw-pixel output and writes 8-bit RGBA; its uncompressed PNG is the cheapest way back to pixels.
 */
async function decodedImage(data: Uint8Array): Promise<PDFImage> {
  const png = await new Bun.Image(data, { maxPixels: maxPDFReencodePixels, autoOrient: false }).png({ compressionLevel: 0 }).bytes()
  const header = readPNGHeader(png)
  const channels = PNG_CHANNELS[header.colorType]
  if (header.bitDepth !== 8 || header.interlaced || !channels) throw new Error('unexpected decoder output')

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return splitPNG(readPNGChunks(png), view.getUint32(16), view.getUint32(20), channels)
}
