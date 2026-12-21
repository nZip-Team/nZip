/**
 * Core worker for downloads and archive builds, off the server's event loop.
 */

import path from 'path'

import Log from '../Tools/Log'

import { waitForExtract, withExtractLock } from './ArchiveLock'
import DownloadManager, { DEFAULT_CONCURRENT_DOWNLOADS } from './Downloader'
import { archiveImagesPresent, cleanTempFiles, extractArchiveImages, PACK_FORMAT_TIMEOUT_MS, packArchiveFormat, validArchiveFilename } from './Pack'
import { errorMessage, fail, failCode, ok, okValue, ProgressThrottle, reply, type CoreCommand } from './Protocol'

declare const self: Worker

// Bounds how long shutdown waits for in-flight jobs
const SHUTDOWN_GRACE_MS = 60000

const downloads = new DownloadManager()
// Aborted on shutdown; every job derives from it
const lifetime = new AbortController()
const jobs = new Set<Promise<void>>()

/** Runs fn without blocking the next command; a throw becomes the command's error */
function runJob(cmd: CoreCommand, fn: () => Promise<void>): void {
  const job = fn()
    .catch((error) => fail(cmd.reqId, errorMessage(error)))
    .finally(() => jobs.delete(job))
  jobs.add(job)
}

function dispatch(cmd: CoreCommand): void {
  const hash = cmd.hash ?? ''
  const downloadDir = cmd.downloadDir ?? ''
  const filename = cmd.filename ?? ''

  switch (cmd.cmd) {
    case 'ping':
      return ok(cmd.reqId, { version: process.env['NZIP_VERSION'] ?? 'dev' })

    case 'download.start':
      try {
        validArchiveFilename(filename)
      } catch (error) {
        Log.error(`Download ${hash}: ${errorMessage(error)}`)
        return failCode(cmd.reqId, 0x01)
      }
      return runJob(cmd, async () => {
        const progress = new ProgressThrottle((completed, total) => reply({ reqId: cmd.reqId, type: 'progress', completed, total }))
        try {
          const result = await downloads.run(
            {
              hash,
              images: cmd.images ?? [],
              downloadDir,
              filename,
              concurrentDownloads: cmd.concurrentDownloads && cmd.concurrentDownloads > 0 ? cmd.concurrentDownloads : DEFAULT_CONCURRENT_DOWNLOADS,
              onProgress: (completed, total) => progress.report(completed, total),
              onPackStart: () => {
                progress.flush()
                reply({ reqId: cmd.reqId, type: 'packStart' })
              }
            },
            lifetime.signal
          )
          if (result.success) ok(cmd.reqId, { success: true, missingPages: result.missingPages })
          else failCode(cmd.reqId, result.errorCode)
        } finally {
          progress.cancel()
        }
      })

    case 'download.stop':
      downloads.stop(hash)
      return ok(cmd.reqId)

    case 'download.stopAll':
      downloads.stopAll()
      return ok(cmd.reqId)

    case 'download.hasActive':
      return okValue(cmd.reqId, downloads.hasActive(hash))

    case 'download.cleanTempFiles':
      cleanTempFiles(downloadDir)
      return ok(cmd.reqId)

    case 'download.packFormat':
      validArchiveFilename(filename)
      return runJob(cmd, async () => {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(PACK_FORMAT_TIMEOUT_MS)])
        // Without a page list the pages come from the directory, which an extraction may still be filling
        if ((cmd.images ?? []).length === 0) await waitForExtract(downloadDir, signal)
        await packArchiveFormat({ hash, images: cmd.images ?? [], downloadDir, filename }, cmd.format ?? '', signal)
        ok(cmd.reqId)
      })

    case 'download.extractArchive':
      validArchiveFilename(filename)
      return runJob(cmd, async () => {
        const archivePath = path.join(downloadDir, filename)
        // The builds of one gallery arrive together; those queued behind the first leave once it has put every page in place
        await withExtractLock(
          downloadDir,
          lifetime.signal,
          () => extractArchiveImages(archivePath, downloadDir),
          () => archiveImagesPresent(archivePath, downloadDir)
        )
        ok(cmd.reqId)
      })

    default:
      return fail(cmd.reqId, `unknown command: ${cmd.cmd}`)
  }
}

/** Stops new work and waits a bounded time for jobs to wind down */
async function shutdown(reqId: string): Promise<void> {
  ok(reqId)
  downloads.stopAll()
  lifetime.abort(new Error('core shutting down'))
  const settled = await Promise.race([Promise.allSettled([...jobs]).then(() => true), Bun.sleep(SHUTDOWN_GRACE_MS).then(() => false)])
  if (!settled) Log.warn(`Shutdown: jobs still running after ${SHUTDOWN_GRACE_MS / 1000}s, closing anyway`)
  reply({ type: 'closed' })
}

self.onmessage = (event: MessageEvent<CoreCommand>) => {
  const cmd = event.data
  if (cmd.cmd === 'shutdown') return void shutdown(cmd.reqId)
  try {
    dispatch(cmd)
  } catch (error) {
    fail(cmd.reqId, errorMessage(error))
  }
}
