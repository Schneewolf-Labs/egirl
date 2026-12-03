/**
 * Reaction-only answers on Discord, through DiscordChannel's message handler with fake discord.js
 * messages: "haha" in her home channel gets 😂 and no message, and `react_only_replies = false`
 * takes the tool away.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentLoopOptions } from '../../src/agent/types'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import { PIN_TOOL_NAME } from '../../src/channels/pin-reply'
import { REACT_TOOL_NAME } from '../../src/channels/react-reply'
import { DEFAULT_REACTIONS } from '../../src/config/discord-reactions'
import type { Operator } from '../../src/operator/types'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Out {
  replies: string[]
  reactions: string[]
  offered: string[][]
}

/** Reacts 😂 when the tool is offered, then writes `content`. */
function fakeAgent(out: Out, content: string): Operator {
  return {
    async run(_message: string, options: AgentLoopOptions = {}) {
      out.offered.push([...(options.extraTools?.keys() ?? [])])
      await options.extraTools?.get(REACT_TOOL_NAME)?.execute({ emoji: '😂' }, '/tmp')
      return { content, provider: 'local' }
    },
    inject: () => false,
    isRunning: () => false,
  } as unknown as Operator
}

function fakeMessage(out: Out, content: string): unknown {
  return {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nick' },
    channel: {
      id: 'home',
      type: 0,
      name: 'home',
      send: async () => ({ edit: async () => {}, delete: async () => {} }),
      sendTyping: async () => {},
    },
    guild: {},
    content,
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async (emoji: string) => {
      out.reactions.push(emoji)
    },
    reply: async (payload: unknown) => {
      out.replies.push(
        typeof payload === 'string' ? payload : String((payload as { content?: string }).content),
      )
    },
  }
}

async function turn(config: Partial<DiscordConfig>, said: string, reply: string): Promise<Out> {
  const out: Out = { replies: [], reactions: [], offered: [] }
  const channel = new DiscordChannel(() => fakeAgent(out, reply), {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers: [],
    passiveChannels: ['home'],
    requireWake: false,
    batchWindowMs: 5,
    ...config,
  }) as unknown as { handleMessage(m: unknown): Promise<void> }
  await channel.handleMessage(fakeMessage(out, said))
  await wait(40)
  return out
}

const isDoneAck = (e: string): boolean => DEFAULT_REACTIONS.done.includes(e)

describe('reaction-only answers on Discord', () => {
  test('"haha" in her home channel gets a reaction and no message, and no done ack', async () => {
    const out = await turn({}, 'haha', '')
    expect(out.offered).toEqual([[REACT_TOOL_NAME, PIN_TOOL_NAME]])
    expect(out.reactions).toContain('😂')
    expect(out.reactions.some(isDoneAck)).toBe(false)
    expect(out.replies).toEqual([])
  })

  test('a question still gets a written reply', async () => {
    const out = await turn({}, 'did that work?', 'it did')
    expect(out.reactions).toContain('😂')
    expect(out.replies).toEqual(['it did'])
    expect(out.reactions.some(isDoneAck)).toBe(true)
  })

  test('react_only_replies = false: no tool, and a one-emoji reply stays a message', async () => {
    const out = await turn({ reactOnlyReplies: false }, 'haha', '😂')
    expect(out.offered).toEqual([[PIN_TOOL_NAME]])
    expect(out.replies).toEqual(['😂'])
    expect(out.reactions.some(isDoneAck)).toBe(true)
  })
})
