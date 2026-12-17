/**
 * A halt stops what is running in the process, not just what would start next: every agent run
 * in flight is interrupted, including one halted from another process on the same workspace,
 * and a run that starts while halted is interrupted as it starts.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop } from '../../src/agent/loop'
import { isRunning, resetSessionEvents } from '../../src/agent/session-events'
import { enforceHalt } from '../../src/halt/enforce'
import { createHaltSwitch, type HaltSwitch } from '../../src/halt/state'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

/** Streams a token every 20 ms and never finishes on its own: it ends only when aborted. */
function slowStreamingProvider(): LLMProvider & { tokens: number } {
  const p = {
    name: 'stub',
    tokens: 0,
    chat(req: ChatRequest): Promise<ChatResponse> {
      return new Promise((_, reject) => {
        const timer = setInterval(() => {
          p.tokens++
          req.onToken?.('tok ')
        }, 20)
        const stop = () => {
          clearInterval(timer)
          reject(new Error('aborted'))
        }
        if (req.signal?.aborted) return stop()
        req.signal?.addEventListener('abort', stop, { once: true })
      })
    },
  }
  return p
}

function agent(provider: LLMProvider, sessionId: string): AgentLoop {
  return new AgentLoop({
    config: makeConfig(makeWorkspace()),
    toolExecutor: makeExecutorWithNoop(),
    localProvider: provider,
    sessionId,
  })
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  resetSessionEvents()
})

function haltSwitch(dbPath: string, pollMs = 20): HaltSwitch {
  const h = createHaltSwitch({ dbPath, pollMs })
  cleanups.push(() => h.close())
  return h
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await Bun.sleep(10)
  }
}

describe('enforceHalt', () => {
  test('a halt aborts a run that is streaming', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'egirl-halt-')), 'halt.db')
    const halt = haltSwitch(db)
    cleanups.push(enforceHalt(halt))
    const provider = slowStreamingProvider()
    const loop = agent(provider, 'discord:channel:1')

    const run = loop.run('write me an essay')
    await until(() => isRunning('discord:channel:1') && provider.tokens >= 2)
    halt.halt({ by: 'discord:42', reason: 'test' })
    const result = await run

    expect(result.aborted).toBe(true)
    expect(loop.isRunning()).toBe(false)
    const tokensAtEnd = provider.tokens
    await Bun.sleep(60)
    expect(provider.tokens).toBe(tokensAtEnd)
  })

  test('a halt set by another process on the workspace aborts runs here within a poll', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'egirl-halt-')), 'halt.db')
    const here = haltSwitch(db, 20)
    const elsewhere = haltSwitch(db)
    cleanups.push(enforceHalt(here))
    const provider = slowStreamingProvider()
    const loop = agent(provider, 'task:abc')

    const run = loop.run('long job')
    await until(() => provider.tokens >= 1)
    const haltedAt = Date.now()
    elsewhere.halt({ by: 'api' })
    const result = await run

    expect(result.aborted).toBe(true)
    expect(Date.now() - haltedAt).toBeLessThan(1000)
  })

  test('a run that starts while halted is interrupted as it starts', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'egirl-halt-')), 'halt.db')
    const halt = haltSwitch(db)
    halt.halt({ by: 'cli' })
    cleanups.push(enforceHalt(halt))
    const provider = slowStreamingProvider()

    const result = await agent(provider, 'api:default').run('queued before the halt')

    expect(result.aborted).toBe(true)
    expect(provider.tokens).toBe(0)
  })

  test('after resume, runs go through', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'egirl-halt-')), 'halt.db')
    const halt = haltSwitch(db)
    halt.halt({ by: 'cli' })
    cleanups.push(enforceHalt(halt))
    halt.resume({ by: 'cli' })
    const loop = new AgentLoop({
      config: makeConfig(makeWorkspace()),
      toolExecutor: makeExecutorWithNoop(),
      localProvider: {
        name: 'stub',
        chat: async () => ({ content: 'hello', usage: { input_tokens: 1, output_tokens: 1 } }),
      },
      sessionId: 'api:default',
    })
    const result = await loop.run('hi')
    expect(result.aborted).toBeFalsy()
    expect(result.content).toBe('hello')
  })
})
