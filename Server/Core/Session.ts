import fs from 'fs'
import path from 'path'
import { Database } from 'bun:sqlite'

import Log from '../Tools/Log'

import type { SharedSessionData } from '../Modules/Core'

// Owners refresh every 30 s, so a lock refreshed longer ago belongs to a dead instance
const LOCK_STALE_AFTER_MS = 2 * 60000
const SESSION_TTL_MS = 5 * 60000
// The Go core of 1.16 refreshes only lastActivityAt and leaves lockRefreshedAt at 0, which releases reset to; such a lock goes stale by lastActivityAt
const STALE_LOCK = '(lockRefreshedAt<? AND (lockRefreshedAt>0 OR lastActivityAt<?))'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
    hash                TEXT PRIMARY KEY,
    id                  TEXT NOT NULL,
    downloadCompleted   INTEGER NOT NULL DEFAULT 0,
    isDownloading       INTEGER NOT NULL DEFAULT 0,
    downloadingBy       TEXT,
    filename            TEXT,
    downloadLink        TEXT,
    lastDownloadStatus  TEXT,
    lastPackStatus      TEXT,
    lastLinkStatus      TEXT,
    isAborting          INTEGER NOT NULL DEFAULT 0,
    createdAt           INTEGER NOT NULL,
    lastActivityAt      INTEGER NOT NULL,
    lockRefreshedAt     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lastActivityAt ON sessions(lastActivityAt);
`

const COLUMNS = 'hash,id,downloadCompleted,isDownloading,downloadingBy,filename,downloadLink,lastDownloadStatus,lastPackStatus,lastLinkStatus,isAborting,createdAt,lastActivityAt'

const BOOLEAN_FIELDS = ['downloadCompleted', 'isDownloading', 'isAborting'] as const
const NULLABLE_FIELDS = ['downloadingBy', 'filename', 'downloadLink', 'lastDownloadStatus', 'lastPackStatus', 'lastLinkStatus'] as const

interface SessionRow {
  hash: string
  id: string
  downloadCompleted: number
  isDownloading: number
  downloadingBy: string | null
  filename: string | null
  downloadLink: string | null
  lastDownloadStatus: string | null
  lastPackStatus: string | null
  lastLinkStatus: string | null
  isAborting: number
  createdAt: number
  lastActivityAt: number
}

function toSession(row: SessionRow): SharedSessionData {
  return {
    ...row,
    downloadCompleted: row.downloadCompleted !== 0,
    isDownloading: row.isDownloading !== 0,
    isAborting: row.isAborting !== 0
  }
}

/**
 * Download sessions in SQLite, shared by every instance on the volume.
 * Same schema and file as the Go core used, so both can run side by side during a roll.
 */
export default class SessionStore {
  private db: Database
  private cleanup: Bun.CronJob
  private closed = false

  /** @param ownerID This process' lock identity; its locks are released on close */
  constructor(
    dbPath: string,
    private ownerID: string
  ) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    // The shared DB must live on a local volume: WAL locking relies on shared memory that NFS/SMB do not provide
    this.db = new Database(dbPath, { create: true, strict: true })
    this.db.exec('PRAGMA busy_timeout=5000')
    this.db.exec('PRAGMA journal_mode=WAL')
    this.db.exec('PRAGMA synchronous=NORMAL')
    this.db.exec(SCHEMA)
    this.migrate()

    // Only stale locks: other instances may share this database
    const staleCutoff = Date.now() - LOCK_STALE_AFTER_MS
    this.db.query(`UPDATE sessions SET isDownloading=0, downloadingBy=NULL, lockRefreshedAt=0 WHERE isDownloading=1 AND ${STALE_LOCK}`).run(staleCutoff, staleCutoff)
    this.db.query('UPDATE sessions SET isAborting=0 WHERE isAborting=1 AND downloadCompleted=0 AND lastActivityAt<?').run(staleCutoff)

    this.cleanup = Bun.cron('* * * * *', () => this.removeExpired())
  }

  /** Adds columns that databases created by older versions lack */
  private migrate(): void {
    const columns = this.db.query('PRAGMA table_info(sessions)').all() as { name: string }[]
    if (columns.some((column) => column.name === 'lockRefreshedAt')) return
    try {
      this.db.exec('ALTER TABLE sessions ADD COLUMN lockRefreshedAt INTEGER NOT NULL DEFAULT 0')
    } catch (error) {
      // Another instance added it between the check and the ALTER
      if (!String(error).includes('duplicate column')) throw error
      return
    }
    // Locks held across the upgrade count as freshly refreshed
    this.db.exec('UPDATE sessions SET lockRefreshedAt=lastActivityAt WHERE isDownloading=1')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.cleanup.stop()
    // Only ours: other instances share this database
    if (this.ownerID) {
      this.db.query('UPDATE sessions SET isDownloading=0, downloadingBy=NULL, lockRefreshedAt=0 WHERE isDownloading=1 AND downloadingBy=?').run(this.ownerID)
    }
    this.db.close()
  }

  /** One upsert, so replicas racing on the same hash both succeed */
  getOrCreate(id: string, hash: string): SharedSessionData {
    const now = Date.now()
    const row = this.db
      .query(
        `INSERT INTO sessions (hash,id,downloadCompleted,isDownloading,isAborting,createdAt,lastActivityAt)
         VALUES (?,?,0,0,0,?,?)
         ON CONFLICT(hash) DO UPDATE SET lastActivityAt=excluded.lastActivityAt
         RETURNING ${COLUMNS}`
      )
      .get(hash, id, now, now) as SessionRow
    return toSession(row)
  }

  get(hash: string): SharedSessionData | null {
    const row = this.db.query(`SELECT ${COLUMNS} FROM sessions WHERE hash=?`).get(hash) as SessionRow | null
    return row ? toSession(row) : null
  }

  /** Applies the fields present in patch; null clears a nullable field */
  update(hash: string, patch: Record<string, unknown>): void {
    const columns: string[] = []
    const values: (string | number | null)[] = []

    for (const field of BOOLEAN_FIELDS) {
      const value = patch[field]
      if (typeof value !== 'boolean') continue
      columns.push(`${field}=?`)
      values.push(value ? 1 : 0)
    }
    for (const field of NULLABLE_FIELDS) {
      if (!(field in patch)) continue
      const value = patch[field]
      if (value !== null && typeof value !== 'string') throw new Error(`invalid data: ${field} must be a string or null`)
      columns.push(`${field}=?`)
      values.push(value)
    }

    if (columns.length === 0) return
    this.db.query(`UPDATE sessions SET ${columns.join(',')},lastActivityAt=? WHERE hash=?`).run(...values, Date.now(), hash)
  }

  touch(hash: string): void {
    this.db.query('UPDATE sessions SET lastActivityAt=? WHERE hash=?').run(Date.now(), hash)
  }

  delete(hash: string): void {
    this.db.query('DELETE FROM sessions WHERE hash=?').run(hash)
  }

  exists(hash: string): boolean {
    return this.db.query('SELECT 1 FROM sessions WHERE hash=?').get(hash) !== null
  }

  getAll(): SharedSessionData[] {
    return (this.db.query(`SELECT ${COLUMNS} FROM sessions`).all() as SessionRow[]).map(toSession)
  }

  /** Marks the session as downloading by processID; false when another live owner has it or it is complete */
  tryAcquireLock(hash: string, processID: string): boolean {
    const now = Date.now()
    const staleCutoff = now - LOCK_STALE_AFTER_MS
    const result = this.db
      .query(
        `UPDATE sessions
         SET isDownloading=1, downloadingBy=?, lastActivityAt=?, lockRefreshedAt=?, isAborting=0
         WHERE hash=? AND downloadCompleted=0
           AND (isDownloading=0 OR ${STALE_LOCK})`
      )
      .run(processID, now, now, hash, staleCutoff, staleCutoff)
    return result.changes > 0
  }

  /** Extends the lock by bumping lockRefreshedAt and lastActivityAt */
  refreshLock(hash: string, processID: string): boolean {
    const now = Date.now()
    return this.db.query('UPDATE sessions SET lastActivityAt=?, lockRefreshedAt=? WHERE hash=? AND downloadingBy=? AND isDownloading=1').run(now, now, hash, processID).changes > 0
  }

  releaseLock(hash: string, processID: string): void {
    this.db.query('UPDATE sessions SET isDownloading=0, downloadingBy=NULL, lockRefreshedAt=0 WHERE hash=? AND downloadingBy=?').run(hash, processID)
  }

  /** Deletes sessions idle for more than 5 minutes; runs at the start of every minute */
  removeExpired(): void {
    try {
      const { changes } = this.db.query('DELETE FROM sessions WHERE lastActivityAt<?').run(Date.now() - SESSION_TTL_MS)
      if (changes > 0) Log.info(`Session cleanup: removed ${changes} expired session(s)`)
    } catch (error) {
      Log.warn(`Session cleanup: ${error}`)
    }
  }
}
