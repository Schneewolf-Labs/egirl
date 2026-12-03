import { describe, expect, test } from 'bun:test'
import { discordPins, pinFailure } from '../../src/channels/discord-pins'
import { PIN_TOOL_NAME, type PinSink, startPinReply } from '../../src/channels/pin-reply'
import { startReplyStream } from '../../src/channels/reply-stream'

function fakeSink(): { sink: PinSink; pinned: string[]; posted: string[] } {
  const pinned: string[] = []
  const posted: string[] = []
  return {
    pinned,
    posted,
    sink: {
      trigger: async () => void pinned.push('trigger'),
      count: () => posted.length,
      posted: async (mark) => {
        const text = posted[mark]
        if (text === undefined) throw new Error('no message was sent')
        pinned.push(text)
      },
    },
  }
}

const run = (pins: ReturnType<typeof startPinReply>, args: Record<string, unknown>) =>
  pins.tools.get(PIN_TOOL_NAME)?.execute(args, '/')

describe('startPinReply', () => {
  test('an unknown target is refused', async () => {
    const pins = startPinReply(fakeSink().sink)
    expect((await run(pins, { target: 'channel' }))?.success).toBe(false)
  })

  test('"message" twice pins once', async () => {
    const { sink, pinned } = fakeSink()
    const pins = startPinReply(sink)
    await run(pins, { target: 'message' })
    const again = await run(pins, { target: 'message' })
    expect(again?.output).toContain('already pinned')
    expect(pinned).toEqual(['trigger'])
  })

  test('without pin("reply") the reply is not pinned', async () => {
    const { sink, pinned, posted } = fakeSink()
    const pins = startPinReply(sink)
    pins.delivering()
    posted.push('the reply')
    await pins.settle(true, undefined)
    expect(pinned).toEqual([])
  })

  test('the reply is the first message posted after delivering()', async () => {
    const { sink, pinned, posted } = fakeSink()
    const pins = startPinReply(sink)
    posted.push('an earlier message')
    await run(pins, {})
    pins.delivering()
    posted.push('part one', 'part two')
    await pins.settle(true, undefined)
    expect(pinned).toEqual(['part one'])
  })

  test('no reply (a reaction alone, a stop): nothing pinned', async () => {
    const { sink, pinned, posted } = fakeSink()
    const pins = startPinReply(sink)
    await run(pins, {})
    pins.delivering()
    posted.push('a notice')
    await pins.settle(false, undefined)
    expect(pinned).toEqual([])
  })
})

describe('ReplyStream.replyStart', () => {
  test('the final reply begins in the first send of the last step', async () => {
    const sent: string[] = []
    const stream = startReplyStream({ send: async (p) => void sent.push(p), minChars: 1 })
    stream.events.onToken?.('checking…')
    stream.events.onToolCallStart?.([])
    stream.events.onToken?.('Plan B.\n\nBecause.\n\n')
    await stream.idle()
    expect(await stream.finish('Plan B.\n\nBecause.')).toBe('Because.')
    expect(sent).toEqual(['checking…', 'Plan B.'])
    expect(stream.replyStart()).toBe(1)
  })

  test('nothing streamed: the reply begins in what finish() returns', async () => {
    const stream = startReplyStream({ send: async () => {} })
    expect(await stream.finish('all of it')).toBe('all of it')
    expect(stream.replyStart()).toBeUndefined()
  })
})

describe('discordPins', () => {
  test('a refused pin rejects with the reason', async () => {
    const message = {
      pin: async () => {
        throw Object.assign(new Error('x'), { code: 30003 })
      },
    }
    await expect(discordPins(message, []).trigger()).rejects.toThrow('pin limit')
    await expect(discordPins(message, []).posted(0)).rejects.toThrow('no message was sent')
  })

  test('pinFailure names deleted messages and falls back to the error text', () => {
    expect(pinFailure({ code: 10008 })).toBe('the message was deleted')
    expect(pinFailure(new Error('socket hang up'))).toBe('socket hang up')
  })
})
