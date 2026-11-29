import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runAutoExtraction } from '../../src/agent/background'
import { MemoryManager } from '../../src/memory/index'
import { resetSkippedWarning } from '../../src/memory/search'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { log } from '../../src/util/logger'
import { FakeEmbeddings } from './fake-embeddings'

/**
 * After a switch from a 2048-dim to a 768-dim embedding model, the stored vectors are the old
 * size. Comparing them used to throw `Vector dimension mismatch`; in the duplicate check before
 * storing an auto-extracted memory that throw dropped the memory, on every extraction.
 */

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-dim-'))
  resetSkippedWarning()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function seedOld(): Promise<void> {
  const old = new MemoryManager({ workspaceDir: dir, embeddings: new FakeEmbeddings(2048) })
  await old.set('editor', 'the user edits code in helix with tabs')
  await old.set('pet', 'the user has a cat called Miso')
  old.close()
}

function current(): MemoryManager {
  return new MemoryManager({ workspaceDir: dir, embeddings: new FakeEmbeddings(768) })
}

function extractingProvider(json: string): LLMProvider {
  return {
    name: 'mock',
    async chat(_req: ChatRequest): Promise<ChatResponse> {
      return { content: json, usage: { input_tokens: 0, output_tokens: 0 }, model: 'mock' }
    },
  }
}

describe('after an embedding dimension change', () => {
  test('the duplicate check treats old-size vectors as not comparable instead of throwing', async () => {
    await seedOld()
    const memory = current()
    await expect(memory.checkDuplicate('the user edits code in helix with tabs')).resolves.toBe(
      undefined,
    )
    memory.close()
  })

  test('still finds a duplicate among vectors of the current size', async () => {
    await seedOld()
    const memory = current()
    await memory.set('lang', 'the user writes TypeScript')
    expect(await memory.checkDuplicate('the user writes TypeScript')).toBe('lang')
    memory.close()
  })

  test('auto-extraction stores the memory, with a vector of the new size', async () => {
    await seedOld()
    const memory = current()
    const warn = spyOn(log, 'warn')
    try {
      runAutoExtraction({
        messages: [
          {
            role: 'user',
            content: 'I switched my editor from helix to zed last week, by the way.',
          },
          { role: 'assistant', content: 'Noted, zed it is from now on for your editing work.' },
        ],
        provider: extractingProvider(
          JSON.stringify([
            { key: 'editor_now', value: 'The user now uses zed', category: 'preference' },
          ]),
        ),
        memory,
        sessionId: 's1',
        minMessages: 1,
        maxExtractions: 5,
      })
      for (let i = 0; i < 100 && !memory.get('auto/editor_now'); i++) await Bun.sleep(10)

      expect(memory.get('auto/editor_now')?.value).toBe('The user now uses zed')
      const failed = warn.mock.calls.filter((c) => String(c[1]).includes('Failed to store'))
      expect(failed).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
    const hits = await memory.searchSemantic('zed', 10)
    expect(hits.some((h) => h.memory.key === 'auto/editor_now')).toBe(true)
    memory.close()
  })

  test('recall skips old-size vectors and still finds those memories by keyword', async () => {
    await seedOld()
    const memory = current()
    await memory.set('lang', 'the user writes TypeScript')

    const vector = await memory.searchSemantic('cat Miso', 10)
    expect(vector.map((r) => r.memory.key)).toEqual(['lang'])

    const hybrid = await memory.searchHybrid('Miso', 10)
    expect(hybrid.map((r) => r.memory.key)).toContain('pet')
    memory.close()
  })

  test('warns once per process with the count, the old size and the re-embed command', async () => {
    await seedOld()
    const memory = current()
    const warn = spyOn(log, 'warn')
    try {
      await memory.searchHybrid('helix', 10)
      await memory.searchHybrid('Miso', 10)
      await memory.checkDuplicate('anything at all')
      const lines = warn.mock.calls.map((c) => String(c[1])).filter((m) => m.includes('-dim'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('2 memories have 2048-dim embeddings from a previous model')
      expect(lines[0]).toContain("they're matched by keyword only. Re-embed: egirl memory reembed")
    } finally {
      warn.mockRestore()
    }
    memory.close()
  })
})
