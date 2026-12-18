/**
 * /drain [reason] and /drain cancel: allowed users only, like /halt; who asked is recorded, and
 * /status shows a drain in force.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import { buildApplicationCommands, callerFor } from '../../src/channels/discord-commands'
import { createHaltSwitch, type HaltSwitch } from '../../src/halt/state'
import { handleCommand } from '../../src/session/commands'

const agent = {
  getThinking: () => ({ level: 'off', source: 'config' }),
  isRunning: () => false,
  async contextStatus() {
    return { sessionId: 'discord:channel:1', contextLength: 32768, managedBy: 'claude' }
  },
} as unknown as AgentLoop

const discord = { allowedUsers: ['42', '*'], ownerUsers: [] as string[] }

let halt: HaltSwitch
afterEach(() => halt?.close())

describe('/drain', () => {
  test('is registered as a Discord slash command', () => {
    expect(buildApplicationCommands([]).map((c) => c.name)).toContain('drain')
  })

  test('an allowed user drains and cancels; who and why are recorded; /status shows it', async () => {
    halt = createHaltSwitch()
    const scope = { agent, halt, caller: callerFor('42', discord), surface: 'discord' }

    const r = await handleCommand('/drain new build', scope)
    expect(r.message).toContain('draining')
    expect(halt.drain.state()).toMatchObject({
      active: true,
      by: 'discord:42',
      reason: 'new build',
    })
    expect((await handleCommand('/status', scope)).message).toContain('draining')

    const c = await handleCommand('/drain cancel', scope)
    expect(c.message).toContain('cancelled')
    expect(halt.drain.state()).toMatchObject({ active: false, outcome: 'cancelled' })
    expect((await handleCommand('/status', scope)).message).not.toContain('draining')
  })

  test('a user not on the allow list cannot drain or cancel one', async () => {
    halt = createHaltSwitch()
    const stranger = { agent, halt, caller: callerFor('99', discord), surface: 'discord' }
    expect((await handleCommand('/drain', stranger)).message).toContain('🔒')
    expect(halt.drain.state().generation).toBe(0)

    halt.drain.request({ by: 'api' })
    expect((await handleCommand('/drain cancel', stranger)).message).toContain('🔒')
    expect(halt.drain.state().active).toBe(true)
  })

  test('the terminal (no caller) is the owner', async () => {
    halt = createHaltSwitch()
    await handleCommand('/drain', { agent, halt, surface: 'cli' })
    expect(halt.drain.state()).toMatchObject({ active: true, by: 'cli' })
  })
})
