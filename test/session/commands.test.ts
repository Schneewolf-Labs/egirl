/**
 * Slash commands.
 *
 * One dispatcher serves the terminal, the console and every chat channel, so what a command
 * does is pinned once here. The scope decides what is available: the agent-level commands
 * work everywhere, the terminal-only ones say so rather than pretending.
 */

import { describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import type { ThinkingConfig } from '../../src/providers/types'
import { CONTINUE_PROMPT, handleCommand, isCommand } from '../../src/session/commands'
import { SessionController } from '../../src/session/controller'
import { makeVerbosityStore } from '../../src/session/verbosity'

function fakeAgent(configLevel: ThinkingConfig['level'] = 'medium', running = false): AgentLoop {
  let override: ThinkingConfig['level'] | undefined
  return {
    isRunning: () => running,
    setThinking(level: ThinkingConfig['level'] | undefined) {
      override = level
    },
    getThinking() {
      return override
        ? { level: override, source: 'session' }
        : { level: configLevel, source: 'config' }
    },
    async contextStatus() {
      return {
        sessionId: 'cli:default',
        contextLength: 32768,
        systemPromptTokens: 4000,
        messageCount: 12,
        messageTokens: 9000,
        summaryTokens: 1200,
        totalUsed: 14200,
        available: 18568,
        utilization: 0.43,
        hasSummary: true,
      }
    },
  } as unknown as AgentLoop
}

describe('what counts as a command', () => {
  test('plain text is not a command', async () => {
    expect((await handleCommand('hello there', { agent: fakeAgent() })).handled).toBe(false)
  })

  test('a path is a sentence about a path, not a mistyped command', async () => {
    const r = await handleCommand('/etc/hosts has the wrong entry', { agent: fakeAgent() })
    expect(r.handled).toBe(false)
  })

  test('isCommand lets a channel spot one before its turn queue does', () => {
    expect(isCommand('/status')).toBe(true)
    expect(isCommand('/think off')).toBe(true)
    expect(isCommand('/etc/hosts')).toBe(false)
    expect(isCommand('status?')).toBe(false)
  })

  test('an unknown command is reported, not sent to the model', async () => {
    // A mistyped command silently becoming a chat message is confusing in a way an error is not.
    const r = await handleCommand('/mxturns 50', { agent: fakeAgent() })
    expect(r.handled).toBe(true)
    expect(r.message).toContain('unknown command')
  })

  test('is case-insensitive and tolerates trailing space', async () => {
    const session = new SessionController()
    await handleCommand('/AUTO  ', { agent: fakeAgent(), session })
    expect(session.get().mode).toBe('auto')
  })
})

describe('/think', () => {
  test('off, on and default move the session setting on the agent', async () => {
    const agent = fakeAgent('medium')
    expect((await handleCommand('/think off', { agent })).message).toBe(
      '🧠 thinking: medium (config) → off (session)',
    )
    expect(agent.getThinking()).toEqual({ level: 'off', source: 'session' })

    await handleCommand('/think on', { agent })
    expect(agent.getThinking().level).not.toBe('off')

    await handleCommand('/think default', { agent })
    expect(agent.getThinking()).toEqual({ level: 'medium', source: 'config' })
  })

  test('with no argument it reports the current level and usage', async () => {
    const r = await handleCommand('/think', { agent: fakeAgent('off') })
    expect(r.message).toContain('thinking: off (config)')
    expect(r.message).toContain('usage:')
  })

  test('rejects an unknown level without changing anything', async () => {
    const agent = fakeAgent()
    const r = await handleCommand('/think maybe', { agent })
    expect(r.message).toContain('usage:')
    expect(agent.getThinking().source).toBe('config')
  })
})

describe('/status', () => {
  test('answers busy or idle without touching the model', async () => {
    const idle = await handleCommand('/status', { agent: fakeAgent('medium') })
    expect(idle.message).toBe('🟢 idle · cli:default · context 43% · thinking medium (config)')
    const busy = await handleCommand('/status', { agent: fakeAgent('medium', true) })
    expect(busy.message).toStartWith('⏳ running')
  })
})

describe('/markdown', () => {
  test('toggles reply rendering for the session, and takes on/off', async () => {
    const session = new SessionController()
    expect(session.get().renderMarkdown).toBe(true)
    await handleCommand('/markdown off', { agent: fakeAgent(), session })
    expect(session.get().renderMarkdown).toBe(false)
    await handleCommand('/markdown', { agent: fakeAgent(), session })
    expect(session.get().renderMarkdown).toBe(true)
  })
})

describe('/stats', () => {
  test('toggles the status-line numbers, and takes on/off', async () => {
    const session = new SessionController()
    expect(session.get().showStats).toBe(true)
    await handleCommand('/stats', { agent: fakeAgent(), session })
    expect(session.get().showStats).toBe(false)
    await handleCommand('/stats on', { agent: fakeAgent(), session })
    expect(session.get().showStats).toBe(true)
    const off = await handleCommand('/stats off', { agent: fakeAgent(), session })
    expect(off.message).toContain('showStats: true → false')
  })

  test('is terminal-only', async () => {
    const r = await handleCommand('/stats', { agent: fakeAgent() })
    expect(r.message).not.toContain('showStats')
  })
})

describe('/continue', () => {
  test('is a turn, not a reply: it carries on a capped run on any surface', async () => {
    const r = await handleCommand('/continue', { agent: fakeAgent() })
    expect(r.handled).toBe(true)
    expect(r.message).toBeUndefined()
    expect(r.turn).toBe(CONTINUE_PROMPT)
  })

  test('is marked as harness-written, so it runs with no proactive recall', async () => {
    const r = await handleCommand('/continue', { agent: fakeAgent() })
    expect(r.isHarnessTurn).toBe(true)
  })

  test('is listed in /help', async () => {
    const r = await handleCommand('/help', { agent: fakeAgent() })
    expect(r.message).toContain('/continue')
  })
})

describe('/context and /settings', () => {
  test('/context summarizes the window in plain text', async () => {
    const r = await handleCommand('/context', { agent: fakeAgent() })
    expect(r.message).toContain('📊 context 43% ▓▓▓▓░░░░░░ 14,200 / 32,768')
    expect(r.message).toContain('12 messages')
    expect(r.message).toContain('compacted')
  })

  test('/context reports the prompt the model last saw, not the stored history', async () => {
    const base = fakeAgent()
    const status = await base.contextStatus()
    const agent = {
      ...base,
      contextStatus: async () => ({ ...status, totalUsed: 45000, lastPromptTokens: 29800 }),
    } as unknown as AgentLoop
    const r = await handleCommand('/context', { agent })
    expect(r.message).toContain('📊 context 91% ▓▓▓▓▓▓▓▓▓░ 29,800 / 32,768')
    expect(r.message).toContain('stored history ~45,000t')
    expect(r.message).toContain('available ~2,968t')
    const s = await handleCommand('/status', { agent })
    expect(s.message).toContain('context 91%')
  })

  test('/context and /status say a hosted harness manages its own window', async () => {
    const base = fakeAgent()
    const status = await base.contextStatus()
    const agent = {
      ...base,
      contextStatus: async () => ({
        ...status,
        utilization: 0.95,
        lastPromptTokens: 48000,
        managedBy: 'claude',
      }),
    } as unknown as AgentLoop
    const r = await handleCommand('/context', { agent })
    expect(r.message).toContain('📊 context managed by Claude')
    expect(r.message).toContain('compacts automatically')
    expect(r.message).toContain("egirl's limit does not apply")
    expect(r.message).toContain('last prompt 48,000t')
    expect(r.message).toContain('system prompt ~4,000t · 12 messages')
    expect(r.message).not.toContain('%')
    expect(r.message).not.toContain('available')
    const s = await handleCommand('/status', { agent })
    expect(s.message).toBe(
      '🟢 idle · cli:default · context managed by Claude · thinking medium (config)',
    )
  })

  test('/settings shows only what the surface has', async () => {
    const agent = fakeAgent()
    const bare = (await handleCommand('/settings', { agent })).message ?? ''
    // A chat channel: one code block, so the columns stay aligned in Discord and Matrix.
    expect(bare).toStartWith('```\n⚡ Now (by command; back to config on restart)\n')
    expect(bare).toEndWith('\n```')
    expect(bare).toContain('thinking        medium · config  /think <on|off|default>')
    expect(bare).toContain('📄 At startup (edit egirl.toml / egirl.d, then restart)')
    expect(bare).not.toContain('changed since startup')
    expect(bare).not.toContain('max turns')
    const withSession = await handleCommand('/settings', {
      agent,
      session: new SessionController(),
    })
    // The terminal is monospace already: no fence.
    expect(withSession.message).toStartWith('⚡ Now')
    expect(withSession.message).toMatch(/ {2}max turns +40 +\/maxturns <1-500>/)
    expect(withSession.message).toMatch(/ {2}mode +ask at the turn cap +\/auto/)
  })
})

describe('terminal-only commands', () => {
  test('/maxturns changes the cap mid-session', async () => {
    const session = new SessionController()
    const r = await handleCommand('/maxturns 50', { agent: fakeAgent(), session })
    expect(r.handled).toBe(true)
    expect(session.get().maxTurns).toBe(50)
  })

  test('/maxturns rejects nonsense instead of silently accepting it', async () => {
    const session = new SessionController()
    for (const bad of ['/maxturns 0', '/maxturns -1', '/maxturns abc', '/maxturns 9999']) {
      await handleCommand(bad, { agent: fakeAgent(), session })
    }
    expect(session.get().maxTurns).toBe(40)
  })

  test('/auto and /reasoning toggle', async () => {
    const session = new SessionController()
    const scope = { agent: fakeAgent(), session }
    await handleCommand('/auto', scope)
    expect(session.get().mode).toBe('auto')
    await handleCommand('/reasoning', scope)
    expect(session.get().showReasoning).toBe(false)
  })

  test('/clear asks for a clean screen and leaves the queue alone, saying what is in it', async () => {
    const session = new SessionController()
    session.enqueue('x')
    session.enqueue('y')
    const r = await handleCommand('/clear', { agent: fakeAgent(), session })
    expect(r.clearScreen).toBe(true)
    expect(r.message).toBe('📥 2 messages still queued · /queue clear drops them')
    expect(session.peek().map((m) => m.text)).toEqual(['x', 'y'])
  })

  test('/clear with nothing queued just clears', async () => {
    const r = await handleCommand('/clear', {
      agent: fakeAgent(),
      session: new SessionController(),
    })
    expect(r).toEqual({ handled: true, clearScreen: true })
  })

  test('/quit signals exit', async () => {
    const r = await handleCommand('/quit', { agent: fakeAgent(), session: new SessionController() })
    expect(r.quit).toBe(true)
  })

  test('are refused, not ignored, on a surface without a session', async () => {
    for (const cmd of ['/auto', '/maxturns 5', '/reasoning', '/queue', '/clear', '/quit']) {
      const r = await handleCommand(cmd, { agent: fakeAgent() })
      expect(r.handled).toBe(true)
      expect(r.quit).toBeUndefined()
      expect(r.message).toContain('only available in the terminal')
    }
  })

  test('/help lists the terminal commands only where they work', async () => {
    const agent = fakeAgent()
    const room = (await handleCommand('/help', { agent })).message ?? ''
    expect(room).toContain('/think')
    expect(room).not.toContain('/maxturns')
    const tty = (await handleCommand('/help', { agent, session: new SessionController() })).message
    expect(tty).toContain('/maxturns')
  })
})

describe('verbosity commands (/tools, /reasoning, /verbose, /quiet)', () => {
  test('/tools toggles the tool-call lines via the store', async () => {
    const verbosity = makeVerbosityStore()
    const r = await handleCommand('/tools off', { agent: fakeAgent(), verbosity })
    expect(r.handled).toBe(true)
    expect(r.message).toContain('hidden')
    expect(verbosity.get().tools).toBe(false)
    await handleCommand('/tools on', { agent: fakeAgent(), verbosity })
    expect(verbosity.get().tools).toBe(true)
    await handleCommand('/tools', { agent: fakeAgent(), verbosity }) // bare toggles
    expect(verbosity.get().tools).toBe(false)
  })

  test('/reasoning on a chat surface uses the verbosity store', async () => {
    const verbosity = makeVerbosityStore()
    await handleCommand('/reasoning on', { agent: fakeAgent(), verbosity })
    expect(verbosity.get().thinking).toBe(true)
    await handleCommand('/reasoning off', { agent: fakeAgent(), verbosity })
    expect(verbosity.get().thinking).toBe(false)
  })

  test('/reasoning still prefers the terminal session when present', async () => {
    const session = new SessionController()
    await handleCommand('/reasoning', { agent: fakeAgent(), session })
    expect(session.get().showReasoning).toBe(false)
  })

  test('/verbose and /quiet set both switches at once', async () => {
    const verbosity = makeVerbosityStore()
    await handleCommand('/verbose', { agent: fakeAgent(), verbosity })
    expect(verbosity.get()).toEqual({ tools: true, thinking: true })
    await handleCommand('/quiet', { agent: fakeAgent(), verbosity })
    expect(verbosity.get()).toEqual({ tools: false, thinking: false })
  })

  test('/tools is refused where there is no verbosity store', async () => {
    const r = await handleCommand('/tools on', { agent: fakeAgent() })
    expect(r.handled).toBe(true)
    expect(r.message).toContain('not available here')
  })

  test('/help lists verbosity commands only where the store exists', async () => {
    const withStore =
      (await handleCommand('/help', { agent: fakeAgent(), verbosity: makeVerbosityStore() }))
        .message ?? ''
    expect(withStore).toContain('/tools')
    const without = (await handleCommand('/help', { agent: fakeAgent() })).message ?? ''
    expect(without).not.toContain('/tools')
  })

  test('/settings shows the verbosity state when present', async () => {
    const verbosity = makeVerbosityStore({ thinking: true })
    const r = await handleCommand('/settings', { agent: fakeAgent(), verbosity })
    expect(r.message).toMatch(/tool lines +on +\/tools <on\|off>/)
    expect(r.message).toMatch(/reasoning +on +\/reasoning <on\|off>/)
  })

  test('/settings names config files changed since startup', async () => {
    const r = await handleCommand('/settings', {
      agent: fakeAgent(),
      configDrift: { changed: () => ['egirl.d/jaeger.toml (edited)'] },
    })
    expect(r.message).toContain(
      '⚠️ changed since startup, restart to apply: egirl.d/jaeger.toml (edited)',
    )
  })
})

/* ---- custom commands: a skill with an `egirl.command` block ---- */

import { customCommands } from '../../src/session/commands'
import type { Skill } from '../../src/skills/types'

function skill(
  name: string,
  command: Record<string, unknown> | undefined,
  content = `# ${name}\nDo the ${name} thing.`,
): Skill {
  return {
    name,
    description: `${name} skill`,
    content,
    metadata: command ? { egirl: { command } } : {},
    baseDir: `/skills/${name}`,
    enabled: true,
  }
}

describe('custom commands from skills', () => {
  const skills = [
    skill('Draw', { description: 'Draw a picture', args: 'what to draw' }),
    skill('Git Ops', { name: 'git', permission: 'owner' }),
    skill('plain', undefined),
    skill('Status Report', { name: 'status' }), // must not shadow the built-in
  ]

  test('the registry comes from skills that declare a command; names default to the slug', () => {
    const cmds = customCommands(skills)
    expect(cmds.map((c) => c.name)).toEqual(['draw', 'git'])
    const draw = cmds.find((c) => c.name === 'draw')
    expect(draw?.description).toBe('Draw a picture')
    expect(draw?.args).toBe('what to draw')
    expect(draw?.permission).toBe('everyone')
    expect(cmds.find((c) => c.name === 'git')?.permission).toBe('owner')
    expect(cmds.find((c) => c.name === 'git')?.description).toBe('Git Ops skill')
  })

  test('invoking one expands into a turn carrying the skill and the arguments, not a reply', async () => {
    const r = await handleCommand('/draw a cat in a hat', { agent: fakeAgent(), skills })
    expect(r.handled).toBe(true)
    expect(r.message).toBeUndefined()
    expect(r.turn).toMatch(/Do the Draw thing\./)
    expect(r.turn).toMatch(/a cat in a hat/)
    expect(r.turn).toMatch(/\/draw/)
  })

  test('without arguments the turn still carries the skill and says so', async () => {
    const r = await handleCommand('/draw', { agent: fakeAgent(), skills })
    expect(r.handled).toBe(true)
    expect(r.turn).toMatch(/Do the Draw thing\./)
    expect(r.turn).toMatch(/what to draw/)
  })

  test('a built-in always wins over a custom command with the same name', async () => {
    const r = await handleCommand('/status', { agent: fakeAgent(), skills })
    expect(r.turn).toBeUndefined()
    expect(r.message).toMatch(/idle|running/)
  })

  test('permission: everyone / allowed / owner, decided by the caller the channel supplies', async () => {
    const guest = { userId: 'u1', allowed: false, owner: false }
    const member = { userId: 'u2', allowed: true, owner: false }
    const owner = { userId: 'u3', allowed: true, owner: true }
    const gated = [
      skill('draw', { permission: 'allowed' }),
      skill('git', { permission: 'owner' }),
      skill('hi', {}),
    ]
    expect(
      (await handleCommand('/hi', { agent: fakeAgent(), skills: gated, caller: guest })).turn,
    ).toBeDefined()
    const denied = await handleCommand('/draw x', {
      agent: fakeAgent(),
      skills: gated,
      caller: guest,
    })
    expect(denied.handled).toBe(true)
    expect(denied.turn).toBeUndefined()
    expect(denied.message).toMatch(/🔒/)
    expect(
      (await handleCommand('/draw x', { agent: fakeAgent(), skills: gated, caller: member })).turn,
    ).toBeDefined()
    expect(
      (await handleCommand('/git', { agent: fakeAgent(), skills: gated, caller: member })).message,
    ).toMatch(/🔒/)
    expect(
      (await handleCommand('/git', { agent: fakeAgent(), skills: gated, caller: owner })).turn,
    ).toBeDefined()
  })

  test('no caller means the terminal, which is the owner', async () => {
    const r = await handleCommand('/git', {
      agent: fakeAgent(),
      skills: [skill('git', { permission: 'owner' })],
    })
    expect(r.turn).toBeDefined()
  })

  test('/help lists custom commands with their descriptions and who may use them', async () => {
    const r = await handleCommand('/help', { agent: fakeAgent(), skills })
    expect(r.message).toMatch(/\/draw <what to draw> — Draw a picture/)
    expect(r.message).toMatch(/\/git — Git Ops skill \(owner\)/)
  })

  test('an unknown command is still reported when skills are present', async () => {
    const r = await handleCommand('/nope', { agent: fakeAgent(), skills })
    expect(r.handled).toBe(true)
    expect(r.message).toMatch(/unknown/i)
  })
})

describe('built-in command permission', () => {
  // A public Discord server: strangers must not change the session's thinking level or read
  // its context, but /help is how they find out what the talent does.
  const guest = { userId: 'g', allowed: true, owner: false }
  const owner = { userId: 'o', allowed: true, owner: true }

  test('a channel can make the session built-ins owner-only; /help stays open', async () => {
    const agent = fakeAgent()
    for (const c of ['/think on', '/status', '/context', '/settings']) {
      const r = await handleCommand(c, { agent, caller: guest, builtinPermission: 'owner' })
      expect(r.message).toMatch(/🔒/)
    }
    expect(agent.getThinking()).toEqual({ level: 'medium', source: 'config' })
    const help = await handleCommand('/help', { agent, caller: guest, builtinPermission: 'owner' })
    expect(help.message).not.toMatch(/🔒/)
    const st = await handleCommand('/status', { agent, caller: owner, builtinPermission: 'owner' })
    expect(st.message).not.toMatch(/🔒/)
    await handleCommand('/think off', { agent, caller: owner, builtinPermission: 'owner' })
    expect(agent.getThinking().level).toBe('off')
  })

  test('without a policy, and on the terminal, built-ins stay open as before', async () => {
    expect(
      (await handleCommand('/status', { agent: fakeAgent(), caller: guest })).message,
    ).not.toMatch(/🔒/)
    expect(
      (await handleCommand('/status', { agent: fakeAgent(), builtinPermission: 'owner' })).message,
    ).not.toMatch(/🔒/)
  })

  test('allowed lets the allowed list in and keeps everyone else out', async () => {
    const stranger = { userId: 's', allowed: false, owner: false }
    const scope = (caller: typeof guest) => ({
      agent: fakeAgent(),
      caller,
      builtinPermission: 'allowed' as const,
    })
    expect((await handleCommand('/status', scope(guest))).message).not.toMatch(/🔒/)
    expect((await handleCommand('/status', scope(stranger))).message).toMatch(/🔒/)
  })

  test('/help marks the restricted built-ins', async () => {
    const help = await handleCommand('/help', {
      agent: fakeAgent(),
      caller: guest,
      builtinPermission: 'owner',
    })
    expect(help.message).toMatch(/\/think .*\(owner\)/)
    expect(help.message).not.toMatch(/\/help.*\(owner\)/)
  })
})
