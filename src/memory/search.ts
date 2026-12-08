import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { EmbeddingInput, EmbeddingProvider } from './embeddings/index'
import type { ContentType, IndexedMemory, MemoryCategory, MemoryIndexer } from './indexer'

export interface SearchResult {
  memory: IndexedMemory
  score: number
  /** Raw query-to-memory match quality (0-1) before recency/importance/access/confidence blending. */
  matchQuality?: number
  matchType: 'fts' | 'vector' | 'hybrid'
}

export interface SearchOptions {
  limit?: number
  ftsWeight?: number
  vectorWeight?: number
  contentTypes?: ContentType[] // Filter by content type
  categories?: MemoryCategory[] // Filter by category
  since?: number // Filter by creation time (epoch ms)
  until?: number // Filter by creation time (epoch ms)
  excludeKeyPrefixes?: string[] // Hybrid only: drop keys with these prefixes before the limit
  /** Set false to defer access counting (e.g., proactive recall records only injected hits). */
  recordAccess?: boolean
}

/**
 * Weights for composite recall scoring.
 *
 * Inspired by Hexis's fast_recall: instead of pure similarity matching,
 * blend multiple signals to surface the most useful memories.
 */
export interface RecallWeights {
  /** Weight for text/vector match quality. Default: 0.50 */
  matchQuality: number
  /** Weight for temporal recency (newer = higher). Default: 0.15 */
  recency: number
  /** Weight for memory importance (0-1 field). Default: 0.15 */
  importance: number
  /** Weight for access frequency (more accessed = more useful). Default: 0.10 */
  accessFrequency: number
  /** Weight for memory confidence (0-1 field). Default: 0.10 */
  confidence: number
}

const DEFAULT_RECALL_WEIGHTS: RecallWeights = {
  matchQuality: 0.5,
  recency: 0.15,
  importance: 0.15,
  accessFrequency: 0.1,
  confidence: 0.1,
}

/**
 * Normalize a BM25 rank (negative, more negative = better) to a [0, 1) score.
 * Uses the formula |rank| / (1 + |rank|) which provides a monotonic mapping
 * where better BM25 matches get higher scores.
 */
function normalizeBM25(rank: number): number {
  const abs = Math.abs(rank)
  return abs / (1 + abs)
}

/**
 * Compute cosine similarity between two vectors
 */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}`)
  }

  let dotProduct = 0
  let normA = 0
  let normB = 0

  for (let i = 0; i < a.length; i++) {
    const aVal = a[i] ?? 0
    const bVal = b[i] ?? 0
    dotProduct += aVal * bVal
    normA += aVal * aVal
    normB += bVal * bVal
  }

  const magnitude = Math.sqrt(normA) * Math.sqrt(normB)
  if (magnitude === 0) return 0

  return dotProduct / magnitude
}

/**
 * Compute temporal recency score (0-1).
 * Uses exponential decay: memories from the last hour score ~1.0,
 * memories from a week ago score ~0.3, memories from a month score ~0.1.
 */
function recencyScore(createdAt: number): number {
  const ageMs = Date.now() - createdAt
  const ageHours = ageMs / 3_600_000
  // Half-life of ~48 hours: recent memories are strongly preferred
  return Math.exp(-0.015 * ageHours)
}

/**
 * Normalize access count to 0-1 using logarithmic scaling.
 * 0 accesses = 0, 1 access = 0.3, 10 accesses = 0.7, 100+ = ~1.0
 */
function accessScore(accessCount: number): number {
  if (accessCount <= 0) return 0
  return Math.min(1, Math.log10(accessCount + 1) / 2)
}

/**
 * Compute weighted composite score for a memory given its match quality.
 * Blends match quality with recency, importance, access frequency, and confidence.
 */
function compositeScore(
  matchQuality: number,
  memory: IndexedMemory,
  weights: RecallWeights,
): number {
  return (
    weights.matchQuality * matchQuality +
    weights.recency * recencyScore(memory.createdAt) +
    weights.importance * memory.importance +
    weights.accessFrequency * accessScore(memory.accessCount) +
    weights.confidence * memory.confidence
  )
}

/** The re-embed command named in the warning and in doctor. */
export const REEMBED_COMMAND = 'egirl memory reembed'

let hasWarnedSkipped = false

/** Once per process: the condition lasts until a re-embed, so repeating it is only noise. */
function warnSkippedOnce(skipped: Map<number, number>): void {
  if (hasWarnedSkipped || skipped.size === 0) return
  hasWarnedSkipped = true
  for (const [size, count] of skipped) {
    log.warn(
      'memory',
      `${count} memories have ${size}-dim embeddings from a previous model; they're matched by keyword only. Re-embed: ${REEMBED_COMMAND}`,
    )
  }
}

/** Test seam: let the next mismatch warn again. */
export function resetSkippedWarning(): void {
  hasWarnedSkipped = false
}

export class MemorySearch {
  private indexer: MemoryIndexer
  private embeddings: EmbeddingProvider | null
  /** Consecutive embedding failures, so the first one is loud and the rest are not */
  private embedFailures = 0

  constructor(indexer: MemoryIndexer, embeddings?: EmbeddingProvider) {
    this.indexer = indexer
    this.embeddings = embeddings ?? null
  }

  /** How many consecutive semantic-search failures have occurred (0 = healthy) */
  get semanticFailureCount(): number {
    return this.embedFailures
  }

  /**
   * Text-only search using FTS
   */
  async searchText(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const { limit = 10 } = options

    const ftsResults = this.indexer.searchFTS(query, limit)

    return ftsResults.map((result) => ({
      memory: result.memory,
      score: normalizeBM25(result.rank),
      matchType: 'fts' as const,
    }))
  }

  /**
   * Vector similarity search.
   *
   * Only vectors the size of the query are compared. A stored vector of another size comes
   * from a previous embedding model (or `dimensions` setting) and is not comparable; it is
   * skipped, not an error. Comparing it used to throw, and the throw reached the duplicate
   * check before storing an auto-extracted memory, which dropped every extraction after a
   * model change. Skipped memories are still found by keyword in hybrid search.
   */
  async searchVector(
    queryEmbedding: Float32Array,
    options: SearchOptions = {},
  ): Promise<SearchResult[]> {
    const { results, skipped } = this.rankVectors(queryEmbedding, options)
    warnSkippedOnce(skipped)
    return results
  }

  private rankVectors(
    queryEmbedding: Float32Array,
    options: SearchOptions,
  ): { results: SearchResult[]; skipped: Map<number, number> } {
    const { limit = 10, contentTypes, categories, since, until } = options

    let candidates = this.indexer.getAllWithEmbeddings()

    // Filter by content type if specified
    if (contentTypes && contentTypes.length > 0) {
      candidates = candidates.filter((m) => contentTypes.includes(m.contentType))
    }

    // Filter by category if specified
    if (categories && categories.length > 0) {
      candidates = candidates.filter((m) => categories.includes(m.category))
    }

    // Filter by time range if specified
    if (since !== undefined) {
      candidates = candidates.filter((m) => m.createdAt >= since)
    }
    if (until !== undefined) {
      candidates = candidates.filter((m) => m.createdAt <= until)
    }

    // Count of skipped vectors by their size
    const skipped = new Map<number, number>()
    const comparable: Array<{ memory: IndexedMemory; embedding: Float32Array }> = []
    for (const memory of candidates) {
      if (!memory.embedding) continue
      if (memory.embedding.length !== queryEmbedding.length) {
        const size = memory.embedding.length
        skipped.set(size, (skipped.get(size) ?? 0) + 1)
        continue
      }
      comparable.push({ memory, embedding: memory.embedding })
    }

    const results = comparable
      .map(({ memory, embedding }) => ({
        memory,
        score: cosineSimilarity(queryEmbedding, embedding),
        matchType: 'vector' as const,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)

    return { results, skipped }
  }

  /**
   * Search using text, embedding the query first
   */
  async searchSemantic(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    if (!this.embeddings) {
      // Fall back to FTS if no embeddings available
      return this.searchText(query, options)
    }

    const input: EmbeddingInput = { type: 'text', text: query }
    const queryEmbedding = await this.embeddings.embed(input)

    return this.searchVector(queryEmbedding, options)
  }

  /**
   * Hybrid search combining FTS, vector similarity, and composite recall signals.
   *
   * Inspired by Hexis's fast_recall: blends match quality (FTS + vector) with
   * temporal recency, memory importance, access frequency, and confidence.
   * This surfaces memories that are not just similar but also recent, trusted,
   * and frequently useful.
   */
  async searchHybrid(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const {
      limit = 10,
      ftsWeight = 0.3,
      vectorWeight = 0.7,
      categories,
      since,
      until,
      excludeKeyPrefixes = [],
    } = options
    // Excluded keys can crowd the candidate pool, so draw a wider one
    const pool = excludeKeyPrefixes.length > 0 ? limit * 4 : limit * 2

    // Get FTS results
    const ftsResults = await this.searchText(query, { limit: pool })
    const ftsScoreMap = new Map(ftsResults.map((r) => [r.memory.key, r.score]))

    // Get vector results if embeddings available.
    //
    // A configured-but-unreachable embedding service used to be strictly WORSE than no
    // embedding service at all: with none configured this method returns FTS results, but
    // when searchSemantic threw, the exception propagated out of searchHybrid and the caller
    // (memory retrieval) swallowed it into a warning and returned nothing -- discarding the
    // FTS results that had already succeeded on the line above. An agent whose embedding
    // server was down therefore lost its memory entirely and said so only in a debug-level
    // warning. Degrade to keyword search instead, and make the first failure loud.
    let vectorScoreMap = new Map<string, number>()
    if (this.embeddings) {
      try {
        const vectorResults = await this.searchSemantic(query, {
          limit: pool,
          categories,
          since,
          until,
        })
        vectorScoreMap = new Map(vectorResults.map((r) => [r.memory.key, r.score]))
        if (this.embedFailures > 0) {
          log.info('memory', `Semantic search recovered after ${this.embedFailures} failure(s)`)
          this.embedFailures = 0
        }
      } catch (error) {
        this.embedFailures++
        const msg = errorMessage(error)
        // First failure at error level: losing semantic recall changes what the agent can
        // remember, which is not a debug detail. Then stay quiet, and mark every 50th so a
        // long-running process still shows the problem in its logs.
        if (this.embedFailures === 1) {
          log.error(
            'memory',
            `Semantic search failed; falling back to keyword search only. Memory recall is degraded. ${msg}`,
          )
        } else if (this.embedFailures % 50 === 0) {
          log.warn(
            'memory',
            `Semantic search still failing (${this.embedFailures} in a row): ${msg}`,
          )
        }
      }
    }

    // Combine scores with composite recall
    const hasVector = vectorScoreMap.size > 0
    const allKeys = new Set([...ftsScoreMap.keys(), ...vectorScoreMap.keys()])
    const combined: SearchResult[] = []

    for (const key of allKeys) {
      if (excludeKeyPrefixes.some((prefix) => key.startsWith(prefix))) continue
      const ftsScore = ftsScoreMap.get(key) ?? 0
      const vectorScore = vectorScoreMap.get(key) ?? 0
      // Without vector results (no embeddings configured or degraded to keyword-only),
      // use the full FTS score so keyword hits aren't scaled down by ftsWeight alone.
      const matchQuality = hasVector ? ftsScore * ftsWeight + vectorScore * vectorWeight : ftsScore

      const memory = this.indexer.get(key)
      if (!memory) continue

      // Apply category/time filters to combined results (FTS doesn't filter these)
      if (categories && categories.length > 0 && !categories.includes(memory.category)) continue
      if (since !== undefined && memory.createdAt < since) continue
      if (until !== undefined && memory.createdAt > until) continue

      // Apply weighted composite scoring
      const score = compositeScore(matchQuality, memory, DEFAULT_RECALL_WEIGHTS)

      combined.push({
        memory,
        score,
        matchQuality,
        matchType: 'hybrid',
      })
    }

    return combined.sort((a, b) => b.score - a.score).slice(0, limit)
  }

  /**
   * Find memories similar to a given memory (by embedding)
   */
  async findSimilar(memoryKey: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const memory = this.indexer.get(memoryKey)
    if (!memory?.embedding) {
      throw new Error(`Memory "${memoryKey}" not found or has no embedding`)
    }

    // No size warning here: the source memory may itself be the old size, and then the
    // "mismatched" vectors are the current ones.
    const { results } = this.rankVectors(memory.embedding, {
      ...options,
      limit: (options.limit ?? 10) + 1, // Get one extra to filter self
    })

    // Filter out the source memory
    return results.filter((r) => r.memory.key !== memoryKey).slice(0, options.limit ?? 10)
  }
}

export function createMemorySearch(
  indexer: MemoryIndexer,
  embeddings?: EmbeddingProvider,
): MemorySearch {
  return new MemorySearch(indexer, embeddings)
}
