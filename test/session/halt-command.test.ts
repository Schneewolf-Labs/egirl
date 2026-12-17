/**
 * /halt and /resume on chat: allowed users only, recorded by who pulled it, and once halted a
 * message reaches no model. The principal is told it is halted; anyone else hears nothing.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import { buildApplicationCommands, callerFor } from '../../src/channels/discord-commands'
import { runTurn, type Surface } from '../../src/channels/spine'
import { createHaltSwitch, type HaltSwitch } from '../../src/halt/state'
import { handleCommand } from '../../src/session/commands'

function fakeAgent(): { agent: AgentLoop; prompts: string[] } {
  const prompts: string[] = []
  const agent = {
    getThinking: () => ({ level: 'off', source: 'config' }),
    isRunning: () => false,
    async contextStatus() {
      return { sessionId: 'discord:channel:1', contextLength: 32768, managedBy: 'claude' }
    },
    async run(message: string) {
      prompts.push(message)
      return { content: 'a reply', provider: 'local' }
    },
  } as unknown as AgentLoop
  return { agent, prompts }
}

function surface(): { surface: Surface; sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    surface: {
      channel: 'discord',
      target: 'c1',
      maxLength: 2000,
      format: 'markdown',
      send: async (chunk) => {
        sent.push(chunk)
      },
    },
  }
}

// The Discord config shape callerFor reads: 42 is listed, the rest only reach her through "*".
const discord = { allowedUsers: ['42', '*'], ownerUsers: [] as string[] }

let halt: HaltSwitch
afterEach(() => halt?.close())

describe('/halt and /resume', () => {
  test('are registered as Discord slash commands', () => {
    const names = buildApplicationCommands([]).map((c) => c.name)
    expect(names).toContain('halt')
    expect(names).toContain('resume')
  })

  test('an allowed user halts and resumes; who and why are recorded', async () => {
    halt = createHaltSwitch()
    const { agent } = fakeAgent()
    const scope = { agent, halt, caller: callerFor('42', discord), surface: 'discord' }

    const r = await handleCommand('/halt spending too much', scope)
    expect(r.message).toContain('halted')
    expect(halt.state()).toMatchObject({
      halted: true,
      by: 'discord:42',
      reason: 'spending too much',
    })

    const status = await handleCommand('/status', scope)
    expect(status.message).toContain('halted')
    expect(status.message).toContain('spending too much')

    await handleCommand('/resume', scope)
    expect(halt.isHalted()).toBe(false)
  })

  test('a user not on the allow list cannot halt or resume', async () => {
    halt = createHaltSwitch()
    const { agent } = fakeAgent()
    const stranger = { agent, halt, caller: callerFor('99', discord), surface: 'discord' }

    const r = await handleCommand('/halt', stranger)
    expect(r.message).toContain('🔒')
    expect(halt.isHalted()).toBe(false)

    halt.halt({ by: 'discord:42' })
    await handleCommand('/resume', stranger)
    expect(halt.isHalted()).toBe(true)
  })

  test('the terminal (no caller) is the owner', async () => {
    halt = createHaltSwitch()
    const { agent } = fakeAgent()
    await handleCommand('/halt', { agent, halt, surface: 'cli' })
    expect(halt.state()).toMatchObject({ halted: true, by: 'cli' })
  })
})

describe('a chat message while halted', () => {
  test('runs nothing and tells the principal, once per message', async () => {
    halt = createHaltSwitch()
    halt.halt({ by: 'api', reason: 'maintenance' })
    const { agent, prompts } = fakeAgent()
    const { surface: s, sent } = surface()

    await runTurn(agent, s, 'hey, are you there?', undefined, {
      caller: callerFor('42', discord),
      halt,
    })

    expect(prompts).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('halted')
    expect(sent[0]).toContain('maintenance')
  })

  test('stays silent to everyone else', async () => {
    halt = createHaltSwitch()
    halt.halt({ by: 'api' })
    const { agent, prompts } = fakeAgent()
    const { surface: s, sent } = surface()

    await runTurn(agent, s, 'hello', undefined, { caller: callerFor('99', discord), halt })

    expect(prompts).toEqual([])
    expect(sent).toEqual([])
  })

  test('a command that expands into a turn is held too; /resume and /status still answer', async () => {
    halt = createHaltSwitch()
    halt.halt({ by: 'api' })
    const { agent, prompts } = fakeAgent()
    const { surface: s, sent } = surface()
    const scope = { caller: callerFor('42', discord), halt }

    await runTurn(agent, s, '/continue', undefined, scope)
    expect(prompts).toEqual([])

    await runTurn(agent, s, '/status', undefined, scope)
    expect(sent.at(-1)).toContain('halted')

    await runTurn(agent, s, '/resume', undefined, scope)
    expect(halt.isHalted()).toBe(false)

    await runTurn(agent, s, 'back to work', undefined, scope)
    expect(prompts).toEqual(['back to work'])
  })
})
