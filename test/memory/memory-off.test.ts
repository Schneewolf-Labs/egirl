/**
 * `[memory] enabled = false` turns the memory system off, not just quiet.
 *
 * Proactive retrieval, auto-extraction and [tools] memory could each be switched off, and
 * startup still opened memory.db and built the embeddings client. A roleplay bot serving
 * several people needs none of it to exist: one shared store leaked one user's facts to another.
 */

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentContext } from '../../src/agent/context'
import { AgentLoop } from '../../src/agent/loop'
import { injectRecalledMemory } from '../../src/agent/recall'
import { apiFeatures } from '../../src/api/introspection'
import { createMemory } from '../../src/bootstrap'
import { runMemory } from '../../src/commands/memory'
import type { RuntimeConfig } from '../../src/config'
import { checkEmbeddings } from '../../src/instances/preflight'
import { dependencyProbes } from '../../src/instances/startup-probe'
import type { ChatRequest, LLMProvider } from '../../src/providers/types'
import { createDefaultToolExecutor } from '../../src/tools'
import { log } from '../../src/util/logger'
import { makeConfig, stubResponse } from '../agent/helpers'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// Stands in for the embeddings service: counts every request it is sent.
let embeddingHits = 0
const embeddingServer = Bun.serve({
  port: 0,
  fetch() {
    embeddingHits++
    return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] })
  },
})
afterAll(() => embeddingServer.stop(true))

function memoryConfig(isEnabled: boolean): RuntimeConfig {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-memory-off-'))
  dirs.push(dir)
  const base = makeConfig(dir)
  return {
    ...base,
    local: {
      ...base.local,
      embeddings: {
        provider: 'llamacpp',
        endpoint: `http://localhost:${embeddingServer.port}`,
        model: 'embed-test',
        dimensions: 4,
        multimodal: false,
      },
    },
    memory: { ...base.memory, enabled: isEnabled },
    // Deliberately on: enabled = false has to win over it.
    tools: { ...base.tools, memory: true },
  } as RuntimeConfig
}

const MEMORY_TOOLS = [
  'memory_search',
  'memory_get',
  'memory_set',
  'memory_delete',
  'memory_list',
  'memory_recall',
  'working_memory',
]

describe('[memory] enabled = false', () => {
  test('creates no store, opens no memory.db, calls no embeddings, and says so once', async () => {
    const config = memoryConfig(false)
    const info = spyOn(log, 'info')
    try {
      embeddingHits = 0
      expect(createMemory(config)).toBeUndefined()
      expect(existsSync(join(config.workspace.path, 'memory.db'))).toBe(false)
      expect(embeddingHits).toBe(0)
      const lines = info.mock.calls.map((call) => String(call[1]))
      expect(lines).toContain('Memory: off ([memory] enabled = false)')
      expect(lines.some((line) => line.startsWith('Memory system initialized'))).toBe(false)
    } finally {
      info.mockRestore()
    }
  })

  test('the same config with memory on does open memory.db (the check above can fail)', () => {
    const config = memoryConfig(true)
    const memory = createMemory(config)
    expect(memory).toBeDefined()
    expect(existsSync(join(config.workspace.path, 'memory.db'))).toBe(true)
    memory?.close?.()
  })

  test('the embeddings service is neither preflighted nor probed at startup', async () => {
    const config = memoryConfig(false)
    embeddingHits = 0
    expect(await checkEmbeddings(config, 500)).toBeUndefined()
    expect(dependencyProbes(config).map((p) => p.name)).not.toContain('embeddings')
    expect(embeddingHits).toBe(0)
    expect(dependencyProbes(memoryConfig(true)).map((p) => p.name)).toContain('embeddings')
  })

  test('registers no memory tools, working_memory included, even with tools.memory = true', () => {
    const off = createDefaultToolExecutor(memoryConfig(false)).listTools()
    for (const name of MEMORY_TOOLS) expect(off).not.toContain(name)

    // Same config, memory on but the store failed: the explanatory stubs and working_memory.
    const on = createDefaultToolExecutor(memoryConfig(true)).listTools()
    expect(on).toContain('working_memory')
    expect(on).toContain('memory_search')
  })

  test('/info lists no memory feature', () => {
    expect(apiFeatures({ memory: undefined } as never)).not.toContain('memory')
  })

  test('recall with no store returns without injecting anything', async () => {
    const config = memoryConfig(false)
    // Worst case: a hand-built config that left retrieval on.
    config.memory.proactiveRetrieval = true
    const context = { messages: [] } as unknown as AgentContext
    await injectRecalledMemory({ userMessage: 'hi', context, memory: null, config })
    expect(context.messages).toHaveLength(0)
  })

  test('egirl memory reembed says memory is off instead of touching memory.db', async () => {
    const out: string[] = []
    const err = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      out.push(String(args[0]))
    })
    try {
      const config = memoryConfig(false)
      await runMemory(config, ['reembed'])
      expect(out.join('\n')).toContain('memory is off')
      expect(process.exitCode).toBe(1)
      expect(existsSync(join(config.workspace.path, 'memory.db'))).toBe(false)
    } finally {
      err.mockRestore()
      process.exitCode = 0
    }
  })

  test('a turn runs end to end: no memory tools offered, no recall, no extraction', async () => {
    const config = memoryConfig(false)
    // Even if retrieval and extraction were left on by hand, no store means neither runs.
    config.memory.proactiveRetrieval = true
    config.memory.autoExtract = true
    config.memory.extractionMinMessages = 1

    const offered: string[][] = []
    const localProvider: LLMProvider = {
      name: 'reply-stub',
      async chat(request: ChatRequest) {
        offered.push((request.tools ?? []).map((t) => t.name))
        return stubResponse({ content: 'hi there' })
      },
    }
    let auxCalls = 0
    const auxProvider: LLMProvider = {
      name: 'aux-stub',
      async chat() {
        auxCalls++
        return stubResponse({ content: '[]' })
      },
    }

    const agent = new AgentLoop({
      config,
      toolExecutor: createDefaultToolExecutor(config, createMemory(config)),
      sessionId: 'test:memory-off',
      localProvider,
      auxProvider,
      memory: createMemory(config),
    })
    embeddingHits = 0
    const first = await agent.run('hello, remember that my name is Ada')
    const second = await agent.run('what is my name?')
    await Bun.sleep(20)

    expect(first.content).toBe('hi there')
    expect(second.content).toBe('hi there')
    expect(offered.length).toBeGreaterThan(0)
    for (const names of offered) for (const name of MEMORY_TOOLS) expect(names).not.toContain(name)
    expect(agent.getContext().messages.some((m) => String(m.content).includes('Recalled'))).toBe(
      false,
    )
    expect(auxCalls).toBe(0)
    expect(embeddingHits).toBe(0)
    expect(existsSync(join(config.workspace.path, 'memory.db'))).toBe(false)
  })
})
