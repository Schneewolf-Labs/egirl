import { Database } from 'bun:sqlite'
import { existsSync } from 'fs'
import { openDatabase } from '../util/db'
import { errorMessage } from '../util/errors'
import type { EmbeddingProvider } from './embeddings/index'

/**
 * Re-embedding stored memories after an embedding model or `dimensions` change, and backfilling
 * memories saved while the embedding service was down.
 *
 * Works on memory.db directly, one batch per transaction, so it is safe to interrupt: a batch
 * either landed or did not. The default pass selects only rows still needing work (no vector,
 * or a vector of another size), so a rerun picks up where the last one stopped. `--all` selects
 * every row, so it keeps a cursor in the database instead and clears it when it finishes.
 *
 * Only text memories are handled; nothing stores image memories today.
 */

export interface VectorStats {
  /** Text memories by stored vector size (in dimensions) */
  bySize: Map<number, number>
  /** Text memories with no vector */
  missing: number
}

/** Count stored vectors by size. Read-only; undefined when there is no memory.db yet. */
export function readVectorStats(dbPath: string): VectorStats | undefined {
  if (!existsSync(dbPath)) return undefined
  const db = new Database(dbPath, { readonly: true })
  try {
    db.run('PRAGMA busy_timeout=5000')
    const rows = db
      .query(
        `SELECT length(embedding) / 4 AS dims, COUNT(*) AS n FROM memories
         WHERE content_type = 'text' GROUP BY dims`,
      )
      .all() as Array<{ dims: number | null; n: number }>
    const stats: VectorStats = { bySize: new Map(), missing: 0 }
    for (const row of rows) {
      if (row.dims === null || row.dims === 0) stats.missing += row.n
      else stats.bySize.set(row.dims, row.n)
    }
    return stats
  } finally {
    db.close()
  }
}

/** How many memories need re-embedding against `dimensions`: wrong size plus missing. */
export function countStale(stats: VectorStats, dimensions: number): number {
  let count = stats.missing
  for (const [size, n] of stats.bySize) if (size !== dimensions) count += n
  return count
}

export interface ReembedProgress {
  done: number
  total: number
}

export interface ReembedOptions {
  dbPath: string
  embeddings: EmbeddingProvider
  /** The configured `dimensions`; a server returning another size stops the run */
  dimensions: number
  /** Re-embed every text memory, not only mismatched and missing ones */
  all?: boolean
  batchSize?: number
  onProgress?: (progress: ReembedProgress) => void
}

export type ReembedResult =
  | { ok: true; reembedded: number; resumedFrom?: number }
  | { ok: false; reembedded: number; error: string }

const CURSOR_TABLE = `CREATE TABLE IF NOT EXISTS memory_reembed_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after_id INTEGER NOT NULL
)`

export async function reembedMemories(options: ReembedOptions): Promise<ReembedResult> {
  const { dbPath, embeddings, dimensions, all = false, batchSize = 32, onProgress } = options
  if (!existsSync(dbPath)) return { ok: true, reembedded: 0 }

  const db = openDatabase(dbPath)
  try {
    db.run(CURSOR_TABLE)
    const cursorRow = db.query('SELECT after_id FROM memory_reembed_cursor WHERE id = 1').get() as {
      after_id: number
    } | null
    const resumedFrom = all && cursorRow ? cursorRow.after_id : undefined
    let afterId = resumedFrom ?? 0

    const where = all
      ? `content_type = 'text' AND id > ?1`
      : `content_type = 'text' AND id > ?1 AND (embedding IS NULL OR length(embedding) != ?2)`
    const bytes = dimensions * 4
    const params = all ? [afterId] : [afterId, bytes]
    const totalRow = db
      .query(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`)
      .get(...params) as {
      n: number
    }
    const total = totalRow.n

    const select = db.query(`SELECT id, value FROM memories WHERE ${where} ORDER BY id LIMIT ?3`)
    const update = db.query('UPDATE memories SET embedding = ? WHERE id = ?')
    const saveCursor = db.query(
      `INSERT INTO memory_reembed_cursor (id, after_id) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET after_id = excluded.after_id`,
    )

    let done = 0
    while (true) {
      const batch = select.all(afterId, bytes, batchSize) as Array<{ id: number; value: string }>
      if (batch.length === 0) break

      let vectors: Float32Array[]
      try {
        vectors = await embeddings.embedBatch(batch.map((r) => ({ type: 'text', text: r.value })))
      } catch (error) {
        return { ok: false, reembedded: done, error: errorMessage(error) }
      }
      if (vectors.length !== batch.length) {
        return {
          ok: false,
          reembedded: done,
          error: `embedding service returned ${vectors.length} vectors for ${batch.length} inputs`,
        }
      }
      const wrong = vectors.find((v) => v.length !== dimensions)
      if (wrong) {
        return {
          ok: false,
          reembedded: done,
          error: `embedding service returned ${wrong.length}-dim vectors but [local.embeddings] dimensions = ${dimensions}; fix the config first`,
        }
      }

      const lastId = batch[batch.length - 1]?.id ?? afterId
      db.transaction(() => {
        batch.forEach((row, i) => {
          const vector = vectors[i]
          if (vector)
            update.run(Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), row.id)
        })
        if (all) saveCursor.run(lastId)
      })()
      afterId = lastId
      done += batch.length
      onProgress?.({ done, total })
    }

    if (all) db.run('DELETE FROM memory_reembed_cursor')
    return { ok: true, reembedded: done, resumedFrom }
  } finally {
    db.close()
  }
}
