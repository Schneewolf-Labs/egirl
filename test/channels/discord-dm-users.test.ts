/**
 * `[channels.discord] dm_users`: a separate allow-list for direct messages. With it set, a DM is
 * handled only from a listed author (who must pass allowed_users too); guild channels keep using
 * allowed_users alone. Unset, DMs go by allowed_users as before. Driven through DiscordChannel's
 * handlers with fake discord.js objects.
 */
import { describe, expect, test } from 'bun:test'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import type { Operator } from '../../src/operator/types'
import { ReplyBroker } from '../../src/report/broker'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const NINA = 'nina'
const STRANGER = 'stranger'

interface Internals {
  handleMessage(m: unknown): Promise<void>
  handleSlash(i: unknown): Promise<void>
  handlePress(i: unknown): Promise<void>
}

function makeChannel(config: Partial<DiscordConfig>, broker?: ReplyBroker) {
  const prompts: string[] = []
  const agent = {
    run(message: string) {
      prompts.push(message)
      return Promise.resolve({ content: `reply to ${message}`, provider: 'local' })
    },
    inject: () => false,
    isRunning: () => false,
  } as unknown as Operator
  const channel = new DiscordChannel(
    () => agent,
    {
      token: 't',
      allowedChannels: ['dm'],
      allowedUsers: ['*'],
      ownerUsers: [],
      passiveChannels: ['home'],
      requireWake: false,
      batchWindowMs: 10,
      ...config,
    },
    undefined,
    broker,
  )
  return { internals: channel as unknown as Internals, prompts }
}

function fakeMessage(authorId: string, content: string, dm: boolean) {
  const channel = {
    id: dm ? `dm-${authorId}` : 'home',
    type: dm ? 1 : 0,
    name: 'home',
    send: async () => ({ edit: async () => {}, delete: async () => {} }),
    sendTyping: async () => {},
  }
  return {
    author: { id: authorId, bot: false, tag: authorId, username: authorId, displayName: authorId },
    channel,
    guild: dm ? null : {},
    content,
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async () => {},
    reply: async () => ({ edit: async () => {}, delete: async () => {} }),
  }
}

function fakeSlash(userId: string, inGuild: boolean) {
  const out = { refused: [] as string[], deferred: 0 }
  const interaction = {
    commandName: 'help',
    options: { getString: () => null },
    user: { id: userId, username: userId, displayName: userId },
    channelId: inGuild ? 'home' : `dm-${userId}`,
    channel: null,
    inGuild: () => inGuild,
    reply: async (o: { content: string }) => {
      out.refused.push(o.content)
    },
    deferReply: async () => {
      out.deferred++
    },
    editReply: async () => {},
    followUp: async () => {},
  }
  return { interaction, out }
}

describe('dm_users set (allowed_users = ["*"], dm_users = [nina])', () => {
  const config: Partial<DiscordConfig> = { allowedUsers: ['*'], dmUsers: [NINA] }

  test('a DM from someone not in dm_users is ignored', async () => {
    const { internals, prompts } = makeChannel(config)
    await internals.handleMessage(fakeMessage(STRANGER, 'hi lily', true))
    await wait(20)
    expect(prompts).toEqual([])
  })

  test('a DM from Nina is handled', async () => {
    const { internals, prompts } = makeChannel(config)
    await internals.handleMessage(fakeMessage(NINA, 'hi lily', true))
    await wait(20)
    expect(prompts).toEqual(['hi lily'])
  })

  test('a guild message from someone not in dm_users is still handled', async () => {
    const { internals, prompts } = makeChannel(config)
    await internals.handleMessage(fakeMessage(STRANGER, 'hi lily', false))
    await wait(60)
    expect(prompts).toEqual(['hi lily'])
  })

  test('a DM needs allowed_users too: dm_users only narrows', async () => {
    const { internals, prompts } = makeChannel({ allowedUsers: ['someone-else'], dmUsers: [NINA] })
    await internals.handleMessage(fakeMessage(NINA, 'hi lily', true))
    await wait(20)
    expect(prompts).toEqual([])
  })

  test('a slash command in a DM is refused to a non-dm_user, run for Nina', async () => {
    const { internals } = makeChannel(config)
    const stranger = fakeSlash(STRANGER, false)
    await internals.handleSlash(stranger.interaction)
    expect(stranger.out.refused).toEqual(['🔒 not for you'])
    expect(stranger.out.deferred).toBe(0)

    const nina = fakeSlash(NINA, false)
    await internals.handleSlash(nina.interaction)
    expect(nina.out.refused).toEqual([])
    expect(nina.out.deferred).toBe(1)
  })

  test('a slash command in the guild still goes by allowed_users', async () => {
    const { internals } = makeChannel(config)
    const stranger = fakeSlash(STRANGER, true)
    await internals.handleSlash(stranger.interaction)
    expect(stranger.out.refused).toEqual([])
    expect(stranger.out.deferred).toBe(1)
  })

  test('a DM from a non-dm_user does not answer an ask parked on that DM', async () => {
    const broker = new ReplyBroker()
    const { internals, prompts } = makeChannel(config, broker)
    const ask = broker.awaitReply('discord', `dm-${STRANGER}`, 100)
    await internals.handleMessage(fakeMessage(STRANGER, 'yes', true))
    expect(await ask).toBeUndefined()
    expect(prompts).toEqual([])
  })

  test("Nina's DM answers an ask parked on her DM", async () => {
    const broker = new ReplyBroker()
    const { internals, prompts } = makeChannel(config, broker)
    const ask = broker.awaitReply('discord', `dm-${NINA}`, 1000)
    await internals.handleMessage(fakeMessage(NINA, 'yes', true))
    expect(await ask).toBe('yes')
    expect(prompts).toEqual([])
  })

  test('a button in a DM is refused to a non-dm_user', async () => {
    const broker = new ReplyBroker()
    const { internals } = makeChannel(config, broker)
    const ask = broker.awaitAnswer('discord', `dm-${STRANGER}`, 100, undefined, 'ask-1')
    const replies: string[] = []
    await internals.handlePress({
      customId: 'egirl:ask:ask-1:yes',
      guildId: null,
      user: { id: STRANGER, username: STRANGER, displayName: STRANGER },
      message: { content: 'question' },
      reply: async (o: { content: string }) => replies.push(o.content),
      update: async () => {},
      deferUpdate: async () => {},
    })
    expect(replies).toEqual(["That one's not yours to press."])
    expect(await ask).toBeUndefined()
  })
})

describe('dm_users unset', () => {
  test('DMs go by allowed_users, as before', async () => {
    const { internals, prompts } = makeChannel({ allowedUsers: [NINA] })
    await internals.handleMessage(fakeMessage(STRANGER, 'hi', true))
    await internals.handleMessage(fakeMessage(NINA, 'hello', true))
    await wait(20)
    expect(prompts).toEqual(['hello'])
  })

  test('with allowed_users = ["*"], anyone may DM', async () => {
    const { internals, prompts } = makeChannel({ allowedUsers: ['*'] })
    await internals.handleMessage(fakeMessage(STRANGER, 'hi', true))
    await wait(20)
    expect(prompts).toEqual(['hi'])
  })

  test('a slash command in a DM goes by allowed_users', async () => {
    const { internals } = makeChannel({ allowedUsers: [NINA] })
    const stranger = fakeSlash(STRANGER, false)
    await internals.handleSlash(stranger.interaction)
    expect(stranger.out.refused).toEqual(['🔒 not for you'])
  })
})
