// Benchmarks the format builds on generated galleries: wall time, CPU time and peak RSS per build, each in its own process.
// bun Scripts/bench-pdf.ts [--pages 24] [--formats pdf,epub,zip] [--galleries mixed,webp] [--keep DIR] [--cpu-prof DIR]
import { $ } from 'bun'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { parseArgs } from 'util'
import zlib from 'zlib'

import { writeEPUB } from '../Server/Core/EPUB'
import { writePDF } from '../Server/Core/PDF'

const WIDTH = 1280
const HEIGHT = 1800
// Scan noise amplitude; it sets how well pages compress
const NOISE = 6

type PageKind = 'jpeg' | 'png-rgb' | 'png-gray' | 'png-alpha' | 'png-opaque-alpha' | 'webp-gray' | 'webp-color' | 'webp-alpha' | 'gif'
const PAGE_KINDS: PageKind[] = ['jpeg', 'png-rgb', 'png-gray', 'png-alpha', 'png-opaque-alpha', 'webp-gray', 'webp-color', 'webp-alpha', 'gif']
const EXTENSIONS: Record<PageKind, string> = { jpeg: '.jpg', 'png-rgb': '.png', 'png-gray': '.png', 'png-alpha': '.png', 'png-opaque-alpha': '.png', 'webp-gray': '.webp', 'webp-color': '.webp', 'webp-alpha': '.webp', gif: '.gif' }
// Mostly WebP and JPEG, like the page sources in prod
const MIXED: [PageKind, number][] = [
  ['webp-gray', 10],
  ['webp-color', 3],
  ['jpeg', 6],
  ['png-rgb', 1],
  ['png-gray', 1],
  ['png-opaque-alpha', 1],
  ['png-alpha', 1],
  ['gif', 1]
]

interface Result {
  wallMs: number
  cpuMs: number
  baseRSS: number
  peakRSS: number
  bytes: number
}

/** xorshift32, so every run draws the same pages */
function random(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

/** A manga-like page: panel borders, screentone, gradients, line art and scan noise, in gray or tinted colour */
function drawPage(seed: number, channels: 1 | 3 | 4, translucent: boolean): Uint8Array {
  const rand = random(seed)
  const px = new Uint8Array(WIDTH * HEIGHT * channels)
  const split = 500 + Math.floor(rand() * 800)
  const tone = 4 + Math.floor(rand() * 4)
  const slope = 3 + Math.floor(rand() * 9)
  const tint = [rand() * 0.6 + 0.4, rand() * 0.6 + 0.4, rand() * 0.6 + 0.4]
  let i = 0
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      let v: number
      const border = x < 40 || x >= WIDTH - 40 || y < 40 || y >= HEIGHT - 40 || Math.abs(y - split) < 12
      if (border) v = 250
      else if (Math.abs(y - split) < 16 || x < 44 || x >= WIDTH - 44) v = 15
      else if (y < split && x > WIDTH / 2) {
        const dx = (x % tone) - tone / 2
        const dy = (y % tone) - tone / 2
        v = dx * dx + dy * dy < tone * 0.9 ? 45 : 238
      } else if (y > split && x < WIDTH / 2) v = 60 + (((x + y * 2) >> 4) % 160)
      else v = 242
      if ((x * slope + y * 7) % 211 < 3 || ((x - 600) * (x - 600) + (y - split) * (y - split)) % 9001 < 60) v = 20
      v += (rand() - 0.5) * NOISE
      v = v < 0 ? 0 : v > 255 ? 255 : v
      if (channels === 1) {
        px[i++] = v
        continue
      }
      px[i++] = v * tint[0]! + (255 - 255 * tint[0]!) * (v / 255)
      px[i++] = v * tint[1]! + (255 - 255 * tint[1]!) * (v / 255)
      px[i++] = v * tint[2]! + (255 - 255 * tint[2]!) * (v / 255)
      if (channels === 4) px[i++] = translucent && y > split ? 96 + ((x >> 3) % 160) : 255
    }
  }
  return px
}

function u32(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(value >>> 0)
  return b
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  return Buffer.concat([u32(data.length), body, u32(zlib.crc32(body))])
}

/** An 8-bit PNG of the pixels, Gray, RGB or RGBA as given; Bun.Image writes RGBA only, so the PNG pages come from here */
function encodePNG(px: Uint8Array, channels: 1 | 3 | 4, filtered: boolean): Buffer {
  const colorType = { 1: 0, 3: 2, 4: 6 }[channels]
  const stride = WIDTH * channels
  const rows = Buffer.alloc((stride + 1) * HEIGHT)
  for (let y = 0; y < HEIGHT; y++) {
    const o = y * (stride + 1)
    const cur = y * stride
    if (!filtered) {
      rows.set(px.subarray(cur, cur + stride), o + 1)
      continue
    }
    // Paeth on every row, as most encoders pick for photos and screentone
    rows[o] = 4
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? px[cur + i - channels]! : 0
      const b = y > 0 ? px[cur - stride + i]! : 0
      const c = i >= channels && y > 0 ? px[cur - stride + i - channels]! : 0
      const pa = Math.abs(b - c)
      const pb = Math.abs(a - c)
      const pc = Math.abs(a + b - c - c)
      rows[o + 1 + i] = px[cur + i]! - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
    }
  }
  const ihdr = Buffer.concat([u32(WIDTH), u32(HEIGHT), Buffer.from([8, colorType, 0, 0, 0])])
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows, { level: filtered ? 6 : 1 })), chunk('IEND', new Uint8Array())])
}

/** A quick unfiltered PNG for Bun.Image to encode from */
function rawPNG(px: Uint8Array, channels: 1 | 3 | 4): Buffer {
  return encodePNG(px, channels, false)
}

/** GIF with a 128-level gray palette and 7-bit LZW codes written as bytes, a clear code every 126 literals */
function encodeGIF(gray: Uint8Array): Buffer {
  const palette = Buffer.alloc(128 * 3)
  for (let i = 0; i < 128; i++) palette.fill(i * 2, i * 3, i * 3 + 3)
  const codes = Buffer.alloc(gray.length + Math.ceil(gray.length / 126) + 1)
  let n = 0
  for (let i = 0; i < gray.length; i++) {
    if (i % 126 === 0) codes[n++] = 128
    codes[n++] = gray[i]! >> 1
  }
  codes[n++] = 129
  const blocks: Buffer[] = []
  for (let i = 0; i < n; i += 255) {
    const block = codes.subarray(i, Math.min(n, i + 255))
    blocks.push(Buffer.from([block.length]), block)
  }
  const screen = Buffer.alloc(7)
  screen.writeUInt16LE(WIDTH, 0)
  screen.writeUInt16LE(HEIGHT, 2)
  screen[4] = 0xf6
  const descriptor = Buffer.alloc(10)
  descriptor[0] = 0x2c
  descriptor.writeUInt16LE(WIDTH, 5)
  descriptor.writeUInt16LE(HEIGHT, 7)
  return Buffer.concat([Buffer.from('GIF89a', 'latin1'), screen, palette, descriptor, Buffer.from([7]), ...blocks, Buffer.from([0, 0x3b])])
}

async function encodePage(kind: PageKind, seed: number): Promise<Uint8Array> {
  switch (kind) {
    case 'jpeg':
      return new Bun.Image(rawPNG(drawPage(seed, 3, false), 3)).jpeg({ quality: 85 }).bytes()
    case 'png-rgb':
      return encodePNG(drawPage(seed, 3, false), 3, true)
    case 'png-gray':
      return encodePNG(drawPage(seed, 1, false), 1, true)
    case 'png-alpha':
      return encodePNG(drawPage(seed, 4, true), 4, true)
    case 'png-opaque-alpha':
      return encodePNG(drawPage(seed, 4, false), 4, true)
    case 'webp-gray':
      return new Bun.Image(rawPNG(drawPage(seed, 1, false), 1)).webp({ quality: 80 }).bytes()
    case 'webp-color':
      return new Bun.Image(rawPNG(drawPage(seed, 3, false), 3)).webp({ quality: 80 }).bytes()
    case 'webp-alpha':
      return new Bun.Image(rawPNG(drawPage(seed, 4, true), 4)).webp({ quality: 80 }).bytes()
    case 'gif':
      return encodeGIF(drawPage(seed, 1, false))
  }
}

/** Writes each page kind once per page slot and returns the galleries as file lists */
async function generate(dir: string, pages: number, galleries: string[]): Promise<Record<string, string[]>> {
  const needed = new Set<PageKind>()
  for (const name of galleries) {
    if (name === 'mixed') MIXED.forEach(([kind]) => needed.add(kind))
    else needed.add(name as PageKind)
  }
  const files: Partial<Record<PageKind, string[]>> = {}
  for (const kind of needed) {
    files[kind] = []
    for (let page = 0; page < pages; page++) {
      const file = path.join(dir, `${kind}-${page}${EXTENSIONS[kind]}`)
      if (!(await Bun.file(file).exists())) await Bun.write(file, await encodePage(kind, PAGE_KINDS.indexOf(kind) * 1000 + page + 1))
      files[kind]!.push(file)
    }
  }
  const out: Record<string, string[]> = {}
  for (const name of galleries) {
    if (name !== 'mixed') {
      out[name] = files[name as PageKind]!
      continue
    }
    // Spread the mix across the page slots in proportion
    const total = MIXED.reduce((sum, [, weight]) => sum + weight, 0)
    const slots = MIXED.flatMap(([kind, weight]) => new Array<PageKind>(weight).fill(kind))
    out[name] = Array.from({ length: pages }, (_, page) => files[slots[Math.floor((page * total) / pages) % total]!]![page]!)
  }
  return out
}

function statusKB(field: string, status: string): number {
  return Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0)
}

/** Runs one build in this process and prints its Result as JSON */
async function child(format: string, listFile: string, outPath: string): Promise<void> {
  const files = (await Bun.file(listFile).text()).split('\n').filter(Boolean)
  const signal = new AbortController().signal
  const baseRSS = statusKB('VmRSS', await Bun.file('/proc/self/status').text())
  const cpu = process.cpuUsage()
  const start = performance.now()
  if (format === 'pdf') await writePDF(files, outPath, signal)
  else if (format === 'epub') await writeEPUB(files, outPath, 'bench', 'bench', signal)
  else await Bun.Archive.write(outPath, Object.fromEntries(files.map((file) => [path.basename(file), Bun.file(file)])), { format: 'zip', compress: 'store' })
  const wallMs = performance.now() - start
  const used = process.cpuUsage(cpu)
  const peakRSS = statusKB('VmHWM', await Bun.file('/proc/self/status').text())
  const result: Result = { wallMs, cpuMs: (used.user + used.system) / 1000, baseRSS, peakRSS, bytes: Bun.file(outPath).size }
  console.log(JSON.stringify(result))
}

async function run(format: string, files: string[], dir: string, label: string, cpuProf?: string): Promise<Result> {
  const listFile = path.join(dir, `${label}.list`)
  await Bun.write(listFile, files.join('\n'))
  const outPath = path.join(dir, `${label}.${format}`)
  const profile = cpuProf ? ['--cpu-prof', `--cpu-prof-dir=${cpuProf}`, `--cpu-prof-name=${label}.cpuprofile`] : []
  const proc = Bun.spawn([process.execPath, ...profile, import.meta.path, '--child', format, listFile, outPath], { stdout: 'pipe', stderr: 'inherit' })
  const text = await new Response(proc.stdout).text()
  if ((await proc.exited) !== 0) throw new Error(`${label} failed`)
  return JSON.parse(text.trim().split('\n').at(-1)!) as Result
}

/** qpdf --check and the page count from pdfinfo, when those tools are on PATH */
async function validate(pdf: string, pages: number): Promise<string> {
  const notes: string[] = []
  if (Bun.which('qpdf')) {
    const check = await $`qpdf --check ${pdf}`.nothrow().quiet()
    notes.push(check.exitCode === 0 ? 'qpdf ok' : `qpdf exit ${check.exitCode}`)
  }
  if (Bun.which('pdfinfo')) {
    const info = (await $`pdfinfo ${pdf}`.nothrow().quiet()).stdout.toString()
    const count = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1])
    const size = /^Page size:\s+(\S+) x (\S+)/m.exec(info)
    notes.push(count === pages ? `${count} pages` : `PAGES ${count} != ${pages}`)
    if (size) notes.push(`${size[1]}x${size[2]}`)
  }
  return notes.join(', ')
}

const mb = (kb: number) => (kb / 1024).toFixed(0)

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      pages: { type: 'string', default: '24' },
      formats: { type: 'string', default: 'pdf' },
      galleries: { type: 'string', default: ['mixed', ...PAGE_KINDS].join(',') },
      keep: { type: 'string' },
      'cpu-prof': { type: 'string' }
    }
  })
  const pages = Number(values.pages)
  const galleries = values.galleries.split(',')
  const dir = values.keep ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'nzip-bench-')))
  await fs.mkdir(dir, { recursive: true })
  try {
    const sets = await generate(dir, pages, galleries)
    console.log(`${pages} pages of ${WIDTH}x${HEIGHT} in ${dir}`)
    console.log('gallery            format   avg page KB   wall s   ms/page   cpu s   peak RSS MB (base)   out MB   check')
    for (const name of galleries) {
      const files = sets[name]!
      const avg = files.reduce((sum, file) => sum + Bun.file(file).size, 0) / files.length / 1024
      for (const format of values.formats.split(',')) {
        const label = `${name}-${format}`
        const r = await run(format, files, dir, label, values['cpu-prof'])
        const check = format === 'pdf' ? await validate(path.join(dir, `${label}.pdf`), files.length) : ''
        console.log(`${name.padEnd(18)} ${format.padEnd(8)} ${avg.toFixed(0).padStart(11)} ${(r.wallMs / 1000).toFixed(2).padStart(8)} ${(r.wallMs / files.length).toFixed(0).padStart(9)} ${(r.cpuMs / 1000).toFixed(2).padStart(7)} ${`${mb(r.peakRSS)} (${mb(r.baseRSS)})`.padStart(20)} ${(r.bytes / 1048576).toFixed(1).padStart(8)}   ${check}`)
      }
    }
  } finally {
    if (!values.keep) await fs.rm(dir, { recursive: true, force: true })
  }
}

if (Bun.argv[2] === '--child') await child(Bun.argv[3]!, Bun.argv[4]!, Bun.argv[5]!)
else await main()
