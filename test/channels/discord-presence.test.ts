import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { publish, resetSessionEvents, type SessionEvent } from '../../src/agent/session-events'
import { DiscordChannel } from '../../src/channels/discord'
import * as discordCommands from '../../src/channels/discord-commands'
import {
  createDiscordPresence,
  type PresenceData,
  presenceForEvent,
  presenceForTool,
  startDiscordPresence,
} from '../../src/channels/discord-presence'

/** A fake ClientUser that records every presence it is given, as its custom-status text. */
function fakeUser(): { calls: Array<string | undefined>; setPresence(d: PresenceData): void } {
  const calls: Array<string | undefined> = []
  return {
    calls,
    setPresence(data: PresenceData) {
      calls.push(data.activities[0]?.state)
    },
  }
}

/** A clock tests move by hand; timers still run on the real one, so flushes are awaited. */
function clock(): { now: () => number; advance(ms: number): void } {
  let t = 1_000_000
  return { now: () => t, advance: (ms) => void (t += ms) }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const start: SessionEvent = { t: 'run_start', v: { message: 'hi' } }
const tool = (name: string, args: string): SessionEvent => ({ t: 'tool', v: [{ name, args }] })
const end: SessionEvent = {
  t: 'run_end',
  v: {
    content: '',
    input_tokens: 0,
    output_tokens: 0,
    turns: 1,
    duration_ms: 1,
    aborted: false,
    awaiting: false,
  },
}

afterEach(() => resetSessionEvents())

describe('presence categories', () => {
  test('known tools map to fixed phrases', () => {
    expect(presenceForTool('read_file')).toBe('Reading a file')
    expect(presenceForTool('glob_files')).toBe('Looking through files')
    expect(presenceForTool('execute_command')).toBe('Running a shell command')
    expect(presenceForTool('code_agent')).toBe('Working with the code agent')
    expect(presenceForTool('web_research')).toBe('Researching on the web')
    expect(presenceForTool('gh_pr_view')).toBe('Checking GitHub')
    expect(presenceForTool('git_commit')).toBe('Working in git')
    expect(presenceForTool('memory_search')).toBe('Checking her memory')
  })

  test('an unknown tool is "Working", never its name', () => {
    expect(presenceForTool('niku_generate')).toBe('Working')
    expect(presenceForTool('toString')).toBe('Working')
  })

  test('generating is Thinking or Writing; bookkeeping events are not activities', () => {
    expect(presenceForEvent(start)).toBe('Thinking')
    expect(presenceForEvent({ t: 'reasoning', v: 'secret plan' })).toBe('Thinking')
    expect(presenceForEvent({ t: 'token', v: 'hello' })).toBe('Writing')
    expect(presenceForEvent({ t: 'inject', v: 'psst' })).toBeUndefined()
    expect(presenceForEvent({ t: 'security', v: 'blocked' })).toBeUndefined()
  })
})

describe('arguments never leak', () => {
  test('a tool call with a secret and a path in its args shows neither', () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now })
    const secret = 'sk-live-9f8e7d6c5b4a3210SECRET'
    const path = '/home/alice/private/repo/.env'
    const args = JSON.stringify({ command: `cat ${path} && echo ${secret}`, path, token: secret })
    presence.observe('s1', start)
    for (const name of ['execute_command', 'read_file', 'mcp_custom_thing', `tool_${secret}`]) {
      presence.refresh()
      presence.observe('s1', tool(name, args))
      presence.refresh()
    }
    presence.observe('s1', {
      t: 'tool_done',
      v: { name: 'read_file', success: true, args, output: `${secret} ${path}` },
    })
    presence.refresh()
    presence.observe('s1', { t: 'token', v: secret })
    presence.refresh()
    expect(user.calls.length).toBeGreaterThan(0)
    for (const text of user.calls) {
      expect(text ?? '').not.toContain(secret)
      expect(text ?? '').not.toContain('SECRET')
      expect(text ?? '').not.toContain(path)
      expect(text ?? '').not.toContain('alice')
      expect(text ?? '').not.toContain('.env')
    }
  })
})

describe('busy across runs', () => {
  test('overlapping runs stay busy until the last ends; the latest activity wins', () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now, minIntervalMs: 0 })
    presence.observe('chat', start)
    presence.observe('task:1', start)
    presence.observe('task:1', tool('git_status', '{}'))
    presence.observe('chat', tool('read_file', '{}'))
    expect(user.calls.at(-1)).toBe('Reading a file')
    presence.observe('chat', end)
    // task:1 is still running: no return to idle.
    expect(user.calls.at(-1)).toBe('Reading a file')
    presence.observe('task:1', tool('code_agent', '{}'))
    expect(user.calls.at(-1)).toBe('Working with the code agent')
    presence.observe('task:1', end)
    expect(user.calls.at(-1)).toBeUndefined()
  })

  test('an error or an aborted run returns to idle', () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, {
      now: c.now,
      minIntervalMs: 0,
      idleText: 'Idle',
    })
    presence.observe('a', start)
    presence.observe('a', tool('execute_command', '{}'))
    presence.observe('a', { t: 'error', v: 'boom' })
    expect(user.calls.at(-1)).toBe('Idle')
    presence.observe('b', start)
    expect(user.calls.at(-1)).toBe('Thinking')
    presence.observe('b', { ...end, v: { ...end.v, aborted: true } } as SessionEvent)
    expect(user.calls.at(-1)).toBe('Idle')
  })

  test('an event for a session with no run started does not mark the bot busy', () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, {
      now: c.now,
      minIntervalMs: 0,
      idleText: 'Idle',
    })
    presence.refresh()
    presence.observe('ghost', tool('execute_command', '{}'))
    presence.observe('ghost', { t: 'token', v: 'hi' })
    presence.observe('ghost', { t: 'reasoning', v: 'hmm' })
    expect(user.calls).toEqual(['Idle'])
    // A real run afterwards ends back at idle: the ghost session holds nothing open.
    presence.observe('real', start)
    presence.observe('real', end)
    expect(user.calls).toEqual(['Idle', 'Thinking', 'Idle'])
  })

  test('a late event after run_end does not leave the bot stuck busy', () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now, minIntervalMs: 0 })
    presence.observe('a', start)
    presence.observe('a', end)
    expect(user.calls).toEqual(['Thinking', undefined])
    presence.observe('a', tool('read_file', '{}'))
    presence.observe('a', {
      t: 'tool_done',
      v: { name: 'read_file', success: true, args: '', output: '' },
    })
    expect(user.calls).toEqual(['Thinking', undefined])
    // A late event for an ended session must not overwrite a live run's activity either.
    presence.observe('b', start)
    presence.observe('b', tool('gh_pr_view', '{}'))
    presence.observe('a', tool('execute_command', '{}'))
    expect(user.calls.at(-1)).toBe('Checking GitHub')
    presence.observe('b', end)
    expect(user.calls.at(-1)).toBeUndefined()
    // The same session id can start a fresh run.
    presence.observe('a', start)
    expect(user.calls.at(-1)).toBe('Thinking')
  })

  test('a failing setPresence never throws into the run', () => {
    const presence = createDiscordPresence(
      () => ({
        setPresence() {
          throw new Error('rate limited')
        },
      }),
      { minIntervalMs: 0 },
    )
    expect(() => presence.observe('a', start)).not.toThrow()
    const rejecting = createDiscordPresence(
      () => ({ setPresence: () => Promise.reject(new Error('gone')) }),
      { minIntervalMs: 0 },
    )
    expect(() => rejecting.observe('a', start)).not.toThrow()
  })
})

describe('rate limiting', () => {
  test('a burst coalesces into one update and the final idle state is flushed', async () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now, minIntervalMs: 40 })
    presence.observe('a', start) // leading edge: sent now
    expect(user.calls).toEqual(['Thinking'])
    for (const name of ['read_file', 'git_diff', 'execute_command', 'web_search']) {
      presence.observe('a', tool(name, '{}'))
    }
    presence.observe('a', end)
    // Nothing more inside the window.
    expect(user.calls).toEqual(['Thinking'])
    await sleep(80)
    // One flush, carrying the latest state: idle.
    expect(user.calls).toEqual(['Thinking', undefined])
    presence.stop()
  })

  test('a burst that ends busy flushes its latest activity once', async () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now, minIntervalMs: 40 })
    presence.observe('a', start)
    presence.observe('a', tool('read_file', '{}'))
    presence.observe('a', tool('gh_pr_view', '{}'))
    await sleep(80)
    expect(user.calls).toEqual(['Thinking', 'Checking GitHub'])
    presence.stop()
  })

  test('a burst that returns to what is shown sends nothing more', async () => {
    const user = fakeUser()
    const c = clock()
    const presence = createDiscordPresence(() => user, { now: c.now, minIntervalMs: 40 })
    presence.observe('a', start)
    presence.observe('a', tool('read_file', '{}'))
    presence.observe('a', {
      t: 'tool_done',
      v: { name: 'read_file', success: true, args: '', output: '' },
    })
    await sleep(80)
    expect(user.calls).toEqual(['Thinking'])
    presence.stop()
  })
})

describe('startDiscordPresence', () => {
  test('follows the session bus when enabled', () => {
    const user = fakeUser()
    const presence = startDiscordPresence({ enabled: true }, () => user, { minIntervalMs: 0 })
    publish('discord:dm:1', start)
    publish('discord:dm:1', tool('web_search', '{"query":"my secret"}'))
    publish('discord:dm:1', end)
    expect(user.calls).toEqual(['Thinking', 'Searching the web', undefined])
    presence?.stop()
    publish('discord:dm:1', start)
    expect(user.calls).toHaveLength(3)
  })

  test('no config: off, never touches presence', () => {
    const user = fakeUser()
    const presence = startDiscordPresence(undefined, () => user, { minIntervalMs: 0 })
    expect(presence).toBeUndefined()
    publish('discord:dm:1', start)
    publish('discord:dm:1', end)
    expect(user.calls).toEqual([])
  })

  test('disabled: never touches presence', () => {
    const user = fakeUser()
    const presence = startDiscordPresence({ enabled: false }, () => user, { minIntervalMs: 0 })
    expect(presence).toBeUndefined()
    publish('discord:dm:1', start)
    publish('discord:dm:1', tool('read_file', '{}'))
    publish('discord:dm:1', end)
    expect(user.calls).toEqual([])
  })

  test('idle_text is shown on refresh before any run', () => {
    const user = fakeUser()
    const presence = startDiscordPresence({ enabled: true, idleText: 'Idle' }, () => user)
    presence?.refresh()
    expect(user.calls).toEqual(['Idle'])
    presence?.stop()
  })
})

describe('presence on (re)connect', () => {
  test('every ClientReady refreshes the presence, not just the first', () => {
    const register = spyOn(discordCommands, 'registerApplicationCommands').mockResolvedValue()
    try {
      const channel = new DiscordChannel(() => ({}) as never, {
        token: 't',
        allowedChannels: [],
        allowedUsers: [],
        ownerUsers: [],
        passiveChannels: [],
        presence: { enabled: true, idleText: 'Idle' },
      } as never)
      const user = fakeUser()
      const presence = startDiscordPresence({ enabled: true, idleText: 'Idle' }, () => user)
      // A fake client with discord.js's semantics: a once() listener is dropped after one emit.
      const handlers = new Map<string, Array<(arg: unknown) => void>>()
      const on = (event: string, handler: (arg: unknown) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      }
      const once = (event: string, handler: (arg: unknown) => void) => {
        const wrapped = (arg: unknown) => {
          handlers.set(
            event,
            (handlers.get(event) ?? []).filter((h) => h !== wrapped),
          )
          handler(arg)
        }
        on(event, wrapped)
      }
      const emit = (event: string, arg: unknown) => {
        for (const handler of [...(handlers.get(event) ?? [])]) handler(arg)
      }
      const client = { on, once }
      const internals = channel as unknown as {
        presence: unknown
        setupEventHandlers(client: unknown, events: Record<string, string>): void
      }
      internals.presence = presence
      internals.setupEventHandlers(client, new Proxy({}, { get: (_t, key) => String(key) }))
      const readyClient = { user: { tag: 'egirl#0001', id: '1' } }
      // First login: ClientReady once, presence refresh via the dedicated handler.
      emit('ClientReady', readyClient)
      expect(user.calls).toEqual([]) // ClientReady does not itself refresh presence
      emit('ShardReady', null)
      expect(user.calls).toEqual(['Idle'])
      emit('ShardResume', null)
      expect(user.calls).toEqual(['Idle', 'Idle'])
      // Commands are registered once, not on every shard event.
      expect(register).toHaveBeenCalledTimes(1)
      presence?.stop()
    } finally {
      register.mockRestore()
    }
  })
})
