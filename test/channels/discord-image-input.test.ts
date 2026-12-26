/**
 * Images attached to a Discord message reach the run as data URLs, through the same gates as
 * text; driven through DiscordChannel's message handler with fake discord.js messages.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentEventHandler } from '../../src/agent/events'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import type { Operator } from '../../src/operator/types'

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9])
const host = Bun.serve({
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname.startsWith('/img/')) return new Response(PNG)
    return new Response('nf', { status: 404 })
  },
})
const base = `http://127.0.0.1:${host.port}`
afterAll(() => host.stop(true))
const DATA_URL = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Run {
  text: string
  images?: string[]
}

function fakeAgent(instant: boolean, opts?: { injectable?: boolean }) {
  const injectable = opts?.injectable ?? true
  const runs: Run[] = []
  const injected: string[] = []
  let running = false
  let events: AgentEventHandler | undefined
  let resolve: () => void = () => {}
  const agent = {
    run(text: string, options?: { events?: AgentEventHandler; images?: string[] }) {
      runs.push({ text, images: options?.images })
      running = true
      events = options?.events
      options?.events?.onToolCallStart?.([{ id: '1', name: 'x', arguments: {} }])
      return new Promise((r) => {
        resolve = () => {
          running = false
          r({ content: 'ok', provider: 'local' })
        }
        if (instant) resolve()
      })
    },
    inject(text: string) {
      if (!injectable || !running) return false
      injected.push(text)
      return true
    },
    isRunning: () => running,
  } as unknown as Operator
  return { agent, runs, injected, events: () => events, finish: () => resolve() }
}

interface Att {
  name: string
  contentType?: string
  size?: number
  url?: string
}

function fakeMessage(opts: {
  content: string
  attachments?: Att[]
  dm?: boolean
  channelId?: string
}): unknown {
  const channel = {
    id: opts.channelId ?? (opts.dm ? 'dm-chan' : 'home'),
    type: opts.dm ? 1 : 0,
    name: 'home',
    send: async () => ({ edit: async () => {}, delete: async () => {} }),
    sendTyping: async () => {},
  }
  const attachments = new Map(
    (opts.attachments ?? []).map((a, i) => [
      String(i),
      {
        url: a.url ?? `${base}/img/${a.name}`,
        name: a.name,
        contentType: a.contentType ?? null,
        size: a.size ?? PNG.length,
      },
    ]),
  )
  return {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nick' },
    channel,
    guild: opts.dm ? null : {},
    content: opts.content,
    attachments,
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async () => {},
    reply: async () => ({ id: 'r' }),
  }
}

function makeChannel(
  config: Partial<DiscordConfig>,
  instant = true,
  canSee?: boolean,
  opts?: { injectable?: boolean },
) {
  const fake = fakeAgent(instant, opts)
  const channel = new DiscordChannel(() => fake.agent, {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers: [],
    passiveChannels: [],
    batchWindowMs: 10,
    ...config,
  })
  channel.useImageSupport(canSee)
  return { channel: channel as unknown as { handleMessage(m: unknown): Promise<void> }, fake }
}

const HOME: Partial<DiscordConfig> = { passiveChannels: ['home'], requireWake: false }

describe('images attached on Discord', () => {
  test('reach the run as data URLs; other attachments are ignored', async () => {
    const { channel, fake } = makeChannel({})
    await channel.handleMessage(
      fakeMessage({
        content: 'what is this?',
        dm: true,
        attachments: [
          { name: 'cat.png', contentType: 'image/png' },
          { name: 'notes.txt', contentType: 'text/plain' },
        ],
      }),
    )
    await wait(30)
    expect(fake.runs).toEqual([{ text: 'what is this?', images: [DATA_URL] }])
  })

  test('at most four go with a message', async () => {
    const { channel, fake } = makeChannel({})
    const five = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: `${n}.jpg` }))
    await channel.handleMessage(fakeMessage({ content: 'pics', dm: true, attachments: five }))
    await wait(30)
    expect(fake.runs[0]?.images).toHaveLength(4)
    expect(fake.runs[0]?.text).toContain('1 more attached image was left out')
  })

  test('an image-only message starts a turn in the home channel', async () => {
    const { channel, fake } = makeChannel(HOME)
    await channel.handleMessage(fakeMessage({ content: '', attachments: [{ name: 'a.png' }] }))
    await wait(60)
    expect(fake.runs).toEqual([{ text: '(see attached image)', images: [DATA_URL] }])
  })

  test('an image-only message is ignored where text would be', async () => {
    const { channel, fake } = makeChannel({ allowedChannels: ['other'] })
    await channel.handleMessage(
      fakeMessage({ content: '', channelId: 'other', attachments: [{ name: 'a.png' }] }),
    )
    const wake = makeChannel({ passiveChannels: ['home'], wakeWords: ['kira'] })
    await wake.channel.handleMessage(fakeMessage({ content: '', attachments: [{ name: 'a.png' }] }))
    await wait(60)
    expect(fake.runs).toEqual([])
    expect(wake.fake.runs).toEqual([])
  })

  test('a model that cannot see gets a note instead', async () => {
    const { channel, fake } = makeChannel({}, true, false)
    await channel.handleMessage(
      fakeMessage({ content: '', dm: true, attachments: [{ name: 'a.webp' }] }),
    )
    await wait(30)
    expect(fake.runs).toEqual([
      {
        text: "(see attached image)\n[The user attached 1 image, but this model can't view images.]",
        images: undefined,
      },
    ])
  })

  test('a burst coalesced into one turn carries every image', async () => {
    const { channel, fake } = makeChannel(HOME)
    await channel.handleMessage(fakeMessage({ content: 'first', attachments: [{ name: 'a.png' }] }))
    await channel.handleMessage(fakeMessage({ content: '', attachments: [{ name: 'b.gif' }] }))
    await wait(80)
    expect(fake.runs).toEqual([
      {
        text: 'Nick: first\nNick: (see attached image)',
        images: [DATA_URL, DATA_URL.replace('image/png', 'image/gif')],
      },
    ])
  })

  test('a failed download still runs the turn, with a note', async () => {
    const { channel, fake } = makeChannel({})
    await channel.handleMessage(
      fakeMessage({
        content: 'look',
        dm: true,
        attachments: [{ name: 'gone.png', url: `${base}/gone.png` }],
      }),
    )
    await wait(30)
    expect(fake.runs).toEqual([
      {
        text: 'look\n[An attached image (gone.png) could not be downloaded (HTTP 404), so it is not shown.]',
        images: undefined,
      },
    ])
  })

  test('sent mid-turn: the text is injected with a note that the image was not', async () => {
    const { channel, fake } = makeChannel({}, false)
    await channel.handleMessage(fakeMessage({ content: 'start', dm: true }))
    await wait(10)
    await channel.handleMessage(
      fakeMessage({ content: 'and this', dm: true, attachments: [{ name: 'a.png' }] }),
    )
    await channel.handleMessage(
      fakeMessage({ content: '', dm: true, attachments: [{ name: 'b.png' }, { name: 'c.png' }] }),
    )
    expect(fake.injected).toEqual([
      'and this\n[image attached; send it again after this turn to have it looked at]',
      '[2 images attached; send them again after this turn to have them looked at]',
    ])
    fake.finish()
    await wait(10)
    expect(fake.runs).toHaveLength(1)
  })

  test('sent mid-turn with save_dir: saved, and the injected text names the path', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'egirl-discord-save-'))
    try {
      const save = { workspaceDir: ws, dir: 'uploads', keep: 50 }
      const { channel, fake } = makeChannel({ saveInboundImages: save }, false, false)
      await channel.handleMessage(fakeMessage({ content: 'start', dm: true }))
      await wait(10)
      await channel.handleMessage(
        fakeMessage({ content: 'edit this', dm: true, attachments: [{ name: 'a.png' }] }),
      )
      await wait(30)
      const [file] = readdirSync(join(ws, 'uploads'))
      expect(file).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}\.png$/)
      expect(fake.injected).toEqual([
        `edit this\n[image attached; it is not shown mid-turn, but a tool can use it by the path below]\n[image attached: uploads/${file}]`,
      ])
      fake.finish()
      await wait(10)
      expect(fake.runs).toHaveLength(1)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('with save_dir, a turn gets the path line alongside the image', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'egirl-discord-save-'))
    try {
      const save = { workspaceDir: ws, dir: 'uploads', keep: 50 }
      const { channel, fake } = makeChannel({ saveInboundImages: save })
      await channel.handleMessage(
        fakeMessage({ content: 'look', dm: true, attachments: [{ name: 'a.png' }] }),
      )
      await wait(30)
      const [file] = readdirSync(join(ws, 'uploads'))
      expect(fake.runs).toEqual([
        { text: `look\n[image attached: uploads/${file}]`, images: [DATA_URL] },
      ])
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('queued messages coalesced on drain combine their images up to the cap', async () => {
    const { channel, fake } = makeChannel({}, false, undefined, { injectable: false })
    await channel.handleMessage(fakeMessage({ content: 'start', dm: true }))
    await wait(10)

    await channel.handleMessage(
      fakeMessage({
        content: 'pic 1',
        dm: true,
        attachments: [{ name: 'a.png' }, { name: 'b.png' }, { name: 'c.png' }],
      }),
    )
    await channel.handleMessage(
      fakeMessage({
        content: 'pic 2',
        dm: true,
        attachments: [{ name: 'd.gif' }, { name: 'e.png' }],
      }),
    )

    fake.finish()
    await wait(30)
    expect(fake.runs).toHaveLength(2)
    expect(fake.runs[1]?.images).toEqual([
      DATA_URL,
      DATA_URL,
      DATA_URL,
      DATA_URL.replace('image/png', 'image/gif'),
    ])
    expect(fake.runs[1]?.text).toContain('Nick: pic 1\nNick: pic 2')
    expect(fake.runs[1]?.text).toContain('1 more attached image was left out')
    fake.finish()
  })

  test('coalescing merges a raced saved interjection with subsequent queued image attachments', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'egirl-discord-save-'))
    let releaseSlow: () => void = () => {}
    const slowReady = new Promise<void>((r) => {
      releaseSlow = r
    })
    const slowHost = Bun.serve({
      port: 0,
      async fetch() {
        await slowReady
        return new Response(PNG)
      },
    })
    try {
      const save = { workspaceDir: ws, dir: 'uploads', keep: 50 }
      const { channel, fake } = makeChannel({ saveInboundImages: save }, false)
      await channel.handleMessage(fakeMessage({ content: 'start', dm: true }))
      await wait(10)

      // Message 2 starts saving mid-turn while turn 0 is still listening.
      await channel.handleMessage(
        fakeMessage({
          content: 'first pic',
          dm: true,
          attachments: [{ name: 'slow.png', url: `http://127.0.0.1:${slowHost.port}/slow.png` }],
        }),
      )
      // Turn 0 finishes writing its reply before the download finishes, so message 2 will requeue.
      fake.events()?.onResponseComplete?.()
      releaseSlow()
      await wait(25)

      // Message 3 arrives right after with a raw image attachment while turn 0 hasn't resolved yet.
      await channel.handleMessage(
        fakeMessage({
          content: 'second pic',
          dm: true,
          attachments: [{ name: 'b.gif' }],
        }),
      )

      fake.finish()
      await wait(30)
      expect(fake.runs).toHaveLength(2)
      expect(fake.runs[1]?.images).toEqual([DATA_URL, DATA_URL.replace('image/png', 'image/gif')])
      expect(fake.runs[1]?.text).toContain('Nick: first pic\nNick: second pic')
      const files = readdirSync(join(ws, 'uploads'))
      expect(files).toHaveLength(2)
      for (const file of files) {
        expect(fake.runs[1]?.text).toContain(`[image attached: uploads/${file}]`)
      }
      fake.finish()
    } finally {
      slowHost.stop(true)
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
