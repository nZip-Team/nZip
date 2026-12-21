/**
 * Core worker for session commands. They run here, one at a time and in order,
 * so a busy database never stalls the server or a download.stop.
 */

import SessionStore from './Session'
import { errorMessage, fail, ok, okValue, reply, type CoreCommand } from './Protocol'

declare const self: Worker

// Must match the processId the server sends, or this process' locks are not released on close
const store = new SessionStore(process.env['NZIP_SESSION_DB'] ?? 'Cache/sessions.db', process.env['NZIP_PROCESS_ID']?.trim() ?? '')

function dispatch(cmd: CoreCommand): void {
  const hash = cmd.hash ?? ''
  switch (cmd.cmd) {
    case 'session.getOrCreate':
      return ok(cmd.reqId, store.getOrCreate(cmd.galleryId ?? '', hash))
    case 'session.get':
      return ok(cmd.reqId, store.get(hash))
    case 'session.update':
      store.update(hash, cmd.data ?? {})
      return ok(cmd.reqId)
    case 'session.touch':
      store.touch(hash)
      return ok(cmd.reqId)
    case 'session.delete':
      store.delete(hash)
      return ok(cmd.reqId)
    case 'session.exists':
      return okValue(cmd.reqId, store.exists(hash))
    case 'session.getAll':
      return ok(cmd.reqId, store.getAll())
    case 'session.tryAcquireLock':
      return okValue(cmd.reqId, store.tryAcquireLock(hash, cmd.processId ?? ''))
    case 'session.refreshLock':
      return okValue(cmd.reqId, store.refreshLock(hash, cmd.processId ?? ''))
    case 'session.releaseLock':
      store.releaseLock(hash, cmd.processId ?? '')
      return ok(cmd.reqId)
    case 'ping':
      return ok(cmd.reqId)
    default:
      return fail(cmd.reqId, `unknown command: ${cmd.cmd}`)
  }
}

self.onmessage = (event: MessageEvent<CoreCommand>) => {
  const cmd = event.data
  if (cmd.cmd === 'shutdown') {
    ok(cmd.reqId)
    store.close()
    reply({ type: 'closed' })
    return
  }
  try {
    dispatch(cmd)
  } catch (error) {
    fail(cmd.reqId, errorMessage(error))
  }
}
