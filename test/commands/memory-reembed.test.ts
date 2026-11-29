import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { checkStoredVectors } from '../../src/commands/doctor'
import { runMemory } from '../../src/commands/memory'
import type { RuntimeConfig } from '../../src/config'
import { MemoryIndexer } from '../../src/memory/indexer'
import { readVectorStats } from '../../src/memory/reembed'
import { DownEmbeddings, FakeEmbeddings } from '../memory/fake-embeddings'

let dir: string
let out: string[]
let spies: Array<ReturnType<typeof spyOn>>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-reembed-cmd-'))
  out = []
  const capture = (...args: unknown[]) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colour codes
    out.push(String(args[0] ?? '').replace(/\x1b\[[0-9;]*m/g, ''))
  }
  spies = [
    spyOn(console, 'log').mockImplementation(capture),
    spyOn(console, 'error').mockImplementation(capture),
  ]
})

afterEach(() => {
  for (const spy of spies) spy.mockRestore()
  process.exitCode = 0
  rmSync(dir, { recursive: true, force: true })
})

function config(dimensions: number | undefined): RuntimeConfig {
  return {
    workspace: { path: dir },
    local: {
      embeddings:
        dimensions === undefined
          ? undefined
          : {
              provider: 'llamacpp',
              endpoint: 'http://127.0.0.1:1',
              model: 'nomic',
              dimensions,
              multimodal: false,
            },
    },
  } as unknown as RuntimeConfig
}

function seed(old: number, missing: number, fresh = 0): void {
  const indexer = new MemoryIndexer(join(dir, 'memory.db'))
  for (let i = 0; i < old; i++) {
    indexer.set(`old/${i}`, `old ${i}`, { embedding: new Float32Array(2048) })
  }
  for (let i = 0; i < missing; i++) indexer.set(`none/${i}`, `none ${i}`)
  for (let i = 0; i < fresh; i++) {
    indexer.set(`fresh/${i}`, `fresh ${i}`, { embedding: new Float32Array(768) })
  }
  indexer.close()
}

describe('doctor stored vectors', () => {
  test('counts vectors of another size and memories with none', () => {
    seed(312, 4, 10)
    const result = checkStoredVectors(config(768))
    expect(result).toEqual({
      label: 'embeddings stored vectors',
      level: 'warn',
      message: '312 at 2048 dims, 4 with no embedding, config says 768 — run egirl memory reembed',
    })
  })

  test('ok when every vector matches', () => {
    seed(0, 0, 3)
    expect(checkStoredVectors(config(768))).toMatchObject({ level: 'ok', message: '3 at 768 dims' })
  })

  test('says nothing without embeddings configured or without a memory.db', () => {
    seed(3, 3)
    expect(checkStoredVectors(config(undefined))).toBeUndefined()
    rmSync(join(dir, 'memory.db'))
    expect(checkStoredVectors(config(768))).toBeUndefined()
  })
})

describe('egirl memory reembed', () => {
  test('re-embeds and reports progress', async () => {
    seed(40, 5)
    await runMemory(config(768), ['reembed'], new FakeEmbeddings(768))
    expect(out).toContain('stored: 40 at 2048 dims, 5 with no embedding')
    expect(out).toContain('  → 32/45')
    expect(out).toContain('done 45 re-embedded')
    expect(readVectorStats(join(dir, 'memory.db'))?.bySize.get(768)).toBe(45)
    expect(process.exitCode).toBe(0)
  })

  test('does nothing when embeddings are not configured', async () => {
    seed(2, 0)
    await runMemory(config(undefined), ['reembed'], new FakeEmbeddings(768))
    expect(out.join('\n')).toContain('no [local.embeddings] configured')
    expect(readVectorStats(join(dir, 'memory.db'))?.bySize.get(2048)).toBe(2)
    expect(process.exitCode).toBe(1)
  })

  test('does nothing when the service is down', async () => {
    seed(2, 1)
    await runMemory(config(768), ['reembed'], new DownEmbeddings(768))
    expect(out.join('\n')).toContain('stopped after 0: connect ECONNREFUSED')
    const stats = readVectorStats(join(dir, 'memory.db'))
    expect(stats?.bySize.get(2048)).toBe(2)
    expect(stats?.missing).toBe(1)
    expect(process.exitCode).toBe(1)
  })
})
