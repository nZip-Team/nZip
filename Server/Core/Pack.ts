import fs from 'fs'
import fsp, { type FileHandle } from 'fs/promises'
import path from 'path'
import type { BunFile } from 'bun'

import Config from '../../Config'

import Log from '../Tools/Log'

import { abortReason, Slots } from './Async'
import { archiveLockHeld, buildArchiveFile, isCreatedTemp, locksDieWithHolder } from './ArchiveLock'
import { writeEPUB } from './EPUB'
import { writePDF } from './PDF'

// Format builds hammer the cache volume, so requests queue instead of piling up
const packSlots = new Slots(navigator.hardwareConcurrency || 1)
// PDF re-encoding has its own queue; zip builds use their own slots.
const pdfSlots = new Slots(Config.concurrentPDFBuilds)

/** Bounds one packFormat request, lock wait included */
export const PACK_FORMAT_TIMEOUT_MS = 30 * 60000
/** Anything younger may belong to a build or download still running, here or on another replica */
const TEMP_FILE_MAX_AGE_MS = 15 * 60000
/** A temp file nobody holds a lock on is a leftover, once this old; younger ones may be a writer that has not taken its lock yet */
const ORPHAN_TEMP_MIN_AGE_MS = 60000
/** Caps what a third-party image host can write to the cache volume */
export const MAX_IMAGE_BYTES = 64 << 20

const EXTRACT_STAGING_PREFIX = '.extract-'

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])

export interface PackConfig {
  hash: string
  images: string[]
  downloadDir: string
  filename: string
}

export function isDownloadImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())
}

/** Names a page after its number, keeping only a known image extension from the URL */
export function pageFileName(page: number, rawURL: string): string {
  let urlPath = rawURL
  try {
    urlPath = new URL(rawURL).pathname
  } catch {
    // Not a URL: use it as a path
  }
  const ext = path.posix.extname(urlPath).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) throw new Error(`page ${page}: unsupported image extension ${JSON.stringify(ext)}`)
  return `${page}${ext}`
}

/** A plain file name inside downloadDir, nothing else */
export function validArchiveFilename(name: string): void {
  if (!name || name === '.' || name === '..' || name !== path.basename(name) || /[/\\]/.test(name)) throw new Error(`invalid filename ${JSON.stringify(name)}`)
}

function stem(name: string): string {
  return name.slice(0, name.length - path.extname(name).length)
}

/** Whole decimal numbers only, like Go's strconv.Atoi */
function parseNumber(text: string): number | null {
  return /^[+-]?\d+$/.test(text) ? Number(text) : null
}

export function compareArchiveImageNames(left: string, right: string): number {
  const leftNumber = parseNumber(stem(left))
  const rightNumber = parseNumber(stem(right))
  if (leftNumber !== null && rightNumber !== null && leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1
  return left < right ? -1 : left > right ? 1 : 0
}

export function archivePathWithExt(src: string, ext: string): string {
  return src.slice(0, src.length - path.extname(src).length) + ext
}

/** CBZ readers sort by name, so page numbers are zero-padded to one width */
export function cbzEntryNamer(filePaths: string[]): (src: string) => string {
  let width = 0
  for (const src of filePaths) {
    const n = parseNumber(stem(path.basename(src)))
    if (n !== null && n >= 0) width = Math.max(width, String(n).length)
  }
  return (src) => {
    const base = path.basename(src)
    const n = parseNumber(stem(base))
    if (width === 0 || n === null || n < 0) return base
    return String(n).padStart(width, '0') + path.extname(base)
  }
}

function nonEmptyFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).size > 0
  } catch {
    return false
  }
}

/** The page files to pack, and the 1-based pages left out */
export function collectExistingImageFiles(config: PackConfig): { filePaths: string[]; skipped: number[] } {
  if (config.images.length === 0) return { filePaths: collectExistingImageFilesFromDisk(config.downloadDir, config.hash), skipped: [] }

  const filePaths: string[] = []
  const skipped: number[] = []
  for (const [i, url] of config.images.entries()) {
    let name: string
    try {
      name = pageFileName(i + 1, url)
    } catch (error) {
      Log.warn(`Pack archives: skipping page ${i + 1} for ${config.hash}: ${error instanceof Error ? error.message : error}`)
      skipped.push(i + 1)
      continue
    }
    const filePath = path.join(config.downloadDir, name)
    if (nonEmptyFile(filePath)) {
      filePaths.push(filePath)
    } else {
      Log.warn(`Pack archives: skipping missing/empty file ${name} for ${config.hash}`)
      skipped.push(i + 1)
    }
  }
  if (filePaths.length === 0) throw new Error(`no files to pack for ${config.hash}`)
  return { filePaths, skipped }
}

function collectExistingImageFilesFromDisk(downloadDir: string, hash: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(downloadDir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`read download directory for ${hash}: ${error instanceof Error ? error.message : error}`)
  }

  const filePaths: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory() || !isDownloadImageFile(entry.name)) continue
    const filePath = path.join(downloadDir, entry.name)
    if (nonEmptyFile(filePath)) filePaths.push(filePath)
    else Log.warn(`Pack archives: skipping missing/empty file ${entry.name} for ${hash}`)
  }
  filePaths.sort((a, b) => compareArchiveImageNames(path.basename(a), path.basename(b)))
  if (filePaths.length === 0) throw new Error(`no files to pack for ${hash}`)
  return filePaths
}

/** Bun.Archive writes a new file in about half the time it takes to overwrite one, so the reserved temp file goes first */
async function releaseTemp(out: FileHandle, outPath: string): Promise<void> {
  await out.close()
  await fsp.rm(outPath)
}

async function packZipLike(filePaths: string[], outputPath: string, slots: Slots | null, signal: AbortSignal, entryName: (src: string) => string = (src) => path.basename(src)): Promise<void> {
  await buildArchiveFile(outputPath, slots, signal, async (out, outPath) => {
    await releaseTemp(out, outPath)
    // Insertion order is archive order: names carry an extension, so none sorts ahead as an integer key
    const files: Record<string, BunFile> = {}
    for (const src of filePaths) files[entryName(src)] = Bun.file(src)
    if (signal.aborted) throw abortReason(signal)
    await Bun.Archive.write(outPath, files, { format: 'zip', compress: 'store' })
  })
}

/** Creates the fast-path download archive; returns the pages it had to leave out */
export async function packArchives(config: PackConfig, signal: AbortSignal): Promise<number[]> {
  const { filePaths, skipped } = collectExistingImageFiles(config)
  const zipPath = path.join(config.downloadDir, config.filename)
  try {
    await packZipLike(filePaths, zipPath, null, signal)
  } catch (error) {
    throw new Error(`pack zip: ${error instanceof Error ? error.message : error}`)
  }
  Log.info(`Pack archives: created ${path.basename(zipPath)}`)
  return skipped
}

export async function packArchiveFormat(config: PackConfig, format: string, signal: AbortSignal): Promise<void> {
  const { filePaths } = collectExistingImageFiles(config)
  const basePath = path.join(config.downloadDir, config.filename)
  switch (format) {
    case 'zip':
      return packZipLike(filePaths, archivePathWithExt(basePath, '.zip'), packSlots, signal)
    case 'cbz':
      return packZipLike(filePaths, archivePathWithExt(basePath, '.cbz'), packSlots, signal, cbzEntryNamer(filePaths))
    case 'pdf':
      return buildArchiveFile(archivePathWithExt(basePath, '.pdf'), pdfSlots, signal, async (out, outPath) => {
        await releaseTemp(out, outPath)
        await writePDF(filePaths, outPath, signal)
      })
    case 'epub': {
      const title = stem(path.basename(config.filename))
      return buildArchiveFile(archivePathWithExt(basePath, '.epub'), packSlots, signal, async (out, outPath) => {
        await releaseTemp(out, outPath)
        await writeEPUB(filePaths, outPath, title, config.hash, signal)
      })
    }
    default:
      throw new Error(`unsupported archive format: ${format}`)
  }
}

interface ZipEntry {
  name: string
  /** Uncompressed size; Bun refuses an entry that inflates past it */
  size: number
}

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CENTRAL_SIGNATURE = 0x02014b50
const utf8 = new TextDecoder('utf-8', { fatal: true })

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Names and sizes from a zip's central directory; Bun.Archive's files() inflates every entry into memory to report them */
async function readZipEntries(archivePath: string): Promise<ZipEntry[]> {
  const file = Bun.file(archivePath)
  const size = file.size
  const tailStart = Math.max(0, size - (0xffff + 22))
  const tail = await file.slice(tailStart, size).bytes()
  const tailView = viewOf(tail)

  let eocd = tail.length - 22
  while (eocd >= 0 && tailView.getUint32(eocd, true) !== EOCD_SIGNATURE) eocd--
  if (eocd < 0) throw new Error('not a zip archive')

  let count = tailView.getUint16(eocd + 10, true)
  let directorySize = tailView.getUint32(eocd + 12, true)
  let directoryOffset = tailView.getUint32(eocd + 16, true)
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = eocd - 20
    if (locator < 0 || tailView.getUint32(locator, true) !== ZIP64_LOCATOR_SIGNATURE) throw new Error('zip64 locator missing')
    const recordOffset = Number(tailView.getBigUint64(locator + 8, true))
    const record = await file.slice(recordOffset, recordOffset + 56).bytes()
    const recordView = viewOf(record)
    if (record.length < 56 || recordView.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) throw new Error('zip64 end of central directory missing')
    count = Number(recordView.getBigUint64(32, true))
    directorySize = Number(recordView.getBigUint64(40, true))
    directoryOffset = Number(recordView.getBigUint64(48, true))
  }
  if (directoryOffset + directorySize > size) throw new Error('central directory out of bounds')

  const directory = await file.slice(directoryOffset, directoryOffset + directorySize).bytes()
  const view = viewOf(directory)
  const entries: ZipEntry[] = []
  let pos = 0
  for (let i = 0; i < count; i++) {
    if (pos + 46 > directory.length || view.getUint32(pos, true) !== CENTRAL_SIGNATURE) throw new Error('corrupt central directory')
    const nameLength = view.getUint16(pos + 28, true)
    const extraLength = view.getUint16(pos + 30, true)
    const commentLength = view.getUint16(pos + 32, true)
    const nameEnd = pos + 46 + nameLength
    const extraEnd = nameEnd + extraLength
    if (extraEnd + commentLength > directory.length) throw new Error('corrupt central directory')

    let entrySize = view.getUint32(pos + 24, true)
    if (entrySize === 0xffffffff) {
      // The zip64 extra field holds the real size, first of its fields
      for (let extra = nameEnd; extra + 4 <= extraEnd;) {
        const id = view.getUint16(extra, true)
        const length = view.getUint16(extra + 2, true)
        if (id === 0x0001 && length >= 8 && extra + 12 <= extraEnd) {
          entrySize = Number(view.getBigUint64(extra + 4, true))
          break
        }
        extra += 4 + length
      }
    }

    let name: string | null = null
    try {
      name = utf8.decode(directory.subarray(pos + 46, nameEnd))
    } catch {
      // Not UTF-8: Bun names it in CP437, which no page name needs
    }
    if (name !== null) entries.push({ name, size: entrySize })
    pos = extraEnd + commentLength
  }
  return entries
}

/** A glob that matches only this exact name */
function literalGlob(name: string): string {
  return name.replace(/[[\]{}()*?!\\]/g, (char) => `\\${char}`)
}

/** The stored zip's top-level images, and the names among them that are not in dir yet */
async function archiveImages(archivePath: string, dir: string): Promise<{ images: ZipEntry[]; wanted: string[] }> {
  let entries: ZipEntry[]
  try {
    entries = await readZipEntries(archivePath)
  } catch (error) {
    throw new Error(`open archive: ${error instanceof Error ? error.message : error}`)
  }

  // Top-level images only; the sizes come from the central directory, so a bomb is refused before anything is inflated
  const images = entries.filter(({ name }) => name === path.basename(name) && !/[/\\]/.test(name) && isDownloadImageFile(name))
  for (const { name, size } of images) {
    if (size > MAX_IMAGE_BYTES) throw new Error(`extract ${name}: entry is ${size} bytes, over the ${MAX_IMAGE_BYTES} byte limit`)
  }
  const wanted = [...new Set(images.map(({ name }) => name))].filter((name) => !nonEmptyFile(path.join(dir, name)))
  return { images, wanted }
}

/** Whether every page of the stored zip is already in dir */
export async function archiveImagesPresent(archivePath: string, dir: string): Promise<boolean> {
  const { images, wanted } = await archiveImages(archivePath, dir)
  return images.length > 0 && wanted.length === 0
}

/** Unpacks a stored zip's images, so other formats can be packed from it */
export async function extractArchiveImages(archivePath: string, dir: string): Promise<void> {
  const { images, wanted } = await archiveImages(archivePath, dir)

  if (wanted.length > 0) {
    // Pages appear whole: extracted next to them, then renamed in
    const staging = await fsp.mkdtemp(path.join(dir, EXTRACT_STAGING_PREFIX))
    try {
      await new Bun.Archive(Bun.file(archivePath)).extract(staging, { glob: wanted.map(literalGlob), mtime: false })
      for (const name of wanted) {
        const dest = path.join(dir, name)
        if (nonEmptyFile(dest)) continue
        await fsp.chmod(path.join(staging, name), 0o644)
        await fsp.rename(path.join(staging, name), dest)
      }
    } catch (error) {
      throw new Error(`extract archive: ${error instanceof Error ? error.message : error}`)
    } finally {
      await fsp.rm(staging, { recursive: true, force: true })
    }
  }

  if (images.length === 0) throw new Error(`no images in ${path.basename(archivePath)}`)
  Log.info(`Extract archive: ${images.length} image(s) from ${path.basename(archivePath)}`)
}

/** Removes leftover temporary pack files, keeping the downloaded images and finished archives */
export function cleanTempFiles(downloadDir: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(downloadDir, { withFileTypes: true })
  } catch {
    return
  }
  if (entries.some((entry) => entry.name.endsWith('.lock') && archiveLockHeld(path.join(downloadDir, entry.name)))) return

  for (const entry of entries) {
    // Extract staging directories outlive only a crash
    const staging = entry.isDirectory() && entry.name.startsWith(EXTRACT_STAGING_PREFIX)
    if (!staging && !entry.name.endsWith('.tmp')) continue
    const filePath = path.join(downloadDir, entry.name)
    try {
      const age = Date.now() - fs.statSync(filePath).mtimeMs
      // A streamed zip holds a lock while its writer lives; with no holder it is a leftover of a killed process.
      // Restores and page downloads hold none, so they keep the full age
      if (!staging && locksDieWithHolder() && isCreatedTemp(entry.name)) {
        if (age < ORPHAN_TEMP_MIN_AGE_MS || archiveLockHeld(filePath)) continue
      } else if (age < TEMP_FILE_MAX_AGE_MS) continue
      fs.rmSync(filePath, { recursive: staging, force: true })
    } catch {
      // Gone meanwhile
    }
  }
}
