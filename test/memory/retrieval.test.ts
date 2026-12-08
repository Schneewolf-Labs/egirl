import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createMemoryManager, type MemoryManager } from '../../src/memory'
import { isTrivialPrompt, retrieveForContext } from '../../src/memory/retrieval'
import type { SearchResult } from '../../src/memory/search'
import { CONTINUE_PROMPT } from '../../src/session/commands'

/** Create a fake MemoryManager with canned search results */
function mockMemory(results: SearchResult[]): MemoryManager {
  return {
    searchHybrid: async (_query: string, _limit?: number) => results,
  } as unknown as MemoryManager
}

function makeResult(
  key: string,
  value: string,
  score: number,
  matchQuality?: number,
): SearchResult {
  return {
    memory: {
      id: 1,
      key,
      value,
      contentType: 'text',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    score,
    ...(matchQuality !== undefined && { matchQuality }),
    matchType: 'hybrid',
  }
}

describe('retrieveForContext', () => {
  test('returns undefined when no results match threshold', async () => {
    const memory = mockMemory([makeResult('low-score', 'not relevant', 0.1)])

    const result = await retrieveForContext('test query', memory, {
      scoreThreshold: 0.35,
      maxResults: 5,
      maxTokensBudget: 2000,
    })

    expect(result).toBeUndefined()
  })

  test('returns formatted context for relevant memories', async () => {
    const memory = mockMemory([
      makeResult('project-goal', 'Build a local-first AI agent', 0.8),
      makeResult('user-name', 'Alice', 0.6),
    ])

    const result = await retrieveForContext('what is the project?', memory)

    expect(result).toBeDefined()
    expect(result).toContain('[Recalled memories')
    expect(result).toContain('project-goal')
    expect(result).toContain('Build a local-first AI agent')
    expect(result).toContain('user-name')
    expect(result).toContain('Alice')
  })

  test('respects score threshold', async () => {
    const memory = mockMemory([
      makeResult('high', 'important', 0.9),
      makeResult('medium', 'okay', 0.4),
      makeResult('low', 'irrelevant', 0.1),
    ])

    const result = await retrieveForContext('query', memory, {
      scoreThreshold: 0.5,
      maxResults: 10,
      maxTokensBudget: 2000,
    })

    expect(result).toBeDefined()
    expect(result).toContain('high')
    expect(result).not.toContain('medium')
    expect(result).not.toContain('low')
  })

  test('respects token budget', async () => {
    const longValue = 'x'.repeat(250)
    const memory = mockMemory([
      makeResult('first', longValue, 0.9),
      makeResult('second', longValue, 0.8),
      makeResult('third', longValue, 0.7),
    ])

    const result = await retrieveForContext('query', memory, {
      scoreThreshold: 0.3,
      maxResults: 10,
      maxTokensBudget: 500,
    })

    expect(result).toBeDefined()
    // Budget is 500 chars — first entry is ~260 chars, second would exceed
    expect(result).toContain('first')
    // Third should be cut off by budget
    expect(result).not.toContain('third')
  })

  test('returns undefined for very short queries', async () => {
    const memory = mockMemory([makeResult('whatever', 'content', 0.9)])

    const result = await retrieveForContext('hi', memory)
    expect(result).toBeUndefined()
  })

  test('returns undefined when search returns empty', async () => {
    const memory = mockMemory([])

    const result = await retrieveForContext('some query', memory)
    expect(result).toBeUndefined()
  })

  test('handles search errors gracefully', async () => {
    const memory = {
      searchHybrid: async () => {
        throw new Error('connection refused')
      },
    } as unknown as MemoryManager

    const result = await retrieveForContext('test query', memory)
    expect(result).toBeUndefined()
  })

  test('truncates long memory values in output', async () => {
    const longValue = 'a'.repeat(500)
    const memory = mockMemory([makeResult('long-mem', longValue, 0.9)])

    const result = await retrieveForContext('query', memory)

    expect(result).toBeDefined()
    expect(result).toContain('...')
    // Value should be capped at 300 chars + "..."
    expect(result?.length).toBeLessThan(500)
  })
})

/** A fake MemoryManager that counts searchHybrid calls and always has a relevant hit. */
function countingMemory(): { memory: MemoryManager; calls: () => number } {
  let n = 0
  const memory = {
    searchHybrid: async () => {
      n++
      return [makeResult('heartbeat/last-run', 'Heartbeat completed with no findings.', 0.9)]
    },
  } as unknown as MemoryManager
  return { memory, calls: () => n }
}

describe('isTrivialPrompt', () => {
  test.each([
    'hey juno',
    'hi Kira!',
    'yo yo',
    'hey hey',
    'morning juno',
    'thanks juno',
    'ok cool',
    'ty!',
    'thanks!',
  ])('%p is trivial', (text) => {
    expect(isTrivialPrompt(text)).toBe(true)
  })

  test.each([
    'hey juno, what does the heartbeat check?',
    'hi, can you check CI',
    "yo what's the status of PR 252",
    'thanks, now fix the tests',
    'ok but why',
    'ok, but what about the header?',
  ])('%p is not trivial', (text) => {
    expect(isTrivialPrompt(text)).toBe(false)
  })
})

describe('retrieveForContext trivial gate', () => {
  test.each([
    'hey juno',
    'hi Kira!',
    'yo yo',
    'hey hey',
    'morning juno',
    'thanks juno',
    'ok cool',
    'ty!',
  ])('%p does not search', async (text) => {
    const { memory, calls } = countingMemory()
    expect(await retrieveForContext(text, memory)).toBeUndefined()
    expect(calls()).toBe(0)
  })

  test.each([
    'hey juno, what does the heartbeat check?',
    'hi, can you check CI',
    "yo what's the status of PR 252",
    'thanks, now fix the tests',
    'ok but why',
    'ok, but what about the header?',
  ])('%p searches', async (text) => {
    const { memory, calls } = countingMemory()
    expect(await retrieveForContext(text, memory)).toContain('heartbeat/last-run')
    expect(calls()).toBe(1)
  })
})

describe('retrieveForContext on a harness-generated turn', () => {
  test('the continuation prompt marked as a harness turn does not search', async () => {
    const { memory, calls } = countingMemory()
    const result = await retrieveForContext(CONTINUE_PROMPT, memory, {}, { isHarnessTurn: true })
    expect(result).toBeUndefined()
    expect(calls()).toBe(0)
  })

  test('the same text typed by the user still searches: the mark, not the text, gates it', async () => {
    const { memory, calls } = countingMemory()
    expect(await retrieveForContext(CONTINUE_PROMPT, memory)).toBeDefined()
    expect(calls()).toBe(1)
  })
})

describe('retrieveForContext and daily-log chunks', () => {
  test('never returns log: entries even when they score highest', async () => {
    const memory = mockMemory([
      makeResult(
        'log:2026-11-28:0',
        '[2026-11-28T08:00:00.000Z] SET sourdough [fact]: fed...',
        0.95,
      ),
      makeResult('sourdough', 'starter fed at 9am', 0.6),
    ])

    const result = await retrieveForContext('when was the sourdough fed?', memory)

    expect(result).toContain('[sourdough]')
    expect(result).not.toContain('log:')
  })

  test('a store full of matching log chunks still yields the real memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'retrieval-logs-'))
    const memory = createMemoryManager({ workspaceDir: dir })
    try {
      for (let i = 0; i < 10; i++) {
        await memory.set(
          `log:2026-11-2${i % 10}:0`,
          `[2026-11-20T08:00:00.000Z] SET sourdough [fact]: sourdough starter sourdough ${i}...`,
          { category: 'conversation', source: 'conversation', skipDailyLog: true },
        )
      }
      await memory.set('sourdough', 'sourdough starter fed at 9am', { category: 'fact' })

      const result = await retrieveForContext('sourdough starter', memory, {
        maxResults: 1,
        scoreThreshold: 0,
        minMatchQuality: 0,
      })

      expect(result).toContain('[sourdough]')
      expect(result).not.toContain('log:')
      expect(
        (await memory.searchHybrid('sourdough starter', 20)).map((r) => r.memory.key),
      ).toContain('log:2026-11-20:0')
    } finally {
      memory.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('retrieveForContext match-quality gate and access tracking', () => {
  test('drops high-composite memories whose raw matchQuality is below minMatchQuality', async () => {
    // Models an unrelated memory inflated by recency/importance/access_count:
    // high composite score (0.45 >= 0.35), low matchQuality (0.20 < 0.25).
    const memory = mockMemory([
      makeResult('auto/stale_noise', 'unrelated old project note', 0.45, 0.2),
      makeResult('auto/real_match', 'actual relevant fact', 0.55, 0.42),
    ])

    const result = await retrieveForContext('unrelated question', memory, {
      scoreThreshold: 0.35,
      minMatchQuality: 0.25,
    })

    expect(result).toBeDefined()
    expect(result).toContain('auto/real_match')
    expect(result).not.toContain('auto/stale_noise')
  })

  test('respects custom minMatchQuality threshold', async () => {
    const memory = mockMemory([makeResult('auto/borderline', 'borderline hit', 0.5, 0.35)])

    expect(
      await retrieveForContext('some question', memory, {
        scoreThreshold: 0.35,
        minMatchQuality: 0.4,
      }),
    ).toBeUndefined()

    expect(
      await retrieveForContext('some question', memory, {
        scoreThreshold: 0.35,
        minMatchQuality: 0.3,
      }),
    ).toContain('auto/borderline')
  })

  test('only increments access_count for memories that clear thresholds and fit the budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'retrieval-access-'))
    // Deterministic 2-dim vectors: query [1, 0] matches `relevant` (1.0) and `budget_cut` (0.98)
    // strongly, and `noise` (0.3) weakly (matchQuality = 0.7 * 0.3 = 0.21 < 0.25).
    const vecs: Record<string, Float32Array> = {
      'relevant memory text': new Float32Array([1, 0]),
      'second relevant memory': new Float32Array([0.98, 0.2]),
      'unrelated background note': new Float32Array([0.3, 0.9539]),
      'query about relevant': new Float32Array([1, 0]),
    }
    const embeddings = {
      name: 'stub',
      dimensions: 2,
      supportsImages: false,
      async embed(input: { type: 'text'; text: string }) {
        return vecs[input.text] ?? new Float32Array([0, 1])
      },
      async embedBatch(inputs: Array<{ type: 'text'; text: string }>) {
        return Promise.all(inputs.map((i) => this.embed(i)))
      },
    }
    const memory = createMemoryManager({
      workspaceDir: dir,
      embeddings: embeddings as unknown as import('../../src/memory').EmbeddingProvider,
      embeddingDimensions: 2,
    })
    try {
      await memory.set('auto/relevant', 'relevant memory text', { source: 'auto' })
      await memory.set('auto/budget_cut', 'second relevant memory', { source: 'auto' })
      await memory.set('auto/noise', 'unrelated background note', { source: 'auto' })

      // Budget fits only the first entry (~50 chars), cutting off auto/budget_cut;
      // auto/noise is rejected by minMatchQuality (0.21 < 0.25).
      const recalled = await retrieveForContext('query about relevant', memory, {
        scoreThreshold: 0.35,
        minMatchQuality: 0.25,
        maxResults: 5,
        maxTokensBudget: 65,
      })

      expect(recalled).toContain('auto/relevant')
      expect(recalled).not.toContain('auto/budget_cut')
      expect(recalled).not.toContain('auto/noise')

      // Re-open raw indexer to inspect accessCount directly
      const { MemoryIndexer } = await import('../../src/memory/indexer')
      const inspector = new MemoryIndexer(join(dir, 'memory.db'), 2)
      try {
        expect(inspector.get('auto/relevant')?.accessCount).toBe(1)
        expect(inspector.get('auto/budget_cut')?.accessCount).toBe(0)
        expect(inspector.get('auto/noise')?.accessCount).toBe(0)
      } finally {
        inspector.close()
      }
    } finally {
      memory.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
