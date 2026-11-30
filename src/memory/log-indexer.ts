import { log } from '../util/logger'
import { dailyLogDate, type MemoryFiles } from './files'
import type { MemoryManager } from './index'

/**
 * Indexes daily conversation logs into the memory vector store (Tier 2).
 *
 * Daily logs are append-only files in workspace/logs/YYYY-MM-DD.md, one `SET` line per memory
 * write. This indexer reads completed days, chunks by timestamp entries, and stores each chunk
 * as a memory with source='conversation' so they're searchable via hybrid search without
 * polluting Tier 1 context.
 *
 * Storing a chunk used to log a `SET log:…` line of its own, so each day's log held a preview
 * of the day before's, indexed in turn: one more layer of logs-about-logs per day. Chunks are
 * no longer logged, and old logs are cleaned of those lines when read.
 */

/** Key prefix of every stored log chunk. */
export const LOG_KEY_PREFIX = 'log:'

const CHUNK_MAX_CHARS = 1500
const LOG_ENTRY_PATTERN = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\]\s*/
const SELF_LOG_PATTERN = new RegExp(`^\\[[^\\]]*\\]\\s*SET ${LOG_KEY_PREFIX}`)

/**
 * Drop the entries that record a write of a log chunk. Such an entry's 100-char preview may run
 * over several lines, echoing an earlier day's entries; it ends at the next entry stamped with
 * this log's own date.
 */
function dropSelfLogEntries(date: string, lines: string[]): string[] {
  const kept: string[] = []
  let isDropping = false
  for (const line of lines) {
    if (SELF_LOG_PATTERN.test(line)) {
      isDropping = true
      continue
    }
    if (isDropping && line.match(LOG_ENTRY_PATTERN)?.[1]?.startsWith(date)) isDropping = false
    if (!isDropping) kept.push(line)
  }
  return kept
}

interface LogChunk {
  date: string
  content: string
  firstTimestamp: string
}

/**
 * Parse a daily log file into chunks suitable for embedding.
 * Groups consecutive log entries up to CHUNK_MAX_CHARS.
 */
export function chunkDailyLog(date: string, content: string): LogChunk[] {
  if (!content.trim()) return []

  const lines = dropSelfLogEntries(
    date,
    content.split('\n').filter((l) => l.trim()),
  )
  const chunks: LogChunk[] = []
  let currentLines: string[] = []
  let currentSize = 0
  let firstTimestamp = ''

  for (const line of lines) {
    const match = line.match(LOG_ENTRY_PATTERN)
    const timestamp = match?.[1] ?? ''

    // Start a new chunk if this entry would exceed the limit
    if (currentSize + line.length > CHUNK_MAX_CHARS && currentLines.length > 0) {
      chunks.push({
        date,
        content: currentLines.join('\n'),
        firstTimestamp: firstTimestamp || date,
      })
      currentLines = []
      currentSize = 0
      firstTimestamp = ''
    }

    if (!firstTimestamp && timestamp) {
      firstTimestamp = timestamp
    }

    currentLines.push(line)
    currentSize += line.length + 1
  }

  // Flush remaining
  if (currentLines.length > 0) {
    chunks.push({
      date,
      content: currentLines.join('\n'),
      firstTimestamp: firstTimestamp || date,
    })
  }

  return chunks
}

/**
 * Build a deterministic memory key for a log chunk.
 * Uses date + chunk index so re-indexing the same log is idempotent.
 */
function chunkKey(date: string, index: number): string {
  return `${LOG_KEY_PREFIX}${date}:${index}`
}

/**
 * Delete stored log chunks that are nothing but `SET log:` recursion, left by indexing before
 * chunks stopped being logged. A chunk with any real entry in it is kept. Returns the keys
 * still stored, by date.
 */
function purgeSelfLogChunks(memory: MemoryManager): Map<string, string[]> {
  const remaining = new Map<string, string[]>()
  let deleted = 0
  for (const m of memory.list(100_000, 0, { source: 'conversation' })) {
    if (!m.key.startsWith(LOG_KEY_PREFIX)) continue
    const date = m.key.slice(LOG_KEY_PREFIX.length, LOG_KEY_PREFIX.length + 10)
    if (chunkDailyLog(date, m.value).length === 0) {
      if (memory.delete(m.key)) deleted++
      continue
    }
    remaining.set(date, [...(remaining.get(date) ?? []), m.key])
  }
  if (deleted > 0) log.info('log-indexer', `Deleted ${deleted} self-referential log chunks`)
  return remaining
}

/**
 * Index all unindexed daily logs into the memory store.
 * Skips dates that already have log chunks indexed (idempotent), and today's log: it is still
 * being written, and once its chunk 0 exists the rest of the day would never be indexed.
 */
export async function indexDailyLogs(
  memory: MemoryManager,
  files: MemoryFiles,
  options: { now?: Date } = {},
): Promise<{ indexed: number; skipped: number }> {
  const stored = purgeSelfLogChunks(memory)

  const today = dailyLogDate(options.now)
  const dates = await files.listDailyLogs()
  let indexed = 0
  let skipped = 0

  for (const date of dates) {
    if (date >= today) continue

    // Check if first chunk for this date already exists — skip if so
    const existing = memory.get(chunkKey(date, 0))
    if (existing) {
      skipped++
      continue
    }

    // A date whose chunk 0 was purged is indexed afresh; its old chunks would be stale
    for (const key of stored.get(date) ?? []) memory.delete(key)

    const content = await files.readDailyLog(date)
    const chunks = chunkDailyLog(date, content)

    for (const [i, chunk] of chunks.entries()) {
      const key = chunkKey(date, i)

      try {
        await memory.set(key, chunk.content, {
          category: 'conversation',
          source: 'conversation',
          skipDailyLog: true,
        })
      } catch (error) {
        log.warn('log-indexer', `Failed to index chunk ${key}:`, error)
      }
    }

    if (chunks.length > 0) {
      indexed++
      log.debug('log-indexer', `Indexed ${chunks.length} chunks from ${date}`)
    }
  }

  if (indexed > 0) {
    log.info('log-indexer', `Indexed ${indexed} daily logs (${skipped} already indexed)`)
  }

  return { indexed, skipped }
}
