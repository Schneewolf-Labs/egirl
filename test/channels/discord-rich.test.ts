/**
 * The rich Discord surface, through fakes for the discord.js objects it touches: the Stop button
 * on the status line, Show work on a reply that used tools, long code blocks as files, cards as
 * plain messages, and questions with buttons (askChoice) whose presses answer the broker.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import {
  type ButtonPress,
  type ButtonRow,
  formatWork,
  handleButton,
  parseButtonId,
  WorkLog,
} from '../../src/channels/discord-buttons'
import {
  ATTACH_MIN_LINES,
  extractAttachments,
  plainCardText,
  replyPayloads,
} from '../../src/channels/discord-reply'
import { discordStatusSink } from '../../src/channels/discord-surface'
import type { Operator } from '../../src/operator/types'
import { ReplyBroker } from '../../src/report/broker'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Payload {
  content?: string
  components?: ButtonRow[]
  files?: Array<{ name: string; attachment: Buffer }>
}

const asPayload = (p: unknown): Payload => (typeof p === 'string' ? { content: p } : (p as Payload))
const buttonIds = (p: Payload): string[] =>
  (p.components ?? []).flatMap((row) => row.components.map((c) => c.custom_id))

interface Press {
  press: ButtonPress
  replies: Array<{ content: string; ephemeral: boolean }>
  updates: Array<{ content?: string; components: ButtonRow[] }>
  deferred: number
}

function fakePress(customId: string, userId = 'u1', content = 'question'): Press {
  const out: Press = { replies: [], updates: [], deferred: 0 } as unknown as Press
  out.press = {
    customId,
    user: { id: userId, username: userId, displayName: userId === 'u1' ? 'Nick' : userId },
    message: { content },
    reply: async (o) => out.replies.push(o),
    update: async (o) => out.updates.push(o),
    deferUpdate: async () => {
      out.deferred++
    },
  }
  return out
}

/** A run that uses one tool, then waits until finish() or interrupt(). */
function fakeAgent() {
  let resolve: (r: { content: string; provider: string; aborted?: boolean }) => void = () => {}
  let running = false
  const state = { interrupted: 0 }
  const agent = {
    run(message: string, options?: { events?: AgentEventHandler }) {
      running = true
      options?.events?.onToolCallStart?.([
        { id: '1', name: 'execute_command', arguments: { command: 'ls -la' } },
      ])
      return new Promise((r) => {
        resolve = (v) => {
          running = false
          r(v)
        }
      })
    },
    interrupt() {
      if (!running) return false
      state.interrupted++
      resolve({ content: '', provider: 'local', aborted: true })
      return true
    },
    inject: () => false,
    isRunning: () => running,
  } as unknown as Operator
  return { agent, state, finish: (content: string) => resolve({ content, provider: 'local' }) }
}

interface Posted {
  payload: Payload
  edits: Payload[]
  deleted: boolean
}

function discordWith(agent: Operator, broker?: ReplyBroker) {
  const config: DiscordConfig = {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers: ['boss'],
    passiveChannels: [],
    batchWindowMs: 10,
  }
  const channel = new DiscordChannel(() => agent, config, undefined, broker)
  const posted: Posted[] = []
  const replies: Payload[] = []
  const send = async (p: unknown) => {
    const entry: Posted = { payload: asPayload(p), edits: [], deleted: false }
    posted.push(entry)
    return {
      edit: async (e: unknown) => {
        entry.edits.push(asPayload(e))
      },
      delete: async () => {
        entry.deleted = true
      },
    }
  }
  const textChannel = {
    id: 'dm-chan',
    type: 1,
    isTextBased: () => true,
    send,
    sendTyping: async () => {},
  }
  const message = {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nick' },
    channel: textChannel,
    guild: null,
    content: 'do the thing',
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async () => {},
    reply: async (p: unknown) => {
      replies.push(asPayload(p))
    },
  }
  const internals = channel as unknown as {
    handleMessage(m: unknown): Promise<void>
    handlePress(i: unknown): Promise<void>
    ready: boolean
    client: unknown
  }
  internals.ready = true
  internals.client = { channels: { fetch: async () => textChannel }, user: { id: 'bot' } }
  const press = async (customId: string, userId = 'u1') => {
    const p = fakePress(customId, userId)
    await internals.handlePress(p.press)
    return p
  }
  return { channel, internals, posted, replies, message, press }
}

describe('Stop on the status line', () => {
  test('interrupts the turn, edits the status to stopped and keeps it', async () => {
    const fake = fakeAgent()
    const d = discordWith(fake.agent)
    await d.internals.handleMessage(d.message)
    await wait(5)
    const status = d.posted[0]
    expect(status?.payload.content).toContain('working…')
    const stopId = buttonIds(status?.payload ?? {})[0] ?? ''
    expect(parseButtonId(stopId)?.kind).toBe('stop')

    const p = await d.press(stopId)
    await wait(5)
    expect(fake.state.interrupted).toBe(1)
    expect(p.deferred).toBe(1)
    expect(status?.edits.at(-1)).toEqual({ content: '⏹️ Stopped by Nick', components: [] })
    expect(status?.deleted).toBe(false)
    // Stopped with nothing written: no "(empty response)".
    expect(d.replies).toEqual([])
  })

  test('only allowed users may stop; a finished turn says so', async () => {
    const fake = fakeAgent()
    const d = discordWith(fake.agent)
    await d.internals.handleMessage(d.message)
    await wait(5)
    const stopId = buttonIds(d.posted[0]?.payload ?? {})[0] ?? ''
    const stranger = await d.press(stopId, 'stranger')
    expect(stranger.replies[0]).toEqual({
      content: "That one's not yours to press.",
      ephemeral: true,
    })
    expect(fake.state.interrupted).toBe(0)

    fake.finish('done')
    await wait(5)
    expect(d.posted[0]?.deleted).toBe(true)
    const late = await d.press(stopId)
    expect(late.replies[0]?.content).toBe('That turn already finished.')
  })

  test('halt waits for an edit in flight, then wins', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const status = discordStatusSink(
      {
        send: async () => ({
          edit: async (p: unknown) => {
            const text = typeof p === 'string' ? p : String((p as Payload).content)
            if (text === 'slow') await new Promise<void>((r) => (release = r))
            order.push(text)
          },
          delete: async () => {
            order.push('deleted')
          },
        }),
      },
      'abc',
    )
    const message = await status.sink.post('working…')
    const slow = message.edit('slow')
    await wait(1) // the edit is on its way to Discord
    const halted = status.halt('⏹️ Stopped by Nick')
    await wait(1)
    expect(order).toEqual([])
    release()
    await Promise.all([slow, halted])
    await message.edit('working… later')
    await message.remove()
    expect(order).toEqual(['slow', '⏹️ Stopped by Nick'])
  })
})

describe('Show work', () => {
  test('a reply after tools carries the button; a press shows the trace privately', async () => {
    const fake = fakeAgent()
    const d = discordWith(fake.agent)
    await d.internals.handleMessage(d.message)
    await wait(5)
    fake.finish('all done')
    await wait(5)
    const reply = d.replies[0]
    expect(reply?.content).toBe('all done')
    const workId = buttonIds(reply ?? {})[0] ?? ''
    expect(parseButtonId(workId)?.kind).toBe('work')

    const p = await d.press(workId)
    expect(p.replies[0]?.ephemeral).toBe(true)
    expect(p.replies[0]?.content).toContain('💻 Shell: "ls -la"')
  })

  test('a reply without tools has no button', async () => {
    const payloads = await replyPayloads('hi', {
      maxLength: 2000,
      images: async (chunk) => ({ content: chunk, files: [] }),
    })
    expect(payloads).toEqual([{ content: 'hi' }])
  })

  test('a chunk emptied by the image strip is skipped; Show work moves to the last sent', async () => {
    const text = `${'words '.repeat(300)}\n\n${'x'.repeat(1900)}`
    const payloads = await replyPayloads(text, {
      maxLength: 2000,
      workId: 'w1',
      // The second chunk stands in for one that was only a made-up image.
      images: async (chunk) => ({ content: chunk.startsWith('x') ? '' : chunk, files: [] }),
    })
    expect(payloads).toHaveLength(1)
    expect(payloads[0]?.content).toContain('words')
    expect(buttonIds(payloads[0] ?? {})).toEqual(['egirl:work:w1'])
  })

  test('a reply that was only a made-up image yields nothing to send', async () => {
    const payloads = await replyPayloads('![selfie](images/fake.webp)', {
      maxLength: 2000,
      images: async () => ({ content: '', files: [] }),
    })
    expect(payloads).toEqual([])
  })

  test('only the last turns are kept; an older button is too old', async () => {
    const work = new WorkLog(2)
    const first = work.add('c', ['a'])
    work.add('c', ['b'])
    work.add('c', ['c'])
    const p = fakePress(`egirl:work:${first}`)
    await handleButton(p.press, { canPress: () => true, stops: new Map(), work })
    expect(p.replies[0]).toEqual({ content: "That's too old to show.", ephemeral: true })
  })

  test('a long trace is clipped to one message', () => {
    const text = formatWork(Array.from({ length: 400 }, (_, i) => `💻 Shell: "step ${i}"`))
    expect(text.length).toBeLessThanOrEqual(2000)
    expect(text).toMatch(/…and \d+ more$/)
  })
})

describe('code blocks as attachments', () => {
  const block = (lines: number, lang = 'ts') =>
    `\`\`\`${lang}\n${Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')}\n\`\`\``

  test(`up to ${ATTACH_MIN_LINES} lines stays inline`, () => {
    const text = `here:\n${block(ATTACH_MIN_LINES)}\nok`
    expect(extractAttachments(text)).toEqual({ text, files: [] })
  })

  test('longer goes out as a file named for its language, with a one-line reference', () => {
    const { text, files } = extractAttachments(`here:\n${block(ATTACH_MIN_LINES + 1)}\nok`)
    expect(files.map((f) => f.name)).toEqual(['snippet.ts'])
    expect(files[0]?.lines).toBe(ATTACH_MIN_LINES + 1)
    expect(text).toBe(`here:\n📎 \`snippet.ts\` · ${ATTACH_MIN_LINES + 1} lines\nok`)
  })

  test('a diff is a .diff file even when short; unknown languages are .txt', () => {
    const diff = '```diff\n-old\n+new\n```'
    const bare = '```\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n```'
    const { files } = extractAttachments(`${diff}\n${bare}\n${block(50, 'some-thing')}`)
    expect(files.map((f) => f.name)).toEqual(['changes.diff', 'changes-2.diff', 'snippet.txt'])
  })

  test('the file rides on the chunk that names it', async () => {
    const text = `${'intro '.repeat(400)}\n\n${block(60)}\n\n${'outro '.repeat(400)}`
    const payloads = await replyPayloads(text, {
      maxLength: 2000,
      workId: 'w1',
      images: async (chunk) => ({ content: chunk, files: [] }),
    })
    expect(payloads.length).toBeGreaterThan(1)
    const withFile = payloads.findIndex((p) => p.files?.length)
    expect(payloads[withFile]?.content).toContain('📎 `snippet.ts`')
    expect(payloads[withFile]?.files?.[0]?.attachment.toString()).toContain('line 59')
    expect(payloads.at(-1)?.components).toBeDefined()
    expect(payloads.slice(0, -1).every((p) => !p.components)).toBe(true)
  })
})

describe('cards on Discord', () => {
  test('a task notification is a plain message: bold lead, then the text', async () => {
    const d = discordWith(fakeAgent().agent)
    await d.channel.sendCard('dm-chan', {
      title: 'nightly-build',
      text: 'Task "nightly-build" passed',
      status: 'info',
      footer: 'background task',
    })
    expect(d.posted.map((p) => p.payload)).toEqual([
      { content: '**nightly-build**\nTask "nightly-build" passed\n-# background task' },
    ])
  })

  test('a status other than info leads with its icon', () => {
    expect(plainCardText({ title: 'deploy', text: 'failed', status: 'error' })).toBe(
      '**❌ deploy**\nfailed',
    )
  })
})

describe('askChoice', () => {
  const prompt = {
    askId: 'ask-1',
    text: 'Can I run `ls`?',
    choices: [
      { reply: 'yes', label: 'Allow', style: 'success' as const },
      { reply: 'no', label: 'Deny', style: 'danger' as const },
    ],
  }

  test('posts the question with a button per choice; settle edits and drops them', async () => {
    const d = discordWith(fakeAgent().agent)
    const posted = await d.channel.askChoice('dm-chan', prompt)
    expect(d.posted[0]?.payload.content).toBe('Can I run `ls`?')
    expect(buttonIds(d.posted[0]?.payload ?? {})).toEqual([
      'egirl:ask:ask-1:yes',
      'egirl:ask:ask-1:no',
    ])
    await posted.settle('done')
    expect(d.posted[0]?.edits).toEqual([{ content: 'done', components: [] }])
  })

  test("a question past Discord's cap is split with buttons on the last piece and settled cleanly", async () => {
    const d = discordWith(fakeAgent().agent)
    const long = Array.from({ length: 12 }, (_, i) => `Section ${i}: ${'x'.repeat(300)}`).join(
      '\n\n',
    )
    expect(long.length).toBeGreaterThan(2000)
    const posted = await d.channel.askChoice('dm-chan', { ...prompt, text: long })
    expect(d.posted.length).toBeGreaterThan(1)
    for (const p of d.posted) expect((p.payload.content ?? '').length).toBeLessThanOrEqual(2000)
    const joined = d.posted.map((p) => p.payload.content ?? '').join('\n\n')
    for (const piece of ['Section 0', 'Section 11']) expect(joined).toContain(piece)
    expect(buttonIds(d.posted.at(-1)?.payload ?? {})).toEqual([
      'egirl:ask:ask-1:yes',
      'egirl:ask:ask-1:no',
    ])
    expect(d.posted.slice(0, -1).every((p) => !p.payload.components?.length)).toBe(true)

    // Settling with an even longer record rewrites existing pieces in place, drops the buttons
    // from the message that carried them, and sends overflow pieces.
    const settledText = Array.from({ length: 18 }, (_, i) => `Done ${i}: ${'y'.repeat(300)}`).join(
      '\n\n',
    )
    const postsBefore = d.posted.length
    await posted.settle(settledText)
    expect(d.posted[postsBefore - 1]?.edits.at(-1)?.components).toEqual([])
    const added = d.posted.slice(postsBefore)
    expect(added.length).toBeGreaterThan(0)
    const finalChunks = [
      ...d.posted.slice(0, postsBefore).map((p) => p.edits.at(-1)?.content ?? ''),
      ...added.map((p) => p.payload.content ?? ''),
    ]
    for (const chunk of finalChunks) expect(chunk.length).toBeLessThanOrEqual(2000)
    const finalText = finalChunks.join('\n\n')
    for (const piece of ['Done 0', 'Done 17']) expect(finalText).toContain(piece)
  })

  test('settling a multi-part question with a shorter record removes leftover pieces', async () => {
    const d = discordWith(fakeAgent().agent)
    const long = Array.from({ length: 10 }, (_, i) => `Part ${i}: ${'x'.repeat(300)}`).join('\n\n')
    const posted = await d.channel.askChoice('dm-chan', { ...prompt, text: long })
    expect(d.posted.length).toBeGreaterThan(1)
    await posted.settle('Allowed by Nick')
    expect(d.posted[0]?.edits).toEqual([{ content: 'Allowed by Nick' }])
    expect(d.posted.slice(1).every((p) => p.deleted)).toBe(true)
  })

  test('a press answers that ask through the broker, with who pressed', async () => {
    const broker = new ReplyBroker()
    const d = discordWith(fakeAgent().agent, broker)
    const answer = broker.awaitAnswer('discord', 'dm-chan', 5000, undefined, 'ask-1')
    const p = await d.press('egirl:ask:ask-1:no')
    expect(await answer).toEqual({ text: 'no', from: 'Nick' })
    expect(p.deferred).toBe(1)
  })

  test('owner_users may press too', async () => {
    const broker = new ReplyBroker()
    const d = discordWith(fakeAgent().agent, broker)
    const answer = broker.awaitAnswer('discord', 'dm-chan', 5000, undefined, 'ask-2')
    await d.press('egirl:ask:ask-2:yes', 'boss')
    expect((await answer)?.text).toBe('yes')
  })

  test('not thrown when the client is down: it throws, so the asker withdraws', async () => {
    const d = discordWith(fakeAgent().agent)
    d.internals.ready = false
    await expect(d.channel.askChoice('dm-chan', prompt)).rejects.toThrow('not ready')
  })
})

describe('Discord markup formatting across reply and outbound send', () => {
  test('replyPayloads formats tables, H4 headings, file:// links, and LaTeX before chunking', async () => {
    const md = [
      '#### Summary',
      '',
      '---',
      '',
      'See [`chunk.ts`](file:///repo/src/chunk.ts#L1) for $O(n \\log n)$ bounds.',
      '',
      '| Stage | Time |',
      '| --- | ---: |',
      '| Parse | 2ms |',
    ].join('\n')
    const payloads = await replyPayloads(md, {
      maxLength: 2000,
      images: async (chunk) => ({ content: chunk, files: [] }),
    })
    expect(payloads).toEqual([
      {
        content: [
          '**Summary**',
          '',
          'See `chunk.ts` for O(n log n) bounds.',
          '',
          '```',
          'Stage │ Time',
          '──────┼─────',
          'Parse │  2ms',
          '```',
        ].join('\n'),
      },
    ])
  })

  test('outbound send formats Discord markup and keeps fenced blocks intact across splits', async () => {
    const d = discordWith(fakeAgent().agent)
    const code = Array.from(
      { length: 60 },
      (_, i) => `  const line${i} = "${'x'.repeat(30)}"`,
    ).join('\n')
    await d.channel.send('dm-chan', `#### Report\n\n\`\`\`ts\n${code}\n\`\`\``)
    expect(d.posted.length).toBeGreaterThan(1)
    expect(d.posted[0]?.payload.content).toStartWith('**Report**\n\n```ts\n')
    for (const p of d.posted) {
      const text = p.payload.content ?? ''
      expect(text.length).toBeLessThanOrEqual(2000)
      expect(text.endsWith('\n```')).toBe(true)
    }
  })
})
