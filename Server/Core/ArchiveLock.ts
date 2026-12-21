import fs from 'fs'
import fsp, { type FileHandle } from 'fs/promises'
import path from 'path'
import { threadId } from 'worker_threads'
import { dlopen, FFIType, read } from 'bun:ffi'

import { setTimeout as sleep } from 'timers/promises'

import Config from '../../Config'

import type { Slots } from './Async'

const LOCK_POLL_INTERVAL_MS = 200
/** Extractions take milliseconds, so the builds queued behind one poll fast */
const FILE_LOCK_POLL_INTERVAL_MS = 20
const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8
const EWOULDBLOCK = process.platform === 'darwin' ? 35 : 11

// Without flock the lock is an exclusive-create file whose mtime the holder keeps fresh
const FILE_LOCK_STALE_AFTER_MS = 15 * 60000
const FILE_LOCK_REFRESH_MS = 60000

type Release = () => void

interface LibC {
  flock(fd: number, operation: number): number
  errno(): number
}

/** flock(2) from the C library, or null where there is none (Windows) */
function loadLibC(): LibC | null {
  if (process.platform === 'win32') return null
  const errnoSymbol = process.platform === 'darwin' ? '__error' : '__errno_location'
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const names = process.platform === 'darwin' ? ['libSystem.B.dylib'] : ['libc.so.6', `libc.musl-${arch}.so.1`, `/lib/ld-musl-${arch}.so.1`, 'libc.so']
  for (const name of names) {
    try {
      const lib = dlopen(name, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        [errnoSymbol]: { args: [], returns: FFIType.ptr }
      })
      const errnoLocation = lib.symbols[errnoSymbol] as () => number
      return {
        flock: (fd, operation) => lib.symbols.flock(fd, operation) as number,
        errno: () => read.i32(errnoLocation() as never)
      }
    } catch {
      // Next candidate
    }
  }
  return null
}

const libc = loadLibC()

/** Whether fd is still the file at lockPath */
function isLockFile(lockPath: string, fd: number): boolean {
  try {
    const current = fs.statSync(lockPath)
    const held = fs.fstatSync(fd)
    return current.ino === held.ino && current.dev === held.dev
  } catch {
    return false
  }
}

/** Unlinks the lock file, then unlocks and closes the descriptor that held it */
function dropFlock(lockPath: string, fd: number, unlink = true): void {
  if (unlink) {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // Already gone
    }
  }
  libc!.flock(fd, LOCK_UN)
  fs.closeSync(fd)
}

/** Takes an flock without blocking; null means another holder has it. The kernel drops it when the holder dies, across containers sharing a local volume. */
function tryFlock(lockPath: string): Release | null {
  for (let attempt = 0; attempt < 8; attempt++) {
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o644)
    if (libc!.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      const errno = libc!.errno()
      fs.closeSync(fd)
      if (errno === EWOULDBLOCK) return null
      throw new Error(`flock ${lockPath}: errno ${errno}`)
    }

    // The previous holder unlinks the file on release; a lock on that orphaned inode guards nothing
    if (!isLockFile(lockPath, fd)) {
      fs.closeSync(fd)
      continue
    }

    // Holder process and thread: for people, and for releaseThreadLocks. On a full disk the lock is held without it, and release() still closes the descriptor
    try {
      fs.ftruncateSync(fd, 0)
      fs.writeSync(fd, `${process.pid} ${threadId}\n`)
    } catch {
      // Held without the hint
    }
    return () => dropFlock(lockPath, fd)
  }
  return null
}

/**
 * Releases the locks a terminated worker thread left held. Descriptors belong to the process, so the
 * kernel keeps such a lock until the process exits and every later build of that archive waits on it.
 * Finds the descriptors through /proc, so it does nothing off Linux.
 */
export function releaseThreadLocks(deadThreadId: number): void {
  if (!libc) return
  let names: string[]
  try {
    names = fs.readdirSync('/proc/self/fd')
  } catch {
    return
  }
  for (const name of names) {
    const fd = Number(name)
    try {
      const lockPath = fs.readlinkSync(`/proc/self/fd/${name}`).replace(/ \(deleted\)$/, '')
      if (!lockPath.endsWith('.lock')) continue
      const hint = Buffer.alloc(64)
      const [pid, owner] = hint
        .toString('utf8', 0, fs.readSync(fd, hint, 0, hint.length, 0))
        .trim()
        .split(' ')
        .map(Number)
      if (pid !== process.pid || owner !== deadThreadId) continue
      // A newer file under the same name is someone else's
      dropFlock(lockPath, fd, isLockFile(lockPath, fd))
    } catch {
      // Not a lock descriptor, or closed meanwhile
    }
  }
}

function isStaleFileLock(lockPath: string): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > FILE_LOCK_STALE_AFTER_MS
  } catch {
    return false
  }
}

function tryFileLock(lockPath: string): Release | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n${Math.floor(Date.now() / 1000)}\n`, { flag: 'wx', mode: 0o644 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!isStaleFileLock(lockPath)) return null
      fs.rmSync(lockPath, { force: true })
      continue
    }
    const refresh = setInterval(() => {
      const now = new Date()
      fs.utimes(lockPath, now, now, () => {})
    }, FILE_LOCK_REFRESH_MS)
    return () => {
      clearInterval(refresh)
      fs.rmSync(lockPath, { force: true })
    }
  }
  return null
}

function tryArchiveLock(lockPath: string): Release | null {
  return libc ? tryFlock(lockPath) : tryFileLock(lockPath)
}

/** Whether a live process holds the lock at lockPath */
export function archiveLockHeld(lockPath: string): boolean {
  if (!libc) return fs.existsSync(lockPath) && !isStaleFileLock(lockPath)

  let fd: number
  try {
    fd = fs.openSync(lockPath, 'r')
  } catch {
    return false
  }
  try {
    if (libc.flock(fd, LOCK_EX | LOCK_NB) !== 0) return libc.errno() === EWOULDBLOCK
    libc.flock(fd, LOCK_UN)
    return false
  } finally {
    fs.closeSync(fd)
  }
}

/** Whether locks are kernel locks that die with their holder, so a free lock means no live owner */
export function locksDieWithHolder(): boolean {
  return libc !== null
}

export function archiveExists(outputPath: string): boolean {
  try {
    return fs.statSync(outputPath).size > 0
  } catch {
    return false
  }
}

/**
 * Names the lock and temp files next to an archive after its format (".zip", ".epub", ...).
 * The archive's name carries the gallery title and can sit right at the 255-byte filename limit,
 * so anything appended to it fails with "file name too long". Every gallery packs into its own
 * directory, so the format keeps these apart; two builds of one format there only share a lock.
 */
export function archiveSiblingName(outputPath: string): string {
  return `.${path.extname(outputPath).toLowerCase().replace(/^\./, '')}`
}

function archiveLockPath(outputPath: string): string {
  return path.join(path.dirname(outputPath), `${archiveSiblingName(outputPath)}.lock`)
}

/** Waits for the build lock of outputPath; null when another holder finished the archive meanwhile */
async function acquireArchiveBuildLock(outputPath: string, signal: AbortSignal): Promise<Release | null> {
  const lockPath = archiveLockPath(outputPath)
  for (;;) {
    let release: Release | null
    try {
      release = tryArchiveLock(lockPath)
    } catch (error) {
      throw new Error(`acquire archive lock: ${error instanceof Error ? error.message : error}`)
    }
    if (release) return release
    if (archiveExists(outputPath)) return null
    await sleep(LOCK_POLL_INTERVAL_MS, undefined, { signal })
  }
}

/**
 * Runs work while holding the lock file at lockPath, across processes and replicas sharing the volume; waits for the current holder first.
 * Behind a holder, `unneeded` says whether the work got done meanwhile; then it is skipped and the result is undefined.
 */
export async function withFileLock<T>(lockPath: string, signal: AbortSignal, work: () => Promise<T>, unneeded?: () => Promise<boolean>): Promise<T | undefined> {
  for (;;) {
    let release: Release | null
    try {
      release = tryArchiveLock(lockPath)
    } catch (error) {
      throw new Error(`acquire lock ${path.basename(lockPath)}: ${error instanceof Error ? error.message : error}`)
    }
    if (release) {
      try {
        return await work()
      } finally {
        release()
      }
    }
    if (unneeded && (await unneeded())) return undefined
    await sleep(FILE_LOCK_POLL_INTERVAL_MS, undefined, { signal })
  }
}

/** Held while a download directory gets its pages back from a stored archive, so nothing packs the half that has arrived */
function extractLockPath(dir: string): string {
  return path.join(dir, '.extract.lock')
}

/** Runs the extraction of a stored archive into dir exclusively; `unneeded` ends the wait once the pages are in place */
export function withExtractLock(dir: string, signal: AbortSignal, work: () => Promise<void>, unneeded?: () => Promise<boolean>): Promise<void | undefined> {
  return withFileLock(extractLockPath(dir), signal, work, unneeded)
}

/** Returns once no extraction into dir is running */
export async function waitForExtract(dir: string, signal: AbortSignal): Promise<void> {
  if (!fs.existsSync(dir)) return
  await withFileLock(extractLockPath(dir), signal, async () => {})
}

/** Whether a file name is one createTemp gives out (`.zip.<random>.tmp`), as opposed to the temp files of restores and page downloads */
export function isCreatedTemp(name: string): boolean {
  return /^\.[a-z0-9]+\.[^.]+\.tmp$/.test(name)
}

/**
 * Opens `<dir>/<prefix>.<random>.tmp` for writing, readable by replicas running as another user.
 * With `hold` the open handle holds a lock on the file, which the kernel drops when the process dies:
 * archiveLockHeld(tempPath) tells a live writer from a leftover. Throws where that lock cannot be taken.
 */
export async function createTemp(dir: string, prefix: string, hold = false): Promise<{ path: string; handle: FileHandle }> {
  for (;;) {
    const tempPath = path.join(dir, `${prefix}.${Math.floor(Math.random() * 1e10)}.tmp`)
    try {
      const handle = await fsp.open(tempPath, 'wx', 0o644)
      await handle.chmod(0o644)
      if (hold && (!libc || libc.flock(handle.fd, LOCK_EX | LOCK_NB) !== 0)) {
        await handle.close().catch(() => {})
        await fsp.rm(tempPath, { force: true })
        throw new Error(`lock ${path.basename(tempPath)}: not available`)
      }
      return { path: tempPath, handle }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/**
 * Moves a finished temp file to outputPath and closes its handle; the temp file is gone afterwards,
 * renamed in or, when another build finished the archive first, removed.
 */
async function commitTemp(temp: { path: string; handle: FileHandle }, outputPath: string): Promise<boolean> {
  let committed = false
  try {
    // A builder that writes by path (Bun.Archive) has closed the handle
    if (Config.archiveFsync) {
      // The rename survives a crash only after a sync
      if (temp.handle.fd === -1) temp.handle = await fsp.open(temp.path, 'r+')
      await temp.handle.sync()
    }
    await temp.handle.close().catch(() => {})
    await fsp.chmod(temp.path, 0o644)

    if (archiveExists(outputPath)) return false
    try {
      await fsp.rename(temp.path, outputPath)
    } catch (error) {
      if (archiveExists(outputPath)) return false
      throw new Error(`rename archive: ${error instanceof Error ? error.message : error}`)
    }
    committed = true
    return true
  } finally {
    if (!committed) {
      await temp.handle.close().catch(() => {})
      await fsp.rm(temp.path, { force: true })
    }
  }
}

/**
 * Writes outputPath once across processes and replicas sharing the volume: takes the build lock,
 * then a slot of slots, and renames a synced temp file in.
 */
export async function buildArchiveFile(outputPath: string, slots: Slots | null, signal: AbortSignal, build: (out: FileHandle, outPath: string) => Promise<void>): Promise<void> {
  if (archiveExists(outputPath)) return

  const release = await acquireArchiveBuildLock(outputPath, signal)
  if (!release) return

  try {
    if (archiveExists(outputPath)) return

    // After the lock, so waiting on another replica's build does not hold a slot
    const releaseSlot = slots ? await slots.acquire(signal) : null
    try {
      const temp = await createTemp(path.dirname(outputPath), archiveSiblingName(outputPath))
      try {
        await build(temp.handle, temp.path)
      } catch (error) {
        await temp.handle.close().catch(() => {})
        await fsp.rm(temp.path, { force: true })
        throw error
      }
      await commitTemp(temp, outputPath)
    } finally {
      releaseSlot?.()
    }
  } finally {
    release()
  }
}

/**
 * Makes a finished temp file the archive at outputPath, under the same build lock as buildArchiveFile.
 * The temp file is gone afterwards: renamed in, or removed when another build finished the archive first.
 * Returns whether this temp file became the archive.
 */
export async function commitArchiveFile(temp: { path: string; handle: FileHandle }, outputPath: string, signal: AbortSignal): Promise<boolean> {
  const release = await acquireArchiveBuildLock(outputPath, signal).catch(async (error) => {
    await temp.handle.close().catch(() => {})
    await fsp.rm(temp.path, { force: true })
    throw error
  })
  try {
    return await commitTemp(temp, outputPath)
  } finally {
    release?.()
  }
}
