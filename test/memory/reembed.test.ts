import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MemoryIndexer } from '../../src/memory/indexer'
import { readVectorStats, reembedMemories } from '../../src/memory/reembed'
import { DownEmbeddings, FakeEmbeddings } from './fake-embeddings'

let dir: string
let dbPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-reembed-'))
  dbPath = join(dir, 'memory.db')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** `old` memories at 2048 dims, `missing` with no vector, `fresh` already at 768. */
function seed(counts: { old: number; missing: number; fresh?: number }): void {
  const indexer = new MemoryIndexer(dbPath)
  for (let i = 0; i < counts.old; i++) {
    indexer.set(`old/${i}`, `old memory ${i}`, { embedding: new Float32Array(2048).fill(0.1) })
  }
  for (let i = 0; i < counts.missing; i++) indexer.set(`none/${i}`, `saved while down ${i}`)
  for (let i = 0; i < (counts.fresh ?? 0); i++) {
    indexer.set(`fresh/${i}`, `fresh memory ${i}`, { embedding: new Float32Array(768).fill(0.2) })
  }
  indexer.close()
}

/** Every memory's key and vector, read through a handle that is closed again: an open handle
 *  keeps memory.db locked on Windows, so afterEach's rmSync fails with EBUSY. */
function rows(): unknown[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query('SELECT key, embedding FROM memories').all()
  } finally {
    db.close()
  }
}

function sizes(): Record<string, number> {
  const stats = readVectorStats(dbPath)
  const out: Record<string, number> = { missing: stats?.missing ?? -1 }
  for (const [size, n] of stats?.bySize ?? []) out[String(size)] = n
  return out
}

describe('readVectorStats', () => {
  test('counts vectors by size and memories with none', () => {
    seed({ old: 3, missing: 2, fresh: 1 })
    expect(sizes()).toEqual({ missing: 2, '2048': 3, '768': 1 })
  })

  test('undefined when there is no memory.db', () => {
    expect(readVectorStats(dbPath)).toBeUndefined()
  })
})

describe('reembedMemories', () => {
  test('converts mismatched and missing vectors and leaves current ones alone', async () => {
    seed({ old: 5, missing: 3, fresh: 2 })
    const embeddings = new FakeEmbeddings(768)
    const progress: string[] = []
    const result = await reembedMemories({
      dbPath,
      embeddings,
      dimensions: 768,
      batchSize: 4,
      onProgress: (p) => progress.push(`${p.done}/${p.total}`),
    })
    expect(result).toEqual({ ok: true, reembedded: 8, resumedFrom: undefined })
    expect(progress).toEqual(['4/8', '8/8'])
    expect(sizes()).toEqual({ missing: 0, '768': 10 })

    // Real vectors from the embedder, readable by the indexer
    const indexer = new MemoryIndexer(dbPath)
    expect(indexer.get('none/0')?.embedding).toEqual(
      await embeddings.embed({ type: 'text', text: 'saved while down 0' }),
    )
    expect(indexer.get('fresh/0')?.embedding?.[0]).toBeCloseTo(0.2)
    indexer.close()
  })

  test('is resumable: interrupted after a batch, a rerun finishes the rest', async () => {
    seed({ old: 6, missing: 4 })
    const flaky = new FakeEmbeddings(768)
    flaky.failOnBatch = 2
    const first = await reembedMemories({
      dbPath,
      embeddings: flaky,
      dimensions: 768,
      batchSize: 3,
    })
    expect(first.ok).toBe(false)
    expect(first.reembedded).toBe(3)
    expect(sizes()).toEqual({ missing: 4, '2048': 3, '768': 3 })

    const second = await reembedMemories({
      dbPath,
      embeddings: new FakeEmbeddings(768),
      dimensions: 768,
      batchSize: 3,
    })
    expect(second).toEqual({ ok: true, reembedded: 7, resumedFrom: undefined })
    expect(sizes()).toEqual({ missing: 0, '768': 10 })

    const third = await reembedMemories({
      dbPath,
      embeddings: new FakeEmbeddings(768),
      dimensions: 768,
    })
    expect(third.reembedded).toBe(0)
  })

  test('--all re-embeds same-size vectors too, and resumes from its cursor', async () => {
    seed({ old: 0, missing: 0, fresh: 5 })
    const flaky = new FakeEmbeddings(768)
    flaky.failOnBatch = 2
    const first = await reembedMemories({
      dbPath,
      embeddings: flaky,
      dimensions: 768,
      all: true,
      batchSize: 2,
    })
    expect(first).toMatchObject({ ok: false, reembedded: 2 })

    const second = await reembedMemories({
      dbPath,
      embeddings: new FakeEmbeddings(768),
      dimensions: 768,
      all: true,
      batchSize: 2,
    })
    expect(second.ok).toBe(true)
    expect(second.reembedded).toBe(3)
    expect(second.ok && second.resumedFrom).toBeGreaterThan(0)

    const indexer = new MemoryIndexer(dbPath)
    for (let i = 0; i < 5; i++)
      expect(indexer.get(`fresh/${i}`)?.embedding?.[0]).not.toBeCloseTo(0.2)
    indexer.close()

    // Cursor cleared on completion: the next --all starts over
    const third = await reembedMemories({
      dbPath,
      embeddings: new FakeEmbeddings(768),
      dimensions: 768,
      all: true,
    })
    expect(third).toEqual({ ok: true, reembedded: 5, resumedFrom: undefined })
  })

  test('changes nothing when the embedding service is down', async () => {
    seed({ old: 2, missing: 1 })
    const before = rows()
    const result = await reembedMemories({
      dbPath,
      embeddings: new DownEmbeddings(768),
      dimensions: 768,
    })
    expect(result).toMatchObject({ ok: false, reembedded: 0 })
    expect(result.ok === false && result.error).toContain('ECONNREFUSED')
    expect(rows()).toEqual(before)
  })

  test('refuses vectors that are not the configured size', async () => {
    seed({ old: 2, missing: 0 })
    const result = await reembedMemories({
      dbPath,
      embeddings: new FakeEmbeddings(1024),
      dimensions: 768,
    })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toContain(
      '1024-dim vectors but [local.embeddings] dimensions = 768',
    )
    expect(sizes()).toEqual({ missing: 0, '2048': 2 })
  })
})
