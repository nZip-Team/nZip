import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

import { checkImageBounds, isCompleteImageFile, isImageContent, isImageFile, readJPEGInfo } from '../Server/Core/Image'
import { maxPDFPageSide, pdfPageSize, writePDF } from '../Server/Core/PDF'

const W = 24
const H = 16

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

/** PNG from unfiltered scanlines; extra chunks go before IDAT */
function encodePNG(width: number, height: number, bitDepth: number, colorType: number, scanlines: Uint8Array, opts: { interlace?: boolean; extra?: Buffer[] } = {}): Buffer {
  const ihdr = Buffer.concat([u32(width), u32(height), Buffer.from([bitDepth, colorType, 0, 0, opts.interlace ? 1 : 0])])
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), ...(opts.extra ?? []), pngChunk('IDAT', zlib.deflateSync(scanlines)), pngChunk('IEND', new Uint8Array())])
}

/** Rows prefixed with filter 0, from a pixel function returning bytes per pixel */
function scanlines(width: number, height: number, pixel: (x: number, y: number) => number[], xs?: number[], ys?: number[]): Buffer {
  const rows: number[] = []
  for (const y of ys ?? Array.from({ length: height }, (_, i) => i)) {
    rows.push(0)
    for (const x of xs ?? Array.from({ length: width }, (_, i) => i)) rows.push(...pixel(x, y))
  }
  return Buffer.from(rows)
}

const rgb = (x: number, y: number) => [x * 10, y * 15, 200]

function rgbaPNG(): Buffer {
  return encodePNG(
    W,
    H,
    8,
    6,
    scanlines(W, H, (x, y) => [...rgb(x, y), x < W / 2 ? 255 : 128])
  )
}

function rgb16PNG(): Buffer {
  return encodePNG(
    W,
    H,
    16,
    2,
    scanlines(W, H, (x, y) => rgb(x, y).flatMap((v) => [v, 0x80]))
  )
}

function interlacedPNG(): Buffer {
  const passes = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2]
  ] as const
  const parts = passes.map(([x0, y0, dx, dy]) => {
    const xs = Array.from({ length: Math.ceil((W - x0) / dx) }, (_, i) => x0 + i * dx).filter((x) => x < W)
    const ys = Array.from({ length: Math.ceil((H - y0) / dy) }, (_, i) => y0 + i * dy).filter((y) => y < H)
    return xs.length && ys.length ? scanlines(W, H, rgb, xs, ys) : Buffer.alloc(0)
  })
  return encodePNG(W, H, 8, 2, Buffer.concat(parts), { interlace: true })
}

function palettePNG(): Buffer {
  const plte = pngChunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]))
  // 2 bits a pixel, four to a byte
  const rows: number[] = []
  for (let y = 0; y < H; y++) {
    rows.push(0)
    for (let x = 0; x < W; x += 4) rows.push(((y % 4) << 6) | (((y + 1) % 4) << 4) | (((y + 2) % 4) << 2) | ((y + 3) % 4))
  }
  return encodePNG(W, H, 2, 3, Buffer.from(rows), { extra: [plte] })
}

/** GIF with 7-bit LZW codes written as bytes: a clear code every 126 literals keeps the code width at 8 */
function encodeGIF(): Buffer {
  const palette = Buffer.alloc(128 * 3)
  for (let i = 0; i < 128; i++) palette.set([i * 2, 255 - i * 2, 100], i * 3)
  const codes: number[] = []
  for (let i = 0; i < W * H; i++) {
    if (i % 126 === 0) codes.push(128)
    codes.push((i % W) * 5)
  }
  codes.push(129)
  const blocks: number[] = []
  for (let i = 0; i < codes.length; i += 255) {
    const block = codes.slice(i, i + 255)
    blocks.push(block.length, ...block)
  }
  const screen = Buffer.alloc(7)
  screen.writeUInt16LE(W, 0)
  screen.writeUInt16LE(H, 2)
  screen[4] = 0xf6
  const descriptor = Buffer.alloc(10)
  descriptor[0] = 0x2c
  descriptor.writeUInt16LE(W, 5)
  descriptor.writeUInt16LE(H, 7)
  return Buffer.concat([Buffer.from('GIF89a', 'latin1'), screen, palette, descriptor, Buffer.from([7, ...blocks, 0, 0x3b])])
}

/** Baseline grayscale JPEG of one flat level, all-ones quantisation and two-code Huffman tables */
function grayJPEG(level: number): Buffer {
  const blocks = (W / 8) * (H / 8)
  const dc = (level - 128) * 8
  const category = Math.abs(dc).toString(2).length
  let bits = '00' + (dc >= 0 ? dc.toString(2) : (~-dc & ((1 << category) - 1)).toString(2).padStart(category, '0')) + '0'
  for (let i = 1; i < blocks; i++) bits += '01' + '0'
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1')
  const scan: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    const byte = parseInt(bits.slice(i, i + 8), 2)
    scan.push(byte)
    if (byte === 0xff) scan.push(0)
  }
  const segment = (marker: number, data: number[]) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff, ...data]
  const counts = (n: number, length: number) => Array.from({ length: 16 }, (_, i) => (i === length - 1 ? n : 0))
  return Buffer.from([0xff, 0xd8, ...segment(0xdb, [0, ...new Array(64).fill(1)]), ...segment(0xc0, [8, 0, H, 0, W, 1, 1, 0x11, 0]), ...segment(0xc4, [0x00, ...counts(2, 2), category, 0]), ...segment(0xc4, [0x10, ...counts(1, 1), 0]), ...segment(0xda, [1, 1, 0x00, 0, 63, 0]), ...scan, 0xff, 0xd9])
}

/** Checks the xref offsets, trailer and page tree, and returns the page MediaBoxes */
function parsePDF(pdf: Buffer): { pages: number[][]; text: string } {
  const text = pdf.toString('latin1')
  expect(text.startsWith('%PDF-1.4\n')).toBe(true)
  expect(text.endsWith('%%EOF\n')).toBe(true)

  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1])
  expect(text.slice(startxref, startxref + 5)).toBe('xref\n')
  const [, first, count] = /^xref\n(\d+) (\d+)\n/.exec(text.slice(startxref)) ?? []
  expect(Number(first)).toBe(0)
  const entries = text
    .slice(startxref)
    .split('\n')
    .slice(2, 2 + Number(count))
  entries.slice(1).forEach((entry, i) => {
    const offset = Number(entry.slice(0, 10))
    expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`)
  })
  expect(text).toContain(`/Size ${count} /Root 1 0 R`)

  for (const match of text.matchAll(/\/Length (\d+) >>\nstream\n/g)) {
    const end = match.index + match[0].length + Number(match[1])
    expect(text.slice(end, end + 10)).toBe('\nendstream')
  }

  const pages = [...text.matchAll(/\/Type \/Page \/Parent 2 0 R \/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map((m) => [Number(m[1]), Number(m[2])])
  expect(text).toContain(`/Count ${pages.length} >>`)
  return { pages, text }
}

async function buildPDF(files: string[], signal = new AbortController().signal): Promise<Buffer> {
  const out = path.join(dir, `out-${crypto.randomUUID()}.pdf`)
  await writePDF(files, out, signal)
  return fs.readFile(out)
}

const fixtures: Record<string, string> = {}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nzip-pdf-test-'))
  const opaque = encodePNG(W, H, 8, 2, scanlines(W, H, rgb))
  const images: Record<string, Uint8Array> = {
    'rgb.jpg': await new Bun.Image(opaque).jpeg({ quality: 90 }).bytes(),
    'progressive.jpg': await new Bun.Image(opaque).jpeg({ progressive: true }).bytes(),
    'gray.jpg': grayJPEG(200),
    'rgba.png': rgbaPNG(),
    'rgb16.png': rgb16PNG(),
    'interlaced.png': interlacedPNG(),
    'palette.png': palettePNG(),
    'image.gif': encodeGIF(),
    'image.webp': await new Bun.Image(opaque).webp({ quality: 90 }).bytes(),
    'tall.png': encodePNG(
      20,
      20000,
      8,
      0,
      scanlines(20, 20000, () => [90])
    ),
    'huge.png': encodePNG(70000, 70000, 8, 2, Buffer.alloc(16)),
    'manypixels.png': encodePNG(20000, 20000, 8, 2, Buffer.alloc(16)),
    'reencode.png': encodePNG(7000, 7000, 16, 2, Buffer.alloc(16)),
    'notimage.txt': Buffer.from('hello')
  }
  for (const [name, data] of Object.entries(images)) {
    fixtures[name] = path.join(dir, name)
    await Bun.write(fixtures[name]!, data)
  }
})

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('fixtures', () => {
  test('decode in Bun.Image as built', async () => {
    for (const name of ['gray.jpg', 'rgb16.png', 'interlaced.png', 'palette.png', 'image.gif']) {
      const meta = await new Bun.Image(await Bun.file(fixtures[name]!).bytes()).metadata()
      expect([meta.width, meta.height]).toEqual([W, H])
    }
    const gray = await new Bun.Image(await Bun.file(fixtures['gray.jpg']!).bytes()).png({ compressionLevel: 0 }).bytes()
    expect(gray.length).toBeGreaterThan(0)
  })
})

describe('isImageContent', () => {
  test('matches the image types Go sniffs', () => {
    for (const head of ['\xff\xd8\xff\xe0', '\x89PNG\r\n\x1a\n', 'GIF87a', 'GIF89a', 'BM', '\0\0\x01\0', '\0\0\x02\0', 'RIFF\x10\0\0\0WEBPVP8 ']) {
      expect(isImageContent(Buffer.from(head, 'latin1'))).toBe(true)
    }
  })

  test('rejects everything else', () => {
    for (const head of ['', '<html>', '%PDF-1.4', 'RIFF\x10\0\0\0WAVEfmt ', 'RIFF\x10\0\0\0WEBPXX', 'GIF88a', '\xff\xd8', 'PK\x03\x04']) {
      expect(isImageContent(Buffer.from(head, 'latin1'))).toBe(false)
    }
  })

  test('isImageFile reads the head of a file', async () => {
    expect(await isImageFile(fixtures['rgb.jpg']!)).toBe(true)
    expect(await isImageFile(fixtures['notimage.txt']!)).toBe(false)
    expect(await isImageFile(path.join(dir, 'missing.jpg'))).toBe(false)
  })
})

describe('isCompleteImageFile', () => {
  test('accepts whole pages and rejects ones cut short', async () => {
    for (const name of ['rgb.jpg', 'progressive.jpg', 'gray.jpg', 'rgba.png', 'rgb16.png', 'interlaced.png', 'palette.png', 'image.gif', 'image.webp']) {
      const bytes = await Bun.file(fixtures[name]!).bytes()
      expect(await isCompleteImageFile(fixtures[name]!)).toBe(true)
      for (const cut of [1, 4, 100]) {
        const truncated = path.join(dir, `cut${cut}-${name}`)
        await Bun.write(truncated, bytes.subarray(0, bytes.length - cut))
        expect(await isCompleteImageFile(truncated)).toBe(false)
      }
    }
  })

  test('a JPEG may carry zero padding after its end marker', async () => {
    const padded = path.join(dir, 'padded.jpg')
    await Bun.write(padded, Buffer.concat([await Bun.file(fixtures['rgb.jpg']!).bytes(), Buffer.alloc(8)]))
    expect(await isCompleteImageFile(padded)).toBe(true)
  })

  test('missing and non-image files fail', async () => {
    expect(await isCompleteImageFile(fixtures['notimage.txt']!)).toBe(false)
    expect(await isCompleteImageFile(path.join(dir, 'missing.jpg'))).toBe(false)
  })
})

describe('checkImageBounds', () => {
  test('limits', () => {
    expect(() => checkImageBounds(65535, 1000)).not.toThrow()
    expect(() => checkImageBounds(0, 10)).toThrow('invalid image dimensions 0x10')
    expect(() => checkImageBounds(10, -1)).toThrow('invalid image dimensions')
    expect(() => checkImageBounds(65536, 1)).toThrow('exceed the 65535 pixel per-side limit')
    expect(() => checkImageBounds(20000, 20000)).toThrow('exceeds the 100000000 pixel limit')
  })
})

describe('readJPEGInfo', () => {
  test('reads Adobe CMYK after SOF when there is no JFIF segment', () => {
    const sof = [0xff, 0xc0, 0, 20, 8, 0, 8, 0, 8, 4, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0]
    const adobe = [0xff, 0xee, 0, 14, ...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, 2]
    const info = readJPEGInfo(Buffer.from([0xff, 0xd8, ...sof, ...adobe, 0xff, 0xda, 0, 2]))
    expect(info).toEqual({ components: 4, adobeTransform: 2 })
  })

  test('rejects 12-bit precision like Go', () => {
    expect(() => readJPEGInfo(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 12, 0, 8, 0, 8, 1, 1, 0x11, 0, 0xff, 0xda]))).toThrow('precision')
  })
})

describe('writePDF', () => {
  test('one page per image across every format', async () => {
    const names = ['rgb.jpg', 'progressive.jpg', 'gray.jpg', 'rgba.png', 'rgb16.png', 'interlaced.png', 'palette.png', 'image.gif', 'image.webp']
    const { pages, text } = parsePDF(await buildPDF(names.map((name) => fixtures[name]!)))
    expect(pages).toEqual(names.map(() => [W, H]))
    expect(text.match(/\/Filter \/DCTDecode/g)?.length).toBe(3)
    expect(text).toContain('/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode')
    expect(text).toContain('/ColorSpace [/Indexed /DeviceRGB 3 <ff000000ff000000ffffff00>] /BitsPerComponent 2')
    // Only the RGBA PNG has translucent pixels
    expect(text.match(/\/SMask \d+ 0 R/g)?.length).toBe(1)
  })

  test('caps the longest page side', async () => {
    expect(pdfPageSize(800, 28800)).toEqual({ width: 400, height: maxPDFPageSide })
    expect(pdfPageSize(1200, 1800)).toEqual({ width: 1200, height: 1800 })
    const { pages } = parsePDF(await buildPDF([fixtures['tall.png']!]))
    expect(pages).toEqual([[14.4, 14400]])
  })

  test('rejects oversized headers before decoding', async () => {
    const huge = fixtures['huge.png']!
    await expect(buildPDF([fixtures['rgb.jpg']!, huge])).rejects.toThrow(`reject ${huge}: image dimensions 70000x70000 exceed the 65535 pixel per-side limit`)
    const many = fixtures['manypixels.png']!
    await expect(buildPDF([many])).rejects.toThrow(`reject ${many}: image 20000x20000 exceeds the 100000000 pixel limit`)
    // The pixel data is 16 zero bytes, so a decode would fail with a different error
    const reencode = fixtures['reencode.png']!
    await expect(buildPDF([reencode])).rejects.toThrow(`prepare ${reencode} for pdf: image 7000x7000 is too large to re-encode for pdf (limit 40000000 pixels)`)
  })

  test('names the file it cannot read or decode', async () => {
    const text = fixtures['notimage.txt']!
    await expect(buildPDF([text])).rejects.toThrow(`decode ${text}: image: unknown format`)
    const missing = path.join(dir, 'missing.png')
    await expect(buildPDF([missing])).rejects.toThrow(`read ${missing}:`)
  })

  test.skipIf(!existsSync('/dev/full'))('a failed write rejects the build', async () => {
    // A small PDF never fills the sink's buffer: end() swallows the error and the length check catches it
    await expect(writePDF([fixtures['rgb.jpg']!], '/dev/full', AbortSignal.timeout(10000))).rejects.toThrow(/ENOSPC|reached the disk/)
  })

  test('stops when aborted', async () => {
    const aborted = new AbortController()
    aborted.abort()
    await expect(buildPDF([fixtures['rgb.jpg']!], aborted.signal)).rejects.toThrow('aborted')

    const midway = new AbortController()
    const build = buildPDF(new Array(200).fill(fixtures['image.webp']!), midway.signal)
    setTimeout(() => midway.abort(), 5)
    await expect(build).rejects.toThrow('aborted')
  })
})
