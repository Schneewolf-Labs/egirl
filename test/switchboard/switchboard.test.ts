import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type RunningSwitchboard, startSwitchboard } from '../../src/commands/switchboard'
import { resolveSwitchboardConfig, type SwitchboardConfig } from '../../src/switchboard/config'
import { createDiscordApi } from '../../src/switchboard/discord-api'
import {
  BOT_TOKEN,
  type FakeAgentApi,
  type FakeDiscord,
  type FakeGateway,
  fakeAgentApi,
  fakeDiscord,
  fakeGateway,
  waitFor,
} from './fakes'

const NINA = 'user-1'
const STRANGER = 'user-666'

describe('egirl switchboard', () => {
  let discord: FakeDiscord
  let gateway: FakeGateway
  let agentApi: FakeAgentApi
  let otherApi: FakeAgentApi
  let stateDir: string
  let running: RunningSwitchboard | undefined
  let config: SwitchboardConfig
  const env = {
    EGIRL_SWITCHBOARD_TOKEN: BOT_TOKEN,
    KIRA_RELAY_TOKEN: 'kira-relay-secret',
    EIBE_RELAY_TOKEN: 'eibe-relay-secret',
  }

  beforeEach(() => {
    discord = fakeDiscord()
    gateway = fakeGateway()
    agentApi = fakeAgentApi('hi Nina, Kira here')
    otherApi = fakeAgentApi('Eibe here')
    stateDir = mkdtempSync(join(tmpdir(), 'egirl-switchboard-'))
    config = resolveSwitchboardConfig({
      guild_id: '1',
      new_category_id: '2',
      allowed_users: [NINA],
      owner_users: [NINA],
      agents: [
        {
          name: 'Kira',
          api_url: `${agentApi.url}/`,
          api_token_env: 'KIRA_RELAY_TOKEN',
          display_name: 'Kira (test)',
          avatar_url: 'https://example.com/kira.png',
        },
        { name: 'eibe', api_url: otherApi.url, api_token_env: 'EIBE_RELAY_TOKEN' },
      ],
    })
  })

  afterEach(async () => {
    await running?.stop()
    running = undefined
    agentApi.stop()
    otherApi.stop()
  })

  const start = async (overrides: { editIntervalMs?: number } = {}) => {
    running = await startSwitchboard(config, {
      env,
      stateDir,
      api: createDiscordApi(BOT_TOKEN, discord.fetch),
      gateway,
      editIntervalMs: overrides.editIntervalMs ?? 0,
    })
    return running
  }
  const restart = async () => {
    await running?.stop()
    running = undefined
    gateway = fakeGateway()
    return start()
  }
  const channelOf = (agent: string) => {
    const route = running?.store.get(agent)
    if (!route) throw new Error(`no route for ${agent}`)
    return route.channelId
  }
  const live = () => discord.messages.filter((m) => !m.isDeleted)

  describe('provisioning', () => {
    test('creates a channel in the new category and a webhook per agent, and stores them', async () => {
      await start()
      expect([...discord.channels.values()].map((c) => [c.name, c.parentId])).toEqual([
        ['kira', '2'],
        ['eibe', '2'],
      ])
      expect(discord.webhooks.size).toBe(2)
      const kira = running?.store.get('Kira')
      expect(kira).toBeDefined()
      const hook = discord.webhooks.get(kira?.webhookId ?? '')
      expect(hook?.channelId).toBe(kira?.channelId)
      expect(kira?.webhookToken).toBe(hook?.token)
      expect(gateway.isStarted).toBe(true)
    })

    test('a restart reuses the stored channels and webhooks', async () => {
      await start()
      const before = running?.store.all()
      await restart()
      expect(discord.channels.size).toBe(2)
      expect(discord.webhooks.size).toBe(2)
      expect(running?.store.all()).toEqual(before ?? [])
      const creates = discord.calls.filter((c) => c.method === 'POST' && !c.path.includes('typing'))
      expect(creates).toHaveLength(4)
    })

    test('a deleted webhook is recreated in the same channel', async () => {
      await start()
      const old = running?.store.get('Kira')
      discord.webhooks.delete(old?.webhookId ?? '')
      await restart()
      const now = running?.store.get('Kira')
      expect(now?.channelId).toBe(old?.channelId ?? '')
      expect(now?.webhookId).not.toBe(old?.webhookId ?? '')
      expect(discord.webhooks.get(now?.webhookId ?? '')?.channelId).toBe(old?.channelId ?? '')
      expect(discord.channels.size).toBe(2)
    })

    test('a deleted channel gets a new channel and webhook', async () => {
      await start()
      const old = running?.store.get('eibe')
      discord.channels.delete(old?.channelId ?? '')
      await restart()
      const now = running?.store.get('eibe')
      expect(now?.channelId).not.toBe(old?.channelId ?? '')
      expect(discord.webhooks.get(now?.webhookId ?? '')?.channelId).toBe(now?.channelId ?? '')
    })

    test('a missing token is named, never shown', async () => {
      const err = await startSwitchboard(config, {
        env: { ...env, EIBE_RELAY_TOKEN: undefined },
        stateDir,
        api: createDiscordApi(BOT_TOKEN, discord.fetch),
        gateway,
      }).catch((e: Error) => e)
      expect(String(err)).toContain('EIBE_RELAY_TOKEN is not set')
      expect(String(err)).not.toContain('kira-relay-secret')
    })
  })

  describe('a message', () => {
    test('from an allowed user goes to the right agent, and the reply comes back as the persona', async () => {
      await start()
      const channel = channelOf('Kira')
      gateway.emit({ channelId: channel, content: '  hello Kira  ', authorName: 'Nina' })
      await waitFor(() => live().length === 1 && agentApi.requests.length === 1)

      expect(otherApi.requests).toHaveLength(0)
      const req = agentApi.requests[0]
      expect(req?.auth).toBe('Bearer kira-relay-secret')
      expect(req?.body).toEqual({
        message: 'hello Kira',
        session_id: `switchboard:${channel}`,
        stream: true,
        relay_caller: {
          surface: 'discord',
          user_id: NINA,
          name: 'Nina',
          allowed: true,
          owner: true,
        },
      })

      const [msg] = live()
      expect(msg?.content).toBe('hi Nina, Kira here')
      expect(msg?.username).toBe('Kira (test)')
      expect(msg?.avatarUrl).toBe('https://example.com/kira.png')
      expect(msg?.allowedMentions).toEqual({ parse: [] })
      expect(msg?.webhookId).toBe(running?.store.get('Kira')?.webhookId ?? '')
      expect(discord.typing).toContain(channel)
    })

    test('without a display name posts under the agent name, in its own channel', async () => {
      await start()
      gateway.emit({ channelId: channelOf('eibe') })
      await waitFor(() => live().length === 1)
      expect(live()[0]?.username).toBe('eibe')
      expect(live()[0]?.webhookId).toBe(running?.store.get('eibe')?.webhookId ?? '')
      expect(agentApi.requests).toHaveLength(0)
    })

    test('from a user not on the allow list is ignored', async () => {
      await start()
      gateway.emit({ channelId: channelOf('Kira'), authorId: STRANGER })
      await Bun.sleep(50)
      expect(agentApi.requests).toHaveLength(0)
      expect(discord.messages).toHaveLength(0)
      expect(discord.typing).toHaveLength(0)
    })

    test('from our own webhook, or any bot, is ignored', async () => {
      await start()
      const channel = channelOf('Kira')
      const webhookId = running?.store.get('Kira')?.webhookId ?? ''
      // A webhook post carries the persona's name and the webhook id; its author id is the
      // webhook's. An allowed author id is used here to be sure the webhook check is what drops it.
      gateway.emit({ channelId: channel, authorId: NINA, isBot: true, webhookId })
      gateway.emit({ channelId: channel, authorId: NINA, isBot: false, webhookId })
      gateway.emit({ channelId: channel, authorId: 'other-bot', isBot: true })
      await Bun.sleep(50)
      expect(agentApi.requests).toHaveLength(0)
      expect(discord.messages).toHaveLength(0)
    })

    test('in a channel that is no agent’s is ignored', async () => {
      await start()
      gateway.emit({ channelId: '424242' })
      await Bun.sleep(50)
      expect(agentApi.requests).toHaveLength(0)
      expect(otherApi.requests).toHaveLength(0)
    })

    test('a long reply is split into 2000-character messages', async () => {
      const long = `${'a'.repeat(1500)}\n\n${'b'.repeat(1500)}\n\n${'c'.repeat(1500)}`
      agentApi.script = () => [{ t: 'run_end', v: { content: long, aborted: false } }]
      await start()
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live().length === 3)
      await Bun.sleep(20)
      const contents = live().map((m) => m.content)
      expect(contents).toEqual(['a'.repeat(1500), 'b'.repeat(1500), 'c'.repeat(1500)])
      for (const m of live()) {
        expect(m.content.length).toBeLessThanOrEqual(2000)
        expect(m.username).toBe('Kira (test)')
        expect(m.allowedMentions).toEqual({ parse: [] })
      }
    })

    test('an agent error is posted as the persona instead of silence', async () => {
      agentApi.script = () => [{ t: 'error', v: 'model server down' }]
      await start()
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live().length === 1)
      expect(live()[0]?.content).toBe('⚠️ model server down')
      expect(live()[0]?.username).toBe('Kira (test)')
    })
  })

  describe('streaming', () => {
    test('posts the first text, edits the message as more arrives, then edits in the final reply', async () => {
      agentApi.script = () => [
        { t: 'run_start', v: { message: 'hi' } },
        { t: 'token', v: 'Hel' },
        { wait: 80 },
        { t: 'token', v: 'lo wor' },
        { wait: 80 },
        { t: 'token', v: 'ld' },
        { wait: 30 },
        { t: 'run_end', v: { content: 'Hello world!', aborted: false } },
      ]
      await start({ editIntervalMs: 20 })
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live()[0]?.content === 'Hello world!')
      expect(live()).toHaveLength(1)
      const history = live()[0]?.history ?? []
      expect(history[0]).toBe('Hel')
      expect(history).toContain('Hello wor')
      expect(history.at(-1)).toBe('Hello world!')
      expect(discord.calls.filter((c) => c.method === 'PATCH').length).toBeGreaterThanOrEqual(2)
    })

    test('edits are throttled to the edit interval', async () => {
      const tokens = Array.from({ length: 40 }, (_, i) => [
        { t: 'token', v: `${i} ` },
        { wait: 5 },
      ]).flat()
      agentApi.script = () => [...tokens, { t: 'run_end', v: { content: 'done', aborted: false } }]
      await start({ editIntervalMs: 150 })
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live()[0]?.content === 'done')
      // ~200ms of tokens at one sync per 150ms: the first post, an edit or two, the final edit.
      const edits = discord.calls.filter((c) => c.method === 'PATCH').length
      expect(edits).toBeLessThanOrEqual(3)
      expect(
        discord.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/webhooks/')),
      ).toHaveLength(1)
    })

    test('text before a tool call that the final reply drops leaves no stray message', async () => {
      agentApi.script = () => [
        { t: 'token', v: `${'x'.repeat(1900)}\n\n${'y'.repeat(500)}` },
        { wait: 60 },
        { t: 'tool', v: [{ name: 'web_search', args: '{}' }] },
        { t: 'token', v: 'short answer' },
        { wait: 60 },
        { t: 'run_end', v: { content: 'short answer', aborted: false } },
      ]
      await start({ editIntervalMs: 10 })
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live().length === 1 && live()[0]?.content === 'short answer')
      expect(discord.messages.filter((m) => m.isDeleted)).toHaveLength(1)
    })

    test('formats Discord-unsupported markup in webhook replies', async () => {
      const md = '#### Notes\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nSee [x](file:///tmp/x.ts)'
      agentApi.script = () => [{ t: 'run_end', v: { content: md, aborted: false } }]
      await start({ editIntervalMs: 10 })
      gateway.emit({ channelId: channelOf('Kira') })
      await waitFor(() => live().length === 1 && live()[0]?.content.includes('**Notes**'))
      expect(live()[0]?.content).toContain('```\nA │ B')
      expect(live()[0]?.content).toContain('See x')
      expect(live()[0]?.content).not.toContain('file://')
    })
  })
})
