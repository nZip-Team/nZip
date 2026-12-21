import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

import { readPNGChunks, readPNGRows, unfilterPNGRow } from '../Server/Core/Image'
import { canReadAhead, maxPDFReencodePixels, ReencodeGate, splitPNG, writePDF } from '../Server/Core/PDF'

let dir: string

function u32(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(value >>> 0)
  return b
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  return Buffer.concat([u32(data.length), body, u32(zlib.crc32(body))])
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** The encoder side of a PNG row filter */
function filterRow(filter: number, row: Uint8Array, prev: Uint8Array, bpp: number): Buffer {
  const out = Buffer.alloc(row.length + 1)
  out[0] = filter
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp]! : 0
    const b = prev[i]!
    const c = i >= bpp ? prev[i - bpp]! : 0
    const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]!
    out[i + 1] = (row[i]! - predicted) & 255
  }
  return out
}

let seed = 7
function noise(): number {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
  return seed >>> 24
}

/** Rows of pixels from a function, filtered with filter y % 5 */
function buildPNG(width: number, height: number, colorType: number, pixel: (x: number, y: number) => number[], idatPiece = 0): { png: Buffer; rows: Buffer[] } {
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]!
  const rows: Buffer[] = []
  const filtered: Buffer[] = []
  let prev: Uint8Array = Buffer.alloc(width * channels)
  for (let y = 0; y < height; y++) {
    const row = Buffer.from(Array.from({ length: width }, (_, x) => pixel(x, y)).flat())
    rows.push(row)
    filtered.push(filterRow(y % 5, row, prev, channels))
    prev = row
  }
  const packed = zlib.deflateSync(Buffer.concat(filtered))
  const pieces: Buffer[] = []
  for (let i = 0; i < packed.length; i += idatPiece || packed.length) pieces.push(pngChunk('IDAT', packed.subarray(i, i + (idatPiece || packed.length))))
  const ihdr = Buffer.concat([u32(width), u32(height), Buffer.from([8, colorType, 0, 0, 0])])
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), ...pieces, pngChunk('IEND', new Uint8Array())])
  return { png, rows }
}

/** The image streams of a PDF in file order, inflated, with their dictionaries */
function imageStreams(pdf: Buffer): { dict: string; data: Buffer }[] {
  const text = pdf.toString('latin1')
  const found: { dict: string; data: Buffer }[] = []
  for (const match of text.matchAll(/<<([^\n]*\/Subtype \/Image[^\n]*)\/Length (\d+) >>\nstream\n/g)) {
    const start = match.index + match[0].length
    found.push({ dict: match[1]!, data: pdf.subarray(start, start + Number(match[2])) })
  }
  return found
}

async function pdfOf(files: Buffer[]): Promise<Buffer> {
  const paths = await Promise.all(
    files.map(async (data, i) => {
      const file = path.join(dir, `in-${crypto.randomUUID()}-${i}.png`)
      await Bun.write(file, data)
      return file
    })
  )
  const out = path.join(dir, `out-${crypto.randomUUID()}.pdf`)
  await writePDF(paths, out, new AbortController().signal)
  return fs.readFile(out)
}

/** Splits unfiltered rows into the planes a PDF page should carry */
function planes(rows: Buffer[], channels: number, colorIn: number, gray: boolean): { color: Buffer; alpha: Buffer } {
  const color: number[] = []
  const alpha: number[] = []
  for (const row of rows) {
    for (let i = 0; i < row.length; i += channels) {
      color.push(row[i]!)
      if (colorIn === 3 && !gray) color.push(row[i + 1]!, row[i + 2]!)
      if (channels === 2 || channels === 4) alpha.push(row[i + colorIn]!)
    }
  }
  return { color: Buffer.from(color), alpha: Buffer.from(alpha) }
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nzip-pdf-stream-test-'))
})

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('unfilterPNGRow', () => {
  test('undoes every filter at every pixel size', () => {
    for (const bpp of [1, 2, 3, 4]) {
      const width = 37
      let prev: Uint8Array = Buffer.alloc(width * bpp)
      for (let y = 0; y < 10; y++) {
        const row = Buffer.from(Array.from({ length: width * bpp }, noise))
        for (const filter of [0, 1, 2, 3, 4]) {
          const filtered = filterRow(filter, row, prev, bpp)
          const out = new Uint8Array(row.length)
          unfilterPNGRow(filtered[0]!, filtered, 1, out, prev, bpp)
          expect(Buffer.from(out).equals(row)).toBe(true)
        }
        prev = row
      }
    }
  })

  test('rejects unknown filter types', () => {
    expect(() => unfilterPNGRow(5, new Uint8Array(4), 0, new Uint8Array(3), new Uint8Array(3), 1)).toThrow('bad filter type 5')
  })
})

describe('readPNGRows', () => {
  const pixel = (x: number, y: number) => [x * 3 + y, noise(), y * 5, noise()]

  test('yields the rows of an IDAT stream cut into odd pieces', async () => {
    const { png, rows } = buildPNG(23, 17, 6, pixel, 61)
    const idat = chunksOf(png)
    expect(idat.length).toBeGreaterThan(10)
    const seen: Buffer[] = []
    for await (const row of readPNGRows(idat, 23 * 4, 17, 4)) seen.push(Buffer.from(row))
    expect(seen.length).toBe(17)
    seen.forEach((row, y) => expect(row.equals(rows[y]!)).toBe(true))
  })

  test('stops early and rejects short data', async () => {
    const { png } = buildPNG(23, 17, 6, pixel)
    let count = 0
    for await (const _ of readPNGRows(chunksOf(png), 23 * 4, 17, 4)) if (++count === 3) break
    expect(count).toBe(3)

    const idat = chunksOf(png)
    await expect(drain(readPNGRows(idat, 23 * 4, 40, 4))).rejects.toThrow('short pixel data')
    const cut = [idat[0]!.subarray(0, 40)]
    await expect(drain(readPNGRows(cut, 23 * 4, 17, 4))).rejects.toThrow()
  })
})

function chunksOf(png: Buffer): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let pos = 8; pos < png.length;) {
    const length = png.readUInt32BE(pos)
    if (png.toString('latin1', pos + 4, pos + 8) === 'IDAT') out.push(png.subarray(pos + 8, pos + 8 + length))
    pos += 12 + length
  }
  return out
}

async function drain(rows: AsyncGenerator<Uint8Array>): Promise<void> {
  for await (const _ of rows);
}

describe('writePDF PNG planes', () => {
  const W = 29
  const H = 23

  test('translucent RGBA splits into RGB and an alpha SMask', async () => {
    const { png, rows } = buildPNG(W, H, 6, (x) => [noise(), noise(), noise(), x < 5 ? 100 : 255], 200)
    const [alpha, color] = imageStreams(await pdfOf([png]))
    const expected = planes(rows, 4, 3, false)
    expect(alpha!.dict).toContain('/ColorSpace /DeviceGray')
    expect(color!.dict).toContain('/ColorSpace /DeviceRGB')
    expect(color!.dict).toContain('/SMask')
    expect(zlib.inflateSync(color!.data).equals(expected.color)).toBe(true)
    expect(zlib.inflateSync(alpha!.data).equals(expected.alpha)).toBe(true)
  })

  test('translucent gray RGBA stores one colour channel', async () => {
    const { png, rows } = buildPNG(W, H, 6, (x, y) => [((v) => [v, v, v])(x * 8 + y), 200 - x].flat())
    const [alpha, color] = imageStreams(await pdfOf([png]))
    const expected = planes(rows, 4, 3, true)
    expect(color!.dict).toContain('/ColorSpace /DeviceGray')
    expect(zlib.inflateSync(color!.data).equals(expected.color)).toBe(true)
    expect(zlib.inflateSync(alpha!.data).equals(expected.alpha)).toBe(true)
  })

  test('gray with alpha keeps its gray channel and alpha', async () => {
    const { png, rows } = buildPNG(W, H, 4, (_, y) => [noise(), y < 3 ? 0 : 255])
    const [alpha, color] = imageStreams(await pdfOf([png]))
    const expected = planes(rows, 2, 1, true)
    expect(color!.dict).toContain('/ColorSpace /DeviceGray')
    expect(zlib.inflateSync(color!.data).equals(expected.color)).toBe(true)
    expect(zlib.inflateSync(alpha!.data).equals(expected.alpha)).toBe(true)
  })

  test('opaque RGBA drops the alpha channel and gets no SMask', async () => {
    const { png, rows } = buildPNG(W, H, 6, (x, y) => [noise(), x, y, 255])
    const streams = imageStreams(await pdfOf([png]))
    expect(streams.length).toBe(1)
    expect(streams[0]!.dict).not.toContain('/SMask')
    expect(streams[0]!.dict).toContain('/ColorSpace /DeviceRGB')
    expect(zlib.inflateSync(streams[0]!.data).equals(planes(rows, 4, 3, false).color)).toBe(true)
  })

  test('opaque gray RGBA and gray-alpha collapse to one channel', async () => {
    const rgba = buildPNG(W, H, 6, (x) => [x, x, x, 255])
    const grayAlpha = buildPNG(W, H, 4, (x) => [x * 2, 255])
    const [a, b] = imageStreams(await pdfOf([rgba.png, grayAlpha.png]))
    for (const [stream, rows, channels, colorIn] of [[a!, rgba.rows, 4, 3] as const, [b!, grayAlpha.rows, 2, 1] as const]) {
      expect(stream.dict).toContain('/ColorSpace /DeviceGray')
      expect(stream.dict).not.toContain('/SMask')
      expect(zlib.inflateSync(stream.data).equals(planes(rows, channels, colorIn, true).color)).toBe(true)
    }
  })

  test('rows that nearly fill a deflate block', async () => {
    const width = 65000
    const { png, rows } = buildPNG(width, 3, 6, (x, y) => [x, y, noise(), x % 2 ? 255 : 7])
    const [alpha, color] = imageStreams(await pdfOf([png]))
    const expected = planes(rows, 4, 3, false)
    expect(zlib.inflateSync(color!.data).equals(expected.color)).toBe(true)
    expect(zlib.inflateSync(alpha!.data).equals(expected.alpha)).toBe(true)
  })

  test('a corrupt IDAT stream names the file', async () => {
    const { png } = buildPNG(W, H, 6, () => [1, 2, 3, 4])
    const bad = Buffer.from(png)
    bad.fill(0xaa, 50, 60)
    await expect(pdfOf([bad])).rejects.toThrow(/prepare .* for pdf/)
  })

  test('the streamed split of a large image matches the whole one', async () => {
    const cases = [buildPNG(W, H, 6, (x) => [noise(), noise(), noise(), x < 5 ? 100 : 255], 50), buildPNG(W, H, 6, (x) => [x, x, x, 255]), buildPNG(W, H, 6, (x, y) => [x, x, x, 90 + y]), buildPNG(W, H, 4, (_, y) => [noise(), y < 3 ? 0 : 255])]
    for (const { png } of cases) {
      const chunks = readPNGChunks(png)
      const channels = png[25] === 4 ? 2 : 4
      const [whole, streamed] = await Promise.all([splitPNG(chunks, W, H, channels, true), splitPNG(chunks, W, H, channels, false)])
      expect(streamed.colorSpace).toBe(whole.colorSpace)
      expect(zlib.inflateSync(Buffer.concat([streamed.data].flat())).equals(zlib.inflateSync(Buffer.concat([whole.data].flat())))).toBe(true)
      expect(streamed.smask === undefined).toBe(whole.smask === undefined)
      if (whole.smask) expect(zlib.inflateSync(Buffer.concat(streamed.smask!)).equals(zlib.inflateSync(Buffer.concat(whole.smask)))).toBe(true)
    }
  })
})

describe('writePDF embeds', () => {
  const W = 31
  const H = 19

  test('a JPEG goes in byte for byte as DCTDecode', async () => {
    const jpeg = await new Bun.Image(buildPNG(W, H, 2, (x, y) => [x * 8, y * 12, noise()]).png).jpeg({ quality: 85 }).bytes()
    const [image] = imageStreams(await pdfOf([Buffer.from(jpeg)]))
    expect(image!.dict).toContain(`/Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`)
    expect(image!.data.equals(jpeg)).toBe(true)
  })

  test('an opaque PNG passes its IDAT stream through with the PNG predictor', async () => {
    for (const [colorType, colors, colorSpace] of [
      [2, 3, '/DeviceRGB'],
      [0, 1, '/DeviceGray']
    ] as const) {
      const { png, rows } = buildPNG(W, H, colorType, (x, y) => (colorType === 2 ? [x * 8, noise(), y * 12] : [noise()]), 40)
      const [image] = imageStreams(await pdfOf([png]))
      expect(image!.dict).toContain(`/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${W} >>`)
      expect(image!.data.equals(Buffer.concat(chunksOf(png)))).toBe(true)
      // The stream holds the filtered rows; undoing the filters gives the pixels
      const filtered = zlib.inflateSync(image!.data)
      let prev: Uint8Array = new Uint8Array(W * colors)
      rows.forEach((row, y) => {
        const out = new Uint8Array(W * colors)
        unfilterPNGRow(filtered[y * (W * colors + 1)]!, filtered, y * (W * colors + 1) + 1, out, prev, colors)
        expect(Buffer.from(out).equals(row)).toBe(true)
        prev = out
      })
    }
  })

  test('a translucent WebP is decoded into RGB and an alpha SMask', async () => {
    const { png, rows } = buildPNG(W, H, 6, (x, y) => [x * 8, y * 12, noise(), x < 10 ? 60 + y : 255])
    const webp = await new Bun.Image(png).webp({ lossless: true }).bytes()
    const [alpha, color] = imageStreams(await pdfOf([Buffer.from(webp)]))
    const expected = planes(rows, 4, 3, false)
    expect(color!.dict).toContain('/ColorSpace /DeviceRGB')
    expect(color!.dict).toContain('/SMask')
    expect(zlib.inflateSync(color!.data).equals(expected.color)).toBe(true)
    expect(zlib.inflateSync(alpha!.data).equals(expected.alpha)).toBe(true)
  })

  test('an opaque WebP gets no SMask, and a gray one stores one channel', async () => {
    const colored = buildPNG(W, H, 6, (x, y) => [x * 8, y * 12, noise(), 255])
    const gray = buildPNG(W, H, 6, (x, y) => [((v) => [v, v, v])((x * 5 + y * 3) & 255), 255].flat())
    const files = await Promise.all([colored.png, gray.png].map(async (png) => Buffer.from(await new Bun.Image(png).webp({ lossless: true }).bytes())))
    const streams = imageStreams(await pdfOf(files))
    expect(streams.length).toBe(2)
    expect(streams.some((stream) => stream.dict.includes('/SMask'))).toBe(false)
    expect(streams[0]!.dict).toContain('/ColorSpace /DeviceRGB')
    expect(zlib.inflateSync(streams[0]!.data).equals(planes(colored.rows, 4, 3, false).color)).toBe(true)
    expect(streams[1]!.dict).toContain('/ColorSpace /DeviceGray')
    expect(zlib.inflateSync(streams[1]!.data).equals(planes(gray.rows, 4, 3, true).color)).toBe(true)
  })

  test('pages keep their order while later ones are prepared ahead', async () => {
    const widths = Array.from({ length: 12 }, (_, i) => 20 + i)
    const files = await Promise.all(
      widths.map(async (width, i) => {
        const png = buildPNG(width, 9, 6, () => [noise(), noise(), noise(), 200]).png
        // Re-encoded WebP pages take longer than the JPEG pages after them
        return Buffer.from(await (i % 2 ? new Bun.Image(png).jpeg() : new Bun.Image(png).webp({ quality: 90 })).bytes())
      })
    )
    const pdf = (await pdfOf(files)).toString('latin1')
    const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 (\d+) (\d+)\]/g)].map((m) => Number(m[1]))
    expect(boxes).toEqual(widths)
  })

  test('a bad page fails the build by name while the pages after it are prepared', async () => {
    const webp = Buffer.from(await new Bun.Image(buildPNG(W, H, 6, () => [noise(), 1, 2, 3]).png).webp().bytes())
    const files = [webp, webp, Buffer.from('not an image'), webp, webp, webp]
    await expect(pdfOf(files)).rejects.toThrow(/decode .*-2\.png: image: unknown format/)
  })
})

describe('ReencodeGate', () => {
  /** Runs a job that holds its slot until its release is called */
  function job(gate: ReencodeGate, log: string[], name: string, pixels: number): { done: Promise<void>; release: () => void } {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const done = gate.run(pixels, async () => {
      log.push(name)
      await held
    })
    return { done, release }
  }

  test('runs two at once, in arrival order', async () => {
    const gate = new ReencodeGate()
    const log: string[] = []
    const [a, b, c] = ['a', 'b', 'c'].map((name) => job(gate, log, name, 1000))
    await Bun.sleep(0)
    expect(log).toEqual(['a', 'b'])
    b!.release()
    await b!.done
    await Bun.sleep(0)
    expect(log).toEqual(['a', 'b', 'c'])
    a!.release()
    c!.release()
    await Promise.all([a!.done, c!.done])
  })

  test('a page at the pixel limit runs alone, and later pages wait behind it', async () => {
    const gate = new ReencodeGate()
    const log: string[] = []
    const small = job(gate, log, 'small', 1000)
    const big = job(gate, log, 'big', maxPDFReencodePixels)
    const after = job(gate, log, 'after', 1000)
    await Bun.sleep(0)
    expect(log).toEqual(['small'])
    small.release()
    await small.done
    await Bun.sleep(0)
    expect(log).toEqual(['small', 'big'])
    big.release()
    await big.done
    await Bun.sleep(0)
    expect(log).toEqual(['small', 'big', 'after'])
    after.release()
    await after.done
  })

  test('a failed job frees its slot', async () => {
    const gate = new ReencodeGate()
    await expect(gate.run(1, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await gate.run(maxPDFReencodePixels, async () => 'ran')).toBe('ran')
  })
})

describe('canReadAhead', () => {
  test('bounds the queue by pages and bytes, and always admits a first page', () => {
    expect(canReadAhead(0, 0, 64 << 20)).toBe(true)
    expect(canReadAhead(1, 64 << 20, 1)).toBe(false)
    expect(canReadAhead(3, 10 << 20, 20 << 20)).toBe(true)
    expect(canReadAhead(3, 10 << 20, (22 << 20) + 1)).toBe(false)
    expect(canReadAhead(7, 1000, 1000)).toBe(true)
    expect(canReadAhead(8, 1000, 1000)).toBe(false)
  })
})
