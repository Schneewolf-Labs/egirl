import { afterEach, describe, expect, test } from 'bun:test'
import { resetSessionEvents, type SessionEvent, subscribe } from '../../src/agent/session-events'
import { isNoReply, NO_FINAL_RESPONSE, turnLimitPlaceholder } from '../../src/agent/turn-limit'
import { HostedSession } from '../../src/operator/hosted'
import type { Operator } from '../../src/operator/types'
import type { LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

/**
 * A hosted operator stopped at its turn cap says so on the bus, as the local loop does: run
 * history and supervisors read `run_end`, and a turn-limit stop must not look like a finished run.
 * Issue #349.
 */

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

function makeHostedSession(): HostedSession {
  const owner = {
    interrupt: () => false,
    inject: () => false,
  } as unknown as Operator
  return new HostedSession(
    {
      config: makeConfig(makeWorkspace()),
      toolExecutor: makeExecutorWithNoop(),
      sessionId: 'task:abc',
      localProvider: silentProvider,
    },
    owner,
    'codex',
    128_000,
    'step',
  )
}

function runEnds(): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = []
  subscribe('task:abc', (e: SessionEvent) => {
    if (e.t === 'run_end') seen.push(e.v as unknown as Record<string, unknown>)
  })
  return seen
}

afterEach(() => resetSessionEvents())

describe('hosted operator at its turn cap', () => {
  test('no reply: the stand-in is the content and run_end carries turn_limit_reached', async () => {
    const seen = runEnds()
    const res = await makeHostedSession().run('go', {}, async () => ({
      content: '',
      turns: 7,
      usage: { input_tokens: 1, output_tokens: 1 },
      turnLimitReached: true,
    }))
    expect(res.turnLimitReached).toBe(true)
    expect(res.content).toMatch(/^\(Stopped at the \d+-turn limit before writing a reply\.\)$/)
    expect(isNoReply(res.content)).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.turn_limit_reached).toBe(true)
  })

  test('with a reply written: the reply stands, and run_end still carries the flag', async () => {
    const seen = runEnds()
    const res = await makeHostedSession().run('go', {}, async () => ({
      content: 'checked three of five',
      turns: 7,
      usage: { input_tokens: 1, output_tokens: 1 },
      turnLimitReached: true,
    }))
    expect(res.content).toBe('checked three of five')
    expect(isNoReply(res.content)).toBe(false)
    expect(seen[0]?.turn_limit_reached).toBe(true)
  })
})

describe('isNoReply', () => {
  test('the stand-ins and nothing are no reply; anything written is one', () => {
    expect(isNoReply('')).toBe(true)
    expect(isNoReply('  \n')).toBe(true)
    expect(isNoReply(turnLimitPlaceholder(15))).toBe(true)
    expect(isNoReply(`${turnLimitPlaceholder(15)}\n\n![img](images/a.png)`)).toBe(true)
    expect(isNoReply(NO_FINAL_RESPONSE)).toBe(true)
    expect(isNoReply('(Stopped at the 30-tool-call limit before writing a reply.)')).toBe(true)
    expect(isNoReply('I ran out of steps before finishing. Done: A and B.')).toBe(false)
  })
})
