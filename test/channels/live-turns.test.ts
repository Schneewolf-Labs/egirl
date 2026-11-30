import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import { DISCORD_VERBOSITY } from '../../src/channels/discord-surface'
import { LiveTurns } from '../../src/channels/live-turns'
import { runTurn, type Surface } from '../../src/channels/spine'
import type { StatusSink } from '../../src/channels/status-line'
import type { Operator } from '../../src/operator/types'
import { makeVerbosityStore } from '../../src/session/verbosity'

const discordScope = () => ({ verbosity: makeVerbosityStore(DISCORD_VERBOSITY) })

/** An operator whose run stays open until the test lets it finish. */
function slowAgent(): {
  agent: Operator
  injected: string[]
  events: () => AgentEventHandler | undefined
  finish: (content?: string) => void
} {
  const injected: string[] = []
  let running = false
  let events: AgentEventHandler | undefined
  let resolve: (v: { content: string; provider: string }) => void = () => {}
  const agent = {
    run(_message: string, options?: { events?: AgentEventHandler }) {
      running = true
      events = options?.events
      return new Promise((r) => {
        resolve = (v) => {
          running = false
          r(v)
        }
      })
    },
    inject(message: string) {
      if (!running) return false
      injected.push(message)
      return true
    },
    isRunning: () => running,
  } as unknown as Operator
  return {
    agent,
    injected,
    events: () => events,
    finish: (content = 'done') => resolve({ content, provider: 'local' }),
  }
}

function surface(sent: string[], status?: StatusSink): Surface {
  return {
    channel: 'test',
    target: 'room',
    maxLength: 2000,
    format: 'markdown',
    send: async (chunk) => {
      sent.push(chunk)
    },
    ...(status && { status }),
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('LiveTurns through runTurn', () => {
  test('a message sent while the turn runs is injected into it', async () => {
    const live = new LiveTurns()
    const { agent, injected, finish } = slowAgent()
    const sent: string[] = []
    const turn = runTurn(agent, surface(sent), 'start', undefined, { liveTurns: live })
    await tick()
    expect(live.interject(agent, 'oh and also')).toBe(true)
    expect(injected).toEqual(['oh and also'])
    finish()
    await turn
    expect(sent).toEqual(['done'])
  })

  test('once the final reply is written the turn stops listening, and reopens if it works again', async () => {
    const live = new LiveTurns()
    const { agent, injected, events, finish } = slowAgent()
    const turn = runTurn(agent, surface([]), 'start', undefined, { liveTurns: live })
    await tick()
    events()?.onResponseComplete?.()
    expect(live.interject(agent, 'too late')).toBe(false)
    // The loop picked up an earlier interjection and called the model again.
    events()?.onModelTurn?.({} as never)
    expect(live.interject(agent, 'in time')).toBe(true)
    finish()
    await turn
    expect(live.interject(agent, 'after')).toBe(false)
    expect(injected).toEqual(['in time'])
  })

  test('an operator that cannot take a message mid-run refuses, so the caller queues it', async () => {
    const live = new LiveTurns()
    const { agent, finish } = slowAgent()
    ;(agent as unknown as { inject: () => boolean }).inject = () => false
    const turn = runTurn(agent, surface([]), 'start', undefined, { liveTurns: live })
    await tick()
    expect(live.interject(agent, 'hello?')).toBe(false)
    finish()
    await turn
  })

  test('a run admitted behind another starts closed', () => {
    const live = new LiveTurns()
    const { agent } = slowAgent()
    const first = live.track(agent)
    first.events.onResponseComplete?.()
    const second = live.track(agent)
    ;(agent as unknown as { run: (m: string) => void }).run('x')
    expect(live.interject(agent, 'which run?')).toBe(false)
    second.events.onModelTurn?.({} as never)
    expect(live.interject(agent, 'this one')).toBe(true)
    first.end()
    expect(live.interject(agent, 'still this one')).toBe(true)
    second.end()
  })
})

describe('status line through runTurn', () => {
  test('posted on a tool call, removed after the reply is delivered', async () => {
    const order: string[] = []
    const status: StatusSink = {
      post: async (text) => {
        order.push(`post:${text.split(' · ')[0]}`)
        return {
          edit: async () => {},
          remove: async () => {
            order.push('remove')
          },
        }
      },
    }
    const { agent, events, finish } = slowAgent()
    const sent: string[] = []
    const s = surface(sent, status)
    s.send = async (chunk) => {
      order.push(`send:${chunk}`)
    }
    const turn = runTurn(agent, s, 'go', undefined, discordScope())
    await tick()
    events()?.onToolCallStart?.([
      { id: '1', name: 'execute_command', arguments: { command: 'ls' } },
    ])
    finish('here')
    await turn
    expect(order).toEqual(['post:working… running a shell command', 'send:here', 'remove'])
  })

  test('a status sink that fails never breaks the turn', async () => {
    const status: StatusSink = {
      post: async () => {
        throw new Error('no perms')
      },
    }
    const { agent, events, finish } = slowAgent()
    const sent: string[] = []
    const turn = runTurn(agent, surface(sent, status), 'go', undefined, discordScope())
    await tick()
    events()?.onToolCallStart?.([{ id: '1', name: 'web_search', arguments: {} }])
    finish('fine')
    await turn
    expect(sent).toEqual(['fine'])
  })
})
