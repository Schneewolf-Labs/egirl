/**
 * Answering with only a reaction (src/channels/react-reply.ts) through the spine: a fake operator
 * calls the run's `react` tool the way any operator would (extraTools), then returns its text.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentLoopOptions } from '../../src/agent/types'
import {
  REACT_TOOL_NAME,
  startReactReply,
  UNANSWERED_QUESTION_NOTICE,
} from '../../src/channels/react-reply'
import { runTurn, type Surface } from '../../src/channels/spine'
import type { Operator } from '../../src/operator/types'
import { makeVerbosityStore } from '../../src/session/verbosity'

interface Seen {
  tools: string[][]
  toolOutputs: string[]
}

/** Calls react(emoji) for each of `reacts` (when offered), then replies `content` or throws. */
function fakeAgent(
  content: string,
  opts: { reacts?: string[]; fail?: string; streamed?: string; aborted?: boolean } = {},
): { agent: Operator; seen: Seen } {
  const seen: Seen = { tools: [], toolOutputs: [] }
  const agent = {
    async run(_message: string, options: AgentLoopOptions = {}) {
      seen.tools.push([...(options.extraTools?.keys() ?? [])])
      const react = options.extraTools?.get(REACT_TOOL_NAME)
      for (const emoji of opts.reacts ?? []) {
        if (!react) continue
        const result = await react.execute({ emoji }, '/tmp')
        seen.toolOutputs.push(result.output)
      }
      if (opts.streamed) {
        // Written before a tool call: streamed out when the call starts.
        options.events?.onToken?.(opts.streamed)
        options.events?.onToolCallStart?.([{ id: '1', name: 'web_search', arguments: {} }])
      }
      if (opts.fail) throw new Error(opts.fail)
      return { content, provider: 'local', ...(opts.aborted && { aborted: true }) }
    },
  } as unknown as Operator
  return { agent, seen }
}

interface Out {
  sent: string[]
  reacted: string[]
  acks: string[]
}

function fakeSurface(opts: { canReact?: boolean; rejectReact?: boolean; withAck?: boolean } = {}): {
  surface: Surface
  out: Out
} {
  const out: Out = { sent: [], reacted: [], acks: [] }
  const ack = (name: string) => async () => {
    out.acks.push(name)
  }
  const surface: Surface = {
    channel: 'test',
    target: 'room',
    maxLength: 2000,
    format: 'markdown',
    send: async (chunk) => {
      out.sent.push(chunk)
    },
    ...(opts.withAck !== false && {
      ack: {
        working: ack('working'),
        done: ack('done'),
        failed: ack('failed'),
        clear: ack('clear'),
      },
    }),
    ...(opts.canReact !== false && {
      react: async (emoji: string) => {
        if (opts.rejectReact) throw new Error('DiscordAPIError[50013]: Missing Permissions')
        out.reacted.push(emoji)
      },
    }),
  }
  return { surface, out }
}

describe('a turn answered with only a reaction', () => {
  test('sends no text and takes the working ack down without the done ack', async () => {
    const { agent, seen } = fakeAgent('', { reacts: ['😂'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'haha')
    expect(seen.tools).toEqual([[REACT_TOOL_NAME]])
    expect(out.reacted).toEqual(['😂'])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'clear'])
  })

  test('reacting and replying is an ordinary turn: text and the done ack', async () => {
    const { agent } = fakeAgent('glad it worked', { reacts: ['🙏'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'that fixed it, thanks')
    expect(out.reacted).toEqual(['🙏'])
    expect(out.sent).toEqual(['glad it worked'])
    expect(out.acks).toEqual(['working', 'done'])
  })

  test('a reply of exactly one emoji becomes a reaction', async () => {
    const { agent } = fakeAgent('  👍 ')
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'ok')
    expect(out.reacted).toEqual(['👍'])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'clear'])
  })

  test('an emoji reply that was already streamed out stays a message', async () => {
    const { agent } = fakeAgent('👍', { streamed: '👍' })
    const streamed: string[] = []
    const { surface, out } = fakeSurface()
    surface.stream = async (p) => {
      streamed.push(p)
    }
    await runTurn(agent, surface, 'ok', undefined, {
      verbosity: makeVerbosityStore({ tools: false }),
    })
    expect(streamed).toEqual(['👍'])
    expect(out.reacted).toEqual([])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'done'])
  })
})

describe('a question is never answered by a reaction alone', () => {
  test('the tool reacts, tells the model to reply, and the text still goes out', async () => {
    const { agent, seen } = fakeAgent('yes, tomorrow', { reacts: ['👍'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'are we still on?')
    expect(out.reacted).toEqual(['👍'])
    expect(seen.toolOutputs[0]).toContain('still write a reply')
    expect(out.sent).toEqual(['yes, tomorrow'])
    expect(out.acks).toEqual(['working', 'done'])
  })

  test('a reaction with no text on a question sends a notice and the failed ack', async () => {
    const { agent } = fakeAgent('', { reacts: ['👍'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'you there?')
    expect(out.reacted).toEqual(['👍'])
    expect(out.sent).toEqual([UNANSWERED_QUESTION_NOTICE])
    expect(out.acks).toEqual(['working', 'failed'])
  })

  test('with streaming on, a reaction and no text on a question still sends the notice', async () => {
    const { agent } = fakeAgent('', { reacts: ['👍'] })
    const streamed: string[] = []
    const { surface, out } = fakeSurface()
    surface.stream = async (p) => {
      streamed.push(p)
    }
    await runTurn(agent, surface, 'you there?', undefined, {
      verbosity: makeVerbosityStore({ tools: false }),
    })
    expect(streamed).toEqual([])
    expect(out.sent).toEqual([UNANSWERED_QUESTION_NOTICE])
    expect(out.acks).toEqual(['working', 'failed'])
  })

  test('a question answered in full by the stream gets no notice', async () => {
    const { agent } = fakeAgent('yes, here', { reacts: ['👍'], streamed: 'yes, here' })
    const streamed: string[] = []
    const { surface, out } = fakeSurface()
    surface.stream = async (p) => {
      streamed.push(p)
    }
    await runTurn(agent, surface, 'you there?', undefined, {
      verbosity: makeVerbosityStore({ tools: false }),
    })
    expect(streamed).toEqual(['yes, here'])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'done'])
  })

  test('a question whose turn the human stopped stays silent', async () => {
    const { agent } = fakeAgent('', { reacts: ['👍'], aborted: true })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'you there?')
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'done'])
  })

  test('a one-emoji reply to a question is sent as text, not turned into a reaction', async () => {
    const { agent } = fakeAgent('👍')
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'good?')
    expect(out.reacted).toEqual([])
    expect(out.sent).toEqual(['👍'])
  })

  test('scope.said overrides the question check when text wraps older history', async () => {
    const { agent } = fakeAgent('', { reacts: ['👀'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, '[history: did that work?]\n\n[Nina]: fyi all good', undefined, {
      said: 'fyi all good',
    })
    expect(out.reacted).toEqual(['👀'])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'clear'])
  })

  test('scope.allowQuestionReact lets a question settle as reaction-only', async () => {
    const { agent } = fakeAgent('', { reacts: ['👀'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'can Pico explain this?', undefined, {
      allowQuestionReact: true,
    })
    expect(out.reacted).toEqual(['👀'])
    expect(out.sent).toEqual([])
    expect(out.acks).toEqual(['working', 'clear'])
  })
})

describe('failures', () => {
  test('a failed turn still gets the failed ack and its error text', async () => {
    const { agent } = fakeAgent('', { reacts: ['😂'], fail: 'model went away' })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'haha')
    expect(out.sent).toEqual(['Error: model went away'])
    expect(out.acks).toEqual(['working', 'failed'])
  })

  test('an invalid emoji is sent as text instead of failing the turn', async () => {
    const { agent, seen } = fakeAgent('', { reacts: ['lol'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'haha')
    expect(seen.toolOutputs[0]).toContain('sent as text')
    expect(out.reacted).toEqual([])
    expect(out.sent).toEqual(['lol'])
    expect(out.acks).toEqual(['working', 'done'])
  })

  test('an invalid emoji next to a reply rides after it', async () => {
    const { agent } = fakeAgent('nice', { reacts: ['😂😂'] })
    const { surface, out } = fakeSurface()
    await runTurn(agent, surface, 'haha')
    expect(out.sent).toEqual(['nice\n\n😂😂'])
  })

  test('a reaction the transport rejects never fails the turn; the emoji goes out as text', async () => {
    const { agent } = fakeAgent('', { reacts: ['😂'] })
    const { surface, out } = fakeSurface({ rejectReact: true })
    await runTurn(agent, surface, 'haha')
    expect(out.sent).toEqual(['😂'])
    expect(out.acks).toEqual(['working', 'done'])
  })
})

describe('surfaces that cannot react', () => {
  test('are offered no react tool and keep sending a one-emoji reply as text', async () => {
    const { agent, seen } = fakeAgent('👍')
    const { surface, out } = fakeSurface({ canReact: false })
    await runTurn(agent, surface, 'ok')
    expect(seen.tools).toEqual([[]])
    expect(out.sent).toEqual(['👍'])
    expect(out.acks).toEqual(['working', 'done'])
  })
})

describe('startReactReply', () => {
  test('a missing emoji is a tool error, not a reaction', async () => {
    const reacted: string[] = []
    const reply = startReactReply(async (e) => {
      reacted.push(e)
    }, 'hi')
    const result = await reply.tools.get(REACT_TOOL_NAME)?.execute({}, '/tmp')
    expect(result?.success).toBe(false)
    expect(reacted).toEqual([])
    expect(await reply.settle('', '')).toEqual({
      text: '',
      isReactOnly: false,
      isUnansweredQuestion: false,
    })
  })

  test('accepts custom emoji', async () => {
    const reacted: string[] = []
    const reply = startReactReply(async (e) => {
      reacted.push(e)
    }, 'gg')
    await reply.tools.get(REACT_TOOL_NAME)?.execute({ emoji: '<:pog:123456789012345678>' }, '/tmp')
    expect(reacted).toEqual(['<:pog:123456789012345678>'])
    expect(await reply.settle('', '')).toEqual({
      text: '',
      isReactOnly: true,
      isUnansweredQuestion: false,
    })
  })

  test('the description says when to use it and when not to', () => {
    const description =
      startReactReply(async () => {}, '').tools.get(REACT_TOOL_NAME)?.definition.description ?? ''
    expect(description).toContain('laughter')
    expect(description).toContain('Not for questions')
  })
})
