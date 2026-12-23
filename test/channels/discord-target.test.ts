/**
 * Where Discord messages without a conversation go (task notices, the heartbeat): never the
 * literal `dm`, which is an allow-list keyword Discord rejects as a channel id.
 */
import { describe, expect, test } from 'bun:test'
import { EmbedBuilder } from 'discord.js'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import { discordDefaultTarget } from '../../src/channels/discord-target'
import type { Operator } from '../../src/operator/types'

describe('discordDefaultTarget', () => {
  test('a dm-first allow list goes to the home (first passive) channel', () => {
    expect(
      discordDefaultTarget({ allowedChannels: ['dm', '111'], passiveChannels: ['222', '333'] }),
    ).toBe('222')
  })

  test('without a passive channel, the first allowed channel that is not dm', () => {
    expect(discordDefaultTarget({ allowedChannels: ['dm', '111'], passiveChannels: [] })).toBe(
      '111',
    )
  })

  test('only dm stays dm, which send delivers to the owner', () => {
    expect(discordDefaultTarget({ allowedChannels: ['dm'], passiveChannels: [] })).toBe('dm')
    expect(discordDefaultTarget({ allowedChannels: [], passiveChannels: [] })).toBe('dm')
  })
})

function discordWith(ownerUsers: string[]) {
  const config: DiscordConfig = {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers,
    passiveChannels: [],
    batchWindowMs: 10,
  }
  const channel = new DiscordChannel(() => ({}) as unknown as Operator, config)
  const fetched: string[] = []
  const dmsOpened: string[] = []
  const sent: unknown[] = []
  const textChannel = {
    id: 'dm-chan',
    isTextBased: () => true,
    send: async (p: unknown) => {
      sent.push(p)
    },
  }
  const internals = channel as unknown as { ready: boolean; client: unknown; discord: unknown }
  internals.ready = true
  internals.discord = { EmbedBuilder }
  internals.client = {
    user: { id: 'bot' },
    channels: {
      fetch: async (id: string) => {
        fetched.push(id)
        return textChannel
      },
    },
    users: {
      fetch: async (id: string) => ({
        createDM: async () => {
          dmsOpened.push(id)
          return textChannel
        },
      }),
    },
  }
  return { channel, fetched, dmsOpened, sent }
}

describe("DiscordChannel.send('dm')", () => {
  test('DMs the first owner instead of fetching a channel named dm', async () => {
    const d = discordWith(['owner1', 'owner2'])
    await d.channel.send('dm', 'task done')
    expect(d.fetched).toEqual([])
    expect(d.dmsOpened).toEqual(['owner1'])
    expect(d.sent).toHaveLength(1)
  })

  test('a card to dm goes the same way', async () => {
    const d = discordWith(['owner1'])
    await d.channel.sendCard('dm', {
      title: 'nightly',
      text: 'passed',
      fields: [{ name: 'a', value: 'b' }],
    })
    expect(d.fetched).toEqual([])
    expect(d.dmsOpened).toEqual(['owner1'])
  })

  test('with no owner, sends nothing and calls no API', async () => {
    const d = discordWith([])
    await d.channel.send('dm', 'task done')
    expect(d.fetched).toEqual([])
    expect(d.dmsOpened).toEqual([])
    expect(d.sent).toEqual([])
  })

  test('a channel id is still fetched as a channel', async () => {
    const d = discordWith(['owner1'])
    await d.channel.send('111', 'hi')
    expect(d.fetched).toEqual(['111'])
    expect(d.dmsOpened).toEqual([])
  })
})
