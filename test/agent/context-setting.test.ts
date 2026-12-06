/**
 * `/context <size>`: the window as a runtime setting.
 *
 * The override is written to the shared config, so what matters is that every budget reads
 * it: the fitter trims to it, the status reports it, and every session of the process sees it.
 */

import { describe, expect, test } from 'bun:test'
import {
  applyContextLength,
  contextWindowInfo,
  describeContextSource,
  formatTokens,
  parseContextSize,
} from '../../src/agent/context-setting'
import {
  fitToContextWindow,
  minimumContextLength,
  promptBudget,
} from '../../src/agent/context-window'
import { AgentLoop } from '../../src/agent/loop'
import { computeContextStatus } from '../../src/agent/status'
import type { RuntimeConfig } from '../../src/config'
import type { ChatMessage, ChatRequest, LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

const K = 1024

function local(contextLength = 128 * K, extra: Partial<RuntimeConfig['local']> = {}) {
  return { contextLength, ...extra } as RuntimeConfig['local']
}

describe('parseContextSize', () => {
  test('presets and Nk are multiples of 1024', () => {
    expect(parseContextSize('64k')).toBe(64 * K)
    expect(parseContextSize('16K')).toBe(16 * K)
    expect(parseContextSize('128k')).toBe(128 * K)
    expect(parseContextSize('40k')).toBe(40 * K)
  })

  test('a plain number is a token count', () => {
    expect(parseContextSize('50000')).toBe(50000)
    expect(parseContextSize('50,000')).toBe(50000)
  })

  test('default goes back to config', () => {
    expect(parseContextSize('default')).toBe('default')
    expect(parseContextSize('DEFAULT')).toBe('default')
  })

  test('garbage is refused', () => {
    for (const bad of ['', 'big', '64m', '-1', '0', '0k', '1.5k', '64 k', 'k']) {
      expect(parseContextSize(bad)).toBeUndefined()
    }
  })

  test('formatTokens reads back what was typed', () => {
    expect(formatTokens(64 * K)).toBe('64k')
    expect(formatTokens(50000)).toBe('50,000')
  })
})

describe('applyContextLength', () => {
  test('an override keeps the config value beside it, and default restores it', () => {
    const l = local()
    const r = applyContextLength(l, 64 * K, 8 * K)
    expect(r.ok).toBe(true)
    expect(l.contextLength).toBe(64 * K)
    expect(contextWindowInfo(l)).toMatchObject({
      length: 64 * K,
      source: 'command',
      configured: 128 * K,
    })
    expect(describeContextSource(contextWindowInfo(l))).toBe('64k · set by /context; config 128k')

    applyContextLength(l, undefined, 8 * K)
    expect(l.contextLength).toBe(128 * K)
    expect(l.configuredContextLength).toBeUndefined()
    expect(describeContextSource(contextWindowInfo(l))).toBe('128k · config')
  })

  test('setting the config value is the same as default', () => {
    const l = local()
    applyContextLength(l, 32 * K, 8 * K)
    applyContextLength(l, 128 * K, 8 * K)
    expect(contextWindowInfo(l).source).toBe('config')
  })

  test('below the floor is refused with the minimum, and nothing changes', () => {
    const l = local()
    expect(applyContextLength(l, 16 * K, 23 * K)).toEqual({
      ok: false,
      reason: 'floor',
      minimum: 23 * K,
    })
    expect(l.contextLength).toBe(128 * K)
  })

  test("above the server's slot is refused with the maximum", () => {
    const l = local(64 * K, { serverContextLength: 64 * K })
    expect(applyContextLength(l, 96 * K, 8 * K)).toEqual({
      ok: false,
      reason: 'ceiling',
      maximum: 64 * K,
    })
    expect(applyContextLength(l, 64 * K, 8 * K).ok).toBe(true)
  })

  test('a hosted endpoint has no known cap', () => {
    const l = local(128 * K, { isHosted: true })
    expect(applyContextLength(l, 512 * K, 8 * K).ok).toBe(true)
    expect(contextWindowInfo(l).isHosted).toBe(true)
  })
})

describe('the budget reads the override', () => {
  const history: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${i} ${'x'.repeat(1400)}`,
  }))

  test('a smaller window trims what the configured one kept', async () => {
    const config = { local: local(32 * K) } as RuntimeConfig
    const roomy = await fitToContextWindow('sys', history, [], config.local)
    expect(roomy.wasTrimmed).toBe(false)

    applyContextLength(config.local, 8 * K, 4 * K)
    const tight = await fitToContextWindow('sys', history, [], config.local)
    expect(tight.wasTrimmed).toBe(true)
    expect(tight.messages.length).toBeLessThan(history.length)
  })

  test('minimumContextLength covers the fixed prompt, reserve and margin', async () => {
    const system = 'y'.repeat(35_000) // ~10k tokens
    const min = await minimumContextLength(system, [])
    expect(min % K).toBe(0)
    expect(promptBudget(min)).toBeGreaterThan(10_000)
    // One 1k step smaller no longer leaves the history room.
    expect(promptBudget(min - K) - 10_004).toBeLessThan(1024)
  })

  test('contextStatus reports the override and where it came from', async () => {
    const config = { local: local(128 * K) } as RuntimeConfig
    const tokenizer = { countTokens: async (t: string) => Math.ceil(t.length / 4) }
    const context = { systemPrompt: 'sys', sessionId: 's', messages: [] } as unknown as Parameters<
      typeof computeContextStatus
    >[2]
    const before = await computeContextStatus(config, tokenizer, context)
    expect(before).toMatchObject({ contextLength: 128 * K, contextSource: 'config' })
    expect(before.configuredContextLength).toBeUndefined()

    applyContextLength(config.local, 64 * K, 4 * K)
    const after = await computeContextStatus(config, tokenizer, context)
    expect(after).toMatchObject({
      contextLength: 64 * K,
      contextSource: 'command',
      configuredContextLength: 128 * K,
    })
  })
})

describe('AgentLoop.setContextLength', () => {
  function loop(config: RuntimeConfig, provider: LLMProvider, id: string): AgentLoop {
    return new AgentLoop({
      config,
      toolExecutor: makeExecutorWithNoop(),
      localProvider: provider,
      sessionId: id,
    })
  }

  test('every session sharing the config sees it, and the next turn is sent trimmed', async () => {
    const config = makeConfig(makeWorkspace())
    const sent: number[] = []
    const provider: LLMProvider = {
      name: 'stub',
      async chat(req: ChatRequest) {
        sent.push(req.messages.length)
        return stubResponse({ content: 'ok' })
      },
    }
    const a = loop(config, provider, 'test:ctx-a')
    const b = loop(config, provider, 'test:ctx-b')
    for (let i = 0; i < 30; i++) {
      a.getContext().messages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i} ${'z'.repeat(1400)}`,
      })
    }

    await a.run('first')
    const untrimmed = sent.at(-1) ?? 0

    const change = await b.setContextLength(8 * K)
    expect(change.ok).toBe(true)
    expect(a.contextWindow()).toMatchObject({ length: 8 * K, source: 'command' })
    expect((await a.contextStatus()).contextLength).toBe(8 * K)

    await a.run('second')
    expect(sent.at(-1) ?? 0).toBeLessThan(untrimmed)

    await a.setContextLength(undefined)
    expect(b.contextWindow()).toMatchObject({ length: 32768, source: 'config' })
  })

  test('the floor is what this session actually sends', async () => {
    const config = makeConfig(makeWorkspace())
    const provider: LLMProvider = { name: 'stub', chat: async () => stubResponse() }
    const change = await loop(config, provider, 'test:ctx-floor').setContextLength(1000)
    expect(change).toMatchObject({ ok: false, reason: 'floor' })
    if (!change.ok && change.reason === 'floor') expect(change.minimum).toBeGreaterThan(3000)
    expect(config.local.contextLength).toBe(32768)
  })
})
