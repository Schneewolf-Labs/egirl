import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createMemoryManager, type MemoryManager } from '../../src/memory'
import { dailyLogDate } from '../../src/memory/files'
import { chunkDailyLog, indexDailyLogs } from '../../src/memory/log-indexer'
import { createMemoryTools } from '../../src/tools/builtin/memory'

describe('chunkDailyLog', () => {
  test('returns empty array for empty content', () => {
    expect(chunkDailyLog('2026-02-16', '')).toEqual([])
    expect(chunkDailyLog('2026-02-16', '  \n  ')).toEqual([])
  })

  test('chunks a single log entry', () => {
    const content = '[2026-02-16T10:00:00.000Z] SET mykey [general]: some value...'
    const chunks = chunkDailyLog('2026-02-16', content)

    expect(chunks).toHaveLength(1)
    expect(chunks[0].date).toBe('2026-02-16')
    expect(chunks[0].firstTimestamp).toBe('2026-02-16T10:00:00.000Z')
    expect(chunks[0].content).toContain('SET mykey')
  })

  test('groups multiple entries into one chunk when under limit', () => {
    const lines = [
      '[2026-02-16T10:00:00.000Z] SET key1 [general]: value one',
      '[2026-02-16T10:01:00.000Z] SET key2 [fact]: value two',
      '[2026-02-16T10:02:00.000Z] SET key3 [decision]: value three',
    ]
    const chunks = chunkDailyLog('2026-02-16', lines.join('\n'))

    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toContain('key1')
    expect(chunks[0].content).toContain('key3')
    expect(chunks[0].firstTimestamp).toBe('2026-02-16T10:00:00.000Z')
  })

  test('splits into multiple chunks when exceeding size limit', () => {
    // Create entries that exceed 1500 chars total
    const lines: string[] = []
    for (let i = 0; i < 30; i++) {
      lines.push(
        `[2026-02-16T10:${String(i).padStart(2, '0')}:00.000Z] SET key${i} [general]: ${'x'.repeat(80)}`,
      )
    }
    const chunks = chunkDailyLog('2026-02-16', lines.join('\n'))

    expect(chunks.length).toBeGreaterThan(1)
    // Each chunk should have content
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeGreaterThan(0)
      expect(chunk.date).toBe('2026-02-16')
    }
  })

  test('uses date as fallback timestamp when entries lack timestamps', () => {
    const content = 'some log line without a timestamp'
    const chunks = chunkDailyLog('2026-02-16', content)

    expect(chunks).toHaveLength(1)
    expect(chunks[0].firstTimestamp).toBe('2026-02-16')
  })

  test('drops entries recording a write of a log chunk, with their echoed preview lines', () => {
    const content = [
      '[2026-11-28T08:00:00.000Z] SET log:2026-11-27:0 [conversation]: [2026-11-27T08:14:00.000Z] SET extractor_model_comparison [fact]: qwen beat',
      '[2026-11-27T08:15:00.000Z] SET other [general]: tru...',
      '[2026-11-28T08:00:01.000Z] SET log:2026-11-27:1 [conversation]: more...',
      '[2026-11-28T09:00:00.000Z] SET sourdough [fact]: starter fed at 9am...',
    ].join('\n')
    const chunks = chunkDailyLog('2026-11-28', content)

    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toBe(
      '[2026-11-28T09:00:00.000Z] SET sourdough [fact]: starter fed at 9am...',
    )
    expect(chunks[0].firstTimestamp).toBe('2026-11-28T09:00:00.000Z')
  })

  test('a log of nothing but log-chunk writes produces no chunks', () => {
    const content = '[2026-11-28T08:00:00.000Z] SET log:2026-11-27:0 [conversation]: x...'
    expect(chunkDailyLog('2026-11-28', content)).toEqual([])
  })
})

const DAY_MS = 86_400_000

describe('indexDailyLogs', () => {
  let dir: string
  let logDir: string
  let memory: MemoryManager

  const writeLog = (date: string, lines: string[]): void => {
    writeFileSync(join(logDir, `${date}.md`), lines.map((l) => `\n${l}`).join(''))
  }
  const logFiles = (): string[] => readdirSync(logDir).sort()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'log-indexer-'))
    logDir = join(dir, 'logs')
    mkdirSync(logDir, { recursive: true })
    memory = createMemoryManager({ workspaceDir: dir })
  })

  afterEach(() => {
    memory.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('indexing a day writes nothing to the daily log', async () => {
    writeLog('2026-11-28', ['[2026-11-28T10:00:00.000Z] SET sourdough [fact]: fed at 9...'])
    const before = readFileSync(join(logDir, '2026-11-28.md'), 'utf-8')

    const result = await indexDailyLogs(memory, memory.getFiles(), {
      now: new Date('2026-11-29T12:00:00.000Z'),
    })

    expect(result.indexed).toBe(1)
    expect(memory.get('log:2026-11-28:0')?.value).toContain('SET sourdough')
    expect(logFiles()).toEqual(['2026-11-28.md'])
    expect(readFileSync(join(logDir, '2026-11-28.md'), 'utf-8')).toBe(before)
  })

  test('today is not indexed and yesterday is', async () => {
    writeLog('2026-11-28', ['[2026-11-28T10:00:00.000Z] SET a [fact]: yesterday...'])
    writeLog('2026-11-29', ['[2026-11-29T10:00:00.000Z] SET b [fact]: today so far...'])

    await indexDailyLogs(memory, memory.getFiles(), { now: new Date('2026-11-29T23:59:00.000Z') })

    expect(memory.get('log:2026-11-28:0')).not.toBeNull()
    expect(memory.get('log:2026-11-29:0')).toBeNull()
  })

  test("after an index run, the next day's log has no SET log: lines", async () => {
    const now = Date.now()
    const yesterday = dailyLogDate(new Date(now - DAY_MS))
    const today = dailyLogDate(new Date(now))
    writeLog(yesterday, [`[${yesterday}T10:00:00.000Z] SET a [fact]: yesterday's fact...`])

    // Day 1: index yesterday, then a real write lands in today's log
    await indexDailyLogs(memory, memory.getFiles(), { now: new Date(now) })
    expect(memory.get(`log:${yesterday}:0`)).not.toBeNull()
    await memory.set('sourdough', 'starter fed at 9am', { category: 'fact' })

    const todayLog = readFileSync(join(logDir, `${today}.md`), 'utf-8')
    expect(todayLog).toContain('SET sourdough')
    expect(todayLog).not.toContain('SET log:')

    // Day 2: today's log is complete and gets indexed, without logging itself
    await indexDailyLogs(memory, memory.getFiles(), { now: new Date(now + DAY_MS) })
    const chunk = memory.get(`log:${today}:0`)?.value ?? ''
    expect(chunk).toContain('SET sourdough')
    expect(chunk).not.toContain('SET log:')
    expect(readFileSync(join(logDir, `${today}.md`), 'utf-8')).toBe(todayLog)
  })

  test('set() never daily-logs a log-chunk key', async () => {
    await memory.set('log:2026-11-28:0', 'chunk', { source: 'conversation' })
    await memory.set('quiet', 'value', { skipDailyLog: true })
    expect(logFiles()).toEqual([])
  })

  test('pure-recursion log memories are deleted at index time and mixed ones are kept', async () => {
    const opts = { category: 'conversation', source: 'conversation' } as const
    await memory.set(
      'log:2026-11-21:0',
      [
        '[2026-11-21T08:00:00.000Z] SET log:2026-11-20:0 [conversation]: [2026-11-20T07:00:00.000Z] SET x',
        '[2026-11-20T07:01:00.000Z] SET y [general]: tru...',
        '[2026-11-21T08:00:01.000Z] SET log:2026-11-20:1 [conversation]: more...',
      ].join('\n'),
      opts,
    )
    await memory.set(
      'log:2026-11-22:0',
      [
        '[2026-11-22T08:00:00.000Z] SET log:2026-11-21:0 [conversation]: recursion...',
        '[2026-11-22T09:00:00.000Z] SET sourdough [fact]: fed at 9...',
      ].join('\n'),
      opts,
    )
    await memory.set('sourdough', 'starter fed at 9am', { category: 'fact' })

    await indexDailyLogs(memory, memory.getFiles(), { now: new Date('2026-11-30T12:00:00.000Z') })

    expect(memory.get('log:2026-11-21:0')).toBeNull()
    expect(memory.get('log:2026-11-22:0')).not.toBeNull()
    expect(memory.get('sourdough')).not.toBeNull()
  })

  test('a purged date with its log on disk is re-indexed clean', async () => {
    writeLog('2026-11-22', [
      '[2026-11-22T08:00:00.000Z] SET log:2026-11-21:0 [conversation]: recursion...',
      '[2026-11-22T09:00:00.000Z] SET sourdough [fact]: fed at 9...',
    ])
    await memory.set(
      'log:2026-11-22:0',
      '[2026-11-22T08:00:00.000Z] SET log:2026-11-21:0 [conversation]: recursion...',
      { category: 'conversation', source: 'conversation' },
    )
    await memory.set(
      'log:2026-11-22:1',
      '[2026-11-22T09:00:00.000Z] SET sourdough [fact]: fed at 9...',
      { category: 'conversation', source: 'conversation' },
    )

    await indexDailyLogs(memory, memory.getFiles(), { now: new Date('2026-11-30T12:00:00.000Z') })

    expect(memory.get('log:2026-11-22:0')?.value).toBe(
      '[2026-11-22T09:00:00.000Z] SET sourdough [fact]: fed at 9...',
    )
    expect(memory.get('log:2026-11-22:1')).toBeNull()
  })

  test('memory_search still finds log: entries', async () => {
    writeLog('2026-11-28', ['[2026-11-28T10:00:00.000Z] SET bread [fact]: sourdough starter...'])
    await indexDailyLogs(memory, memory.getFiles(), { now: new Date('2026-11-29T12:00:00.000Z') })

    const { memorySearchTool } = createMemoryTools(memory)
    const result = await memorySearchTool.execute({ query: 'sourdough' }, dir)

    expect(result.success).toBe(true)
    expect(result.output).toContain('log:2026-11-28:0')
  })
})
