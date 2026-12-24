import { describe, expect, test } from 'bun:test'
import {
  createDiscordRestOutbound,
  discordEscalationOutbound,
  discordRestOutbound,
  type FetchFn,
  principalDiscordOutbound,
} from '../../src/channels/discord-rest'
import type { RuntimeConfig } from '../../src/config'
import { escalationChannelApprover } from '../../src/permissions/channel-approver'
import type { PermissionRequest } from '../../src/permissions/supervisor'
import { ReplyBroker } from '../../src/report/broker'

/**
 * Send-only Discord for `egirl cli` and `egirl api`: a gated request reaches the Discord channel
 * over the REST API with the bot token, and serve (which holds the gateway) hears the reply.
 */

interface Sent {
  url: string
  init: RequestInit
}

function recordingFetch(status = 200): { fetchFn: FetchFn; sent: Sent[] } {
  const sent: Sent[] = []
  const fetchFn: FetchFn = async (url, init) => {
    sent.push({ url, init })
    return new Response(status === 200 ? '{}' : '{"message":"Missing Access"}', { status })
  }
  return { fetchFn, sent }
}

function config(to: string | undefined, hasToken = true) {
  return {
    source: { instance: 'kira' },
    permissionSupervisor: { escalation: { timeoutMs: 1000, onUnanswered: 'continue', to } },
    channels: hasToken ? { discord: { token: 'bot-token' } } : {},
  } as unknown as Pick<RuntimeConfig, 'permissionSupervisor' | 'channels' | 'source'>
}

describe('DiscordRestOutbound', () => {
  test('posts to the channel’s messages endpoint with the bot token', async () => {
    const { fetchFn, sent } = recordingFetch()
    await createDiscordRestOutbound('bot-token', fetchFn).send('123456', 'hello <@everyone>')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe('https://discord.com/api/v10/channels/123456/messages')
    expect(sent[0]?.init.method).toBe('POST')
    const headers = sent[0]?.init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bot bot-token')
    expect(headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      content: 'hello <@everyone>',
      allowed_mentions: { parse: [] },
    })
  })

  test('splits a long message at Discord’s 2000-character cap', async () => {
    const { fetchFn, sent } = recordingFetch()
    await createDiscordRestOutbound('t', fetchFn).send('1', 'x'.repeat(4500))
    expect(sent.length).toBeGreaterThanOrEqual(3)
    for (const s of sent) {
      expect((JSON.parse(String(s.init.body)) as { content: string }).content.length).toBeLessThan(
        2001,
      )
    }
  })

  test('dm:<user id> opens the DM over REST once, then posts there with no mentions parsed', async () => {
    const sent: Sent[] = []
    const fetchFn: FetchFn = async (url, init) => {
      sent.push({ url, init })
      return new Response(url.endsWith('/users/@me/channels') ? '{"id":"999"}' : '{}')
    }
    const discord = createDiscordRestOutbound('bot-token', fetchFn)
    await discord.send('dm:42', '@everyone @here <@&123> look')
    await discord.send('dm:42', 'again')
    expect(sent.map((s) => s.url)).toEqual([
      'https://discord.com/api/v10/users/@me/channels',
      'https://discord.com/api/v10/channels/999/messages',
      'https://discord.com/api/v10/channels/999/messages',
    ])
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({ recipient_id: '42' })
    expect(JSON.parse(String(sent[1]?.init.body))).toEqual({
      content: '@everyone @here <@&123> look',
      allowed_mentions: { parse: [] },
    })
    expect(await discord.replyTarget('dm:42')).toBe('999')
    expect(await discord.replyTarget('123')).toBe('123')
  })

  test('a refused post throws, so a waiting approver withdraws its ask', async () => {
    const { fetchFn } = recordingFetch(403)
    await expect(createDiscordRestOutbound('t', fetchFn).send('1', 'hi')).rejects.toThrow(
      'Discord 403',
    )
  })

  test('formats unsupported Discord markdown and preserves code fences when splitting', async () => {
    const { fetchFn, sent } = recordingFetch()
    const md = '#### Status\n\nSee [main.ts](file:///repo/main.ts) ($2^{8}$).'
    await createDiscordRestOutbound('t', fetchFn).send('1', md)
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      content: '**Status**\n\nSee main.ts (2⁸).',
      allowed_mentions: { parse: [] },
    })
  })
})

describe('cli/api wiring: gated asks reach Discord without the gateway', () => {
  test('picked for a discord escalation target with a bot token', () => {
    expect(discordEscalationOutbound(config('discord:123'))).toBeDefined()
  })

  test('not for another channel, no target, or no token', () => {
    expect(discordEscalationOutbound(config('matrix:!room'))).toBeUndefined()
    expect(discordEscalationOutbound(config('console:inbox'))).toBeUndefined()
    expect(discordEscalationOutbound(config(undefined))).toBeUndefined()
    expect(discordEscalationOutbound(config('discord:123', false))).toBeUndefined()
  })

  test('the approver it makes posts the ask over REST and hears the reply through the broker', async () => {
    const { fetchFn, sent } = recordingFetch()
    const cfg = config('discord:123')
    const discord = discordEscalationOutbound(cfg, fetchFn)
    if (!discord) throw new Error('expected an outbound')
    const broker = new ReplyBroker()
    const approver = escalationChannelApprover(cfg, new Map([['discord', discord]]), broker)
    if (!approver) throw new Error('expected an approver')
    const request: PermissionRequest = {
      backend: 'claude',
      kind: 'permission',
      originalTask: 'ship',
      workingDir: '/repo',
      promptText: 'Bash',
      toolName: 'Bash',
      toolInput: { command: 'npm publish' },
    }
    const heard: string[] = []
    const answer = approver(request, 'gated', undefined, (by) => void heard.push(by))
    await new Promise((r) => setTimeout(r, 5))
    expect(sent[0]?.url).toBe('https://discord.com/api/v10/channels/123/messages')
    expect(String(sent[0]?.init.body)).toContain('npm publish')
    // serve hears "yes" on its gateway and hands it over through the broker
    expect(broker.tryDeliver('discord', '123', 'yes')).toBe(true)
    expect(await answer).toBe('allow')
    expect(heard).toEqual(['discord:123'])
  })
})

describe('api wiring: a send-only Discord whenever a bot token is configured', () => {
  test('created with a token, whatever the targets', () => {
    expect(discordRestOutbound(config(undefined))).toBeDefined()
    expect(discordRestOutbound(config('matrix:!room'))).toBeDefined()
  })

  test('not without one', () => {
    expect(discordRestOutbound(config(undefined, false))).toBeUndefined()
  })
})

describe('[principal] mention: ping the principal, and only them, on a channel target', () => {
  const PRINCIPAL = '987654321098765432'
  function bodies(sent: Sent[]) {
    return sent
      .filter((s) => s.url.endsWith('/messages'))
      .map((s) => JSON.parse(String(s.init.body)) as Record<string, unknown>)
  }
  function dmFetch(): { fetchFn: FetchFn; sent: Sent[] } {
    const sent: Sent[] = []
    const fetchFn: FetchFn = async (url, init) => {
      sent.push({ url, init })
      return new Response(url.endsWith('/users/@me/channels') ? '{"id":"999"}' : '{}')
    }
    return { fetchFn, sent }
  }

  test('a channel target leads with <@id> and allows that user alone', async () => {
    const { fetchFn, sent } = recordingFetch()
    await createDiscordRestOutbound('t', fetchFn, PRINCIPAL).send('123', 'Deploy is down.')
    expect(sent[0]?.url).toBe('https://discord.com/api/v10/channels/123/messages')
    expect(bodies(sent)).toEqual([
      {
        content: `<@${PRINCIPAL}> Deploy is down.`,
        allowed_mentions: { parse: [], users: [PRINCIPAL] },
      },
    ])
  })

  test('a DM target gets no prefix and pings nobody', async () => {
    const { fetchFn, sent } = dmFetch()
    await createDiscordRestOutbound('t', fetchFn, PRINCIPAL).send(`dm:${PRINCIPAL}`, 'hi')
    expect(bodies(sent)).toEqual([{ content: 'hi', allowed_mentions: { parse: [] } }])
  })

  test('other users, roles, @everyone and @here in the text stay suppressed', async () => {
    const { fetchFn, sent } = recordingFetch()
    await createDiscordRestOutbound('t', fetchFn, PRINCIPAL).send(
      '123',
      'cc <@111111111111111111> <@&222222222222222222> @everyone @here',
    )
    const [body] = bodies(sent)
    expect(body?.allowed_mentions).toEqual({ parse: [], users: [PRINCIPAL] })
    expect(body?.content).toBe(
      `<@${PRINCIPAL}> cc <@111111111111111111> <@&222222222222222222> @everyone @here`,
    )
  })

  test('without mention nothing changes', async () => {
    const { fetchFn, sent } = recordingFetch()
    await createDiscordRestOutbound('t', fetchFn).send('123', 'hi')
    expect(bodies(sent)).toEqual([{ content: 'hi', allowed_mentions: { parse: [] } }])
  })

  test('principalDiscordOutbound carries [principal] mention; api’s shared Discord does not', async () => {
    const cfg = {
      channels: { discord: { token: 'bot-token' } },
      principal: { to: 'discord:123', maxPerHour: 6, mention: PRINCIPAL },
    } as unknown as Pick<RuntimeConfig, 'channels' | 'principal'>
    const { fetchFn, sent } = recordingFetch()
    await principalDiscordOutbound(cfg, fetchFn)?.send('123', 'x')
    await discordRestOutbound(cfg, fetchFn)?.send('123', 'y')
    expect(bodies(sent).map((b) => b.allowed_mentions)).toEqual([
      { parse: [], users: [PRINCIPAL] },
      { parse: [] },
    ])
    expect(
      principalDiscordOutbound({ channels: {} } as unknown as Pick<
        RuntimeConfig,
        'channels' | 'principal'
      >),
    ).toBeUndefined()
  })
})

describe("DiscordRestOutbound to the keyword 'dm'", () => {
  function dmFetch() {
    const sent: Sent[] = []
    const fetchFn: FetchFn = async (url, init) => {
      sent.push({ url, init })
      return new Response(url.endsWith('/users/@me/channels') ? '{"id":"999"}' : '{}')
    }
    return { fetchFn, sent }
  }
  const withOwner = (ownerUsers: string[]) =>
    ({ channels: { discord: { token: 'bot-token', ownerUsers } } }) as unknown as Pick<
      RuntimeConfig,
      'channels'
    >

  test('opens a DM with the first owner and posts there, never to /channels/dm', async () => {
    const { fetchFn, sent } = dmFetch()
    await discordRestOutbound(withOwner(['555', '666']), fetchFn)?.send('dm', 'task done')
    expect(sent.map((s) => s.url)).toEqual([
      'https://discord.com/api/v10/users/@me/channels',
      'https://discord.com/api/v10/channels/999/messages',
    ])
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({ recipient_id: '555' })
  })

  test('with no owner it sends nothing and does not throw', async () => {
    const { fetchFn, sent } = dmFetch()
    await discordRestOutbound(withOwner([]), fetchFn)?.send('dm', 'task done')
    expect(sent).toEqual([])
  })

  test('the principal line resolves dm to the owner too, without a ping', async () => {
    const { fetchFn, sent } = dmFetch()
    const cfg = {
      channels: { discord: { token: 'bot-token', ownerUsers: ['555'] } },
      principal: { to: 'discord:dm', maxPerHour: 6, mention: '555' },
    } as unknown as Pick<RuntimeConfig, 'channels' | 'principal'>
    await principalDiscordOutbound(cfg, fetchFn)?.send('dm', 'hi')
    expect(sent.map((s) => s.url).at(-1)).toBe('https://discord.com/api/v10/channels/999/messages')
    expect(JSON.parse(String(sent.at(-1)?.init.body))).toEqual({
      content: 'hi',
      allowed_mentions: { parse: [] },
    })
  })
})
