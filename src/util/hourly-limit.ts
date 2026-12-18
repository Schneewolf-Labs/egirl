import type { Database } from 'bun:sqlite'
import { addColumnsIfMissing, openDatabase, type StoreSchema, stampSchemaVersion } from './db'

const HOUR_MS = 3_600_000

export type RateTake = { ok: true } | { ok: false; sent: number; retryInMs: number }

/**
 * A rolling-hour send limit shared across processes, one count per bucket.
 *
 * `serve` and `api` share the workspace and both run the tools that send (message_principal,
 * post_to_room), so the count lives in a workspace database they share, and taking a slot is one
 * write transaction: two processes cannot both take the last one.
 *
 * `table` is a constant from code, never input. A table written before buckets existed gains the
 * column with '' as its value, so an older process still counting the whole table sees the same
 * rows.
 */
export class HourlyLimit {
  private db: Database

  constructor(
    dbPath: string,
    schema: StoreSchema,
    private table: string,
    private now: () => number = Date.now,
  ) {
    this.db = openDatabase(dbPath, schema)
    this.db.run(
      `CREATE TABLE IF NOT EXISTS ${table} (sent_at INTEGER NOT NULL, bucket TEXT NOT NULL DEFAULT '')`,
    )
    addColumnsIfMissing(this.db, table, [['bucket', "TEXT NOT NULL DEFAULT ''"]])
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_${table}_bucket_sent ON ${table}(bucket, sent_at)`)
    stampSchemaVersion(this.db, schema)
  }

  /** Take one slot in `bucket`'s rolling hour, or say how full it is and when the oldest frees. */
  take(bucket: string, maxPerHour: number): RateTake {
    const table = this.table
    const run = this.db.transaction((): RateTake => {
      const now = this.now()
      this.db.run(`DELETE FROM ${table} WHERE sent_at <= ?`, [now - HOUR_MS])
      const row = this.db
        .query(`SELECT COUNT(*) AS n, MIN(sent_at) AS oldest FROM ${table} WHERE bucket = ?`)
        .get(bucket) as { n: number; oldest: number | null }
      if (row.n >= maxPerHour) {
        return { ok: false, sent: row.n, retryInMs: (row.oldest ?? now) + HOUR_MS - now }
      }
      this.db.run(`INSERT INTO ${table} (sent_at, bucket) VALUES (?, ?)`, [now, bucket])
      return { ok: true }
    })
    // IMMEDIATE takes the write lock before the count, so the count cannot go stale under us.
    return run.immediate()
  }

  close(): void {
    this.db.close()
  }
}
