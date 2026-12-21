import type { FileHandle } from 'fs/promises'
import path from 'path'

const LOCAL_HEADER_SIZE = 30
const CENTRAL_HEADER_SIZE = 46
const END_RECORD_SIZE = 22
/** Zip64 starts here; a bigger archive is left to the regular packer */
const MAX_ENTRIES = 0xfffe
const MAX_OFFSET = 0xffff0000
/** Bytes held for pages that wait for the ones before them; the rest are read back from disk when their turn comes */
const MAX_HELD_BYTES = 4 << 20

interface Page {
  number: number
  file: string
  bytes?: Uint8Array
}

interface Entry {
  name: Buffer
  crc: number
  size: number
  offset: number
}

/** DOS date and time of a moment, the zip format's timestamp */
function dosTime(date: Date): { time: number; date: number } {
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    date: ((Math.max(date.getUTCFullYear(), 1980) - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  }
}

/**
 * Writes a store-only zip while its pages arrive. Pages are added in any order and go into the
 * file in page order, each as soon as every page before it is in.
 */
export default class StreamZip {
  private pages = new Map<number, Page | null>()
  private entries: Entry[] = []
  private empty: number[] = []
  private next = 1
  private offset = 0
  private held = 0
  private tail: Promise<void> = Promise.resolve()
  private failure: Error | undefined
  private stamp = dosTime(new Date())

  /** @param out Opened for writing at its start; the caller closes it */
  constructor(private out: FileHandle) {}

  /** Adds page `number` (from 1), stored under the file's name. `bytes` saves reading the file back. */
  add(number: number, file: string, bytes?: Uint8Array): void {
    if (this.failure) return
    if (bytes) {
      if (this.held + bytes.length > MAX_HELD_BYTES) bytes = undefined
      else this.held += bytes.length
    }
    this.pages.set(number, { number, file, bytes })
    this.drain()
  }

  /** Leaves page `number` out of the archive */
  skip(number: number): void {
    this.pages.set(number, null)
    this.drain()
  }

  private drain(): void {
    this.tail = this.tail.then(() => this.write()).catch((error) => void (this.failure ??= error instanceof Error ? error : new Error(String(error))))
  }

  private async write(): Promise<void> {
    for (let page = this.pages.get(this.next); page !== undefined && !this.failure; page = this.pages.get(this.next)) {
      this.pages.delete(this.next++)
      if (page) await this.append(page)
    }
  }

  private async append(page: Page): Promise<void> {
    if (page.bytes) this.held -= page.bytes.length
    const data = page.bytes ?? (await Bun.file(page.file).bytes())
    if (data.length === 0) return void this.empty.push(page.number)
    if (this.entries.length >= MAX_ENTRIES) throw new Error('too many pages for a plain zip')

    const name = Buffer.from(path.basename(page.file))
    const header = Buffer.alloc(LOCAL_HEADER_SIZE + name.length)
    const crc = Bun.hash.crc32(data) >>> 0
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(10, 4)
    // UTF-8 names
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(this.stamp.time, 10)
    header.writeUInt16LE(this.stamp.date, 12)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    name.copy(header, LOCAL_HEADER_SIZE)

    const length = header.length + data.length
    if (this.offset + length > MAX_OFFSET) throw new Error('archive too big for a plain zip')
    const { bytesWritten } = await this.out.writev([header, data])
    if (bytesWritten !== length) throw new Error(`short write: ${bytesWritten} of ${length} bytes`)
    this.entries.push({ name, crc, size: data.length, offset: this.offset })
    this.offset += length
  }

  /**
   * Writes the pages still waiting and the directory. Returns the pages left out for being empty;
   * throws when a write failed or the zip outgrew the plain format.
   * @param total The number of pages, each added or skipped
   */
  async finish(total: number): Promise<number[]> {
    await this.tail
    if (this.failure) throw this.failure
    if (this.next <= total) throw new Error(`page ${this.next} was never added`)

    const directorySize = this.entries.reduce((sum, entry) => sum + CENTRAL_HEADER_SIZE + entry.name.length, 0)
    const directory = Buffer.alloc(directorySize + END_RECORD_SIZE)
    let at = 0
    for (const entry of this.entries) {
      directory.writeUInt32LE(0x02014b50, at)
      // Made on Unix by 2.0, needs 1.0
      directory.writeUInt16LE((3 << 8) | 20, at + 4)
      directory.writeUInt16LE(10, at + 6)
      directory.writeUInt16LE(0x0800, at + 8)
      directory.writeUInt16LE(this.stamp.time, at + 12)
      directory.writeUInt16LE(this.stamp.date, at + 14)
      directory.writeUInt32LE(entry.crc, at + 16)
      directory.writeUInt32LE(entry.size, at + 20)
      directory.writeUInt32LE(entry.size, at + 24)
      directory.writeUInt16LE(entry.name.length, at + 28)
      // Regular file, rw-r--r--
      directory.writeUInt32LE((0o100644 << 16) >>> 0, at + 38)
      directory.writeUInt32LE(entry.offset, at + 42)
      entry.name.copy(directory, at + CENTRAL_HEADER_SIZE)
      at += CENTRAL_HEADER_SIZE + entry.name.length
    }
    directory.writeUInt32LE(0x06054b50, at)
    directory.writeUInt16LE(this.entries.length, at + 8)
    directory.writeUInt16LE(this.entries.length, at + 10)
    directory.writeUInt32LE(directorySize, at + 12)
    directory.writeUInt32LE(this.offset, at + 16)
    await this.out.write(directory)
    return this.empty
  }
}
