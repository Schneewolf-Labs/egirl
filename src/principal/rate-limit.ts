import type { Database } from 'bun:sqlite'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'

const PRINCIPAL_SCHEMA: StoreSchema = { name: 'principal messages', version: 1 }
const HOUR_MS = 3_600_000

/**
 * How many messages the instance has sent its principal in the last hour, across processes.
 *
 * `serve` and `api` share the workspace and both can run message_principal, so the count lives
 * in a file they share (the workspace's principal.db, like asks.db and halt.db), and taking a
 * slot is one write transaction: two processes cannot both take the last one.
 */
export type RateTake = { ok: true } | { ok: false; sent: number; retryInMs: number }

export class PrincipalRateLimit {
  private db: Database

  constructor(
    dbPath: string,
    private maxPerHour: number,
    private now: () => number = Date.now,
  ) {
    this.db = openDatabase(dbPath, PRINCIPAL_SCHEMA)
    this.db.run('CREATE TABLE IF NOT EXISTS principal_messages (sent_at INTEGER NOT NULL)')
    this.db.run(
      'CREATE INDEX IF NOT EXISTS idx_principal_messages_sent ON principal_messages(sent_at)',
    )
    stampSchemaVersion(this.db, PRINCIPAL_SCHEMA)
  }

  /** Take one slot in the rolling hour, or say how full it is and when the oldest one frees. */
  take(): RateTake {
    const run = this.db.transaction((): RateTake => {
      const now = this.now()
      this.db.run('DELETE FROM principal_messages WHERE sent_at <= ?', [now - HOUR_MS])
      const row = this.db
        .query('SELECT COUNT(*) AS n, MIN(sent_at) AS oldest FROM principal_messages')
        .get() as { n: number; oldest: number | null }
      if (row.n >= this.maxPerHour) {
        return { ok: false, sent: row.n, retryInMs: (row.oldest ?? now) + HOUR_MS - now }
      }
      this.db.run('INSERT INTO principal_messages (sent_at) VALUES (?)', [now])
      return { ok: true }
    })
    // IMMEDIATE takes the write lock before the count, so the count cannot go stale under us.
    return run.immediate()
  }

  close(): void {
    this.db.close()
  }
}
