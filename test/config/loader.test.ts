import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join, resolve, sep } from 'path'

describe('Config loading', () => {
  let tmpDir: string
  const originalCwd = process.cwd()
  const originalEnv = { ...process.env }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'egirl-config-test-')).replace(/\\/g, '/')
    delete process.env.DISCORD_TOKEN
  })

  afterEach(() => {
    process.chdir(originalCwd)
    rmSync(tmpDir, { recursive: true, force: true })
    Object.assign(process.env, originalEnv)
  })

  test('config schema exports RuntimeConfig type', async () => {
    const { EgirlConfigSchema } = await import('../../src/config/schema')
    expect(EgirlConfigSchema).toBeDefined()
    expect(EgirlConfigSchema.type).toBe('object')
  })

  test('schema has required top-level sections', async () => {
    const { EgirlConfigSchema } = await import('../../src/config/schema')
    const props = EgirlConfigSchema.properties

    expect(props.workspace).toBeDefined()
    expect(props.local).toBeDefined()
    expect(props.channels).toBeDefined()
    expect(props.skills).toBeDefined()
  })

  test('loadConfig returns a usable config', async () => {
    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.local.endpoint).toBeDefined()
    expect(config.local.contextLength).toBeGreaterThan(0)
    expect(config.local.maxConcurrent).toBeGreaterThan(0)
  })

  test('workspace path is expanded from tilde', async () => {
    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.workspace.path).not.toContain('~')
    expect(config.workspace.path).toContain(homedir())
  })

  test('safety defaults to block mode', async () => {
    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.safety.commandFilter.enabled).toBe(true)
    expect(config.safety.commandFilter.mode).toBe('block')
  })

  test('loads explicit code agent config separately from Claude bridge config', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.claude_code]
permission_mode = "bypassPermissions"
working_dir = "${tmpDir}/claude"

[channels.code_agent]
provider = "codex"
providers = ["codex", "claude"]
permission_mode = "auto"
working_dir = "${tmpDir}/codex"
timeout_ms = 1800000

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.channels.claudeCode?.permissionMode).toBe('bypassPermissions')
    expect(config.channels.claudeCode?.workingDir.endsWith(`${sep}claude`)).toBe(true)
    expect(config.channels.codeAgent?.provider).toBe('codex')
    expect(config.channels.codeAgent?.permissionMode).toBe('auto')
    expect(config.channels.codeAgent?.workingDir.endsWith(`${sep}codex`)).toBe(true)
    expect(config.channels.codeAgent?.timeoutMs).toBe(1_800_000)
    expect(config.channels.codeAgent?.providers).toEqual(['codex', 'claude'])
    expect(config.source.codeAgentUsesClaudeCodeFallback).toBe(false)
  })

  test('bundled skills are on by default and can be turned off for a public instance', async () => {
    process.chdir(tmpDir)
    const toml = (skills: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
${skills}
`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), toml('dirs = ["{workspace}/skills"]'))
    expect(loadConfig().skills.bundled).toBe(true)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      toml('dirs = ["{workspace}/skills"]\nbundled = false'),
    )
    expect(loadConfig().skills.bundled).toBe(false)
  })

  test('[cli] terminal_title defaults on and can be turned off', async () => {
    process.chdir(tmpDir)
    const base = `[workspace]\npath = "${tmpDir}/workspace"\n\n[local]\nendpoint = "http://localhost:8080"\nmodel = "test-model"\n`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    expect(loadConfig().cli.isTerminalTitle).toBe(true)
    writeFileSync(join(tmpDir, 'egirl.toml'), `${base}\n[cli]\nterminal_title = false\n`)
    expect(loadConfig().cli.isTerminalTitle).toBe(false)
  })

  describe('[local] cache_slots', () => {
    const toml = (local: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
${local}
`
    const slotWarnings = (spy: ReturnType<typeof spyOn>) =>
      spy.mock.calls.filter((c) => String(c[1]).includes('cache_slots'))

    test('defaults to max_concurrent, so concurrent sessions get their own slot', async () => {
      process.chdir(tmpDir)
      const { loadConfig } = await import('../../src/config/index')
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('max_concurrent = 3'))
      expect(loadConfig().local.cacheSlots).toBe(3)
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      const local = loadConfig().local
      expect(local.cacheSlots).toBe(local.maxConcurrent)
    })

    test('an explicit value is kept, with a warning when below max_concurrent', async () => {
      process.chdir(tmpDir)
      const { log } = await import('../../src/util/logger')
      const { loadConfig } = await import('../../src/config/index')
      const warn = spyOn(log, 'warn').mockImplementation(() => {})
      try {
        writeFileSync(join(tmpDir, 'egirl.toml'), toml('max_concurrent = 2\ncache_slots = 1'))
        expect(loadConfig().local.cacheSlots).toBe(1)
        expect(slotWarnings(warn)).toHaveLength(1)

        warn.mockClear()
        writeFileSync(join(tmpDir, 'egirl.toml'), toml('max_concurrent = 2\ncache_slots = 4'))
        expect(loadConfig().local.cacheSlots).toBe(4)
        // 0 turns pinning off on purpose (public instances); not a mistake to warn about.
        writeFileSync(join(tmpDir, 'egirl.toml'), toml('max_concurrent = 2\ncache_slots = 0'))
        expect(loadConfig().local.cacheSlots).toBe(0)
        expect(slotWarnings(warn)).toHaveLength(0)
      } finally {
        warn.mockRestore()
      }
    })
  })

  test('a Discord channel can make the built-in commands owner-only', async () => {
    process.chdir(tmpDir)
    process.env.DISCORD_TOKEN = 'test-token'
    const toml = (discord: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.discord]
allowed_channels = ["1"]
${discord}
`
    const { loadConfig } = await import('../../src/config/index')
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      expect(loadConfig().channels.discord?.builtinPermission).toBe('everyone')
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('builtin_permission = "owner"'))
      expect(loadConfig().channels.discord?.builtinPermission).toBe('owner')
    } finally {
      delete process.env.DISCORD_TOKEN
    }
  })

  test('Discord react-only replies and pins default on; team rooms default off', async () => {
    process.chdir(tmpDir)
    process.env.DISCORD_TOKEN = 'test-token'
    const toml = (discord: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.discord]
allowed_channels = ["1"]
${discord}
`
    const { loadConfig } = await import('../../src/config/index')
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      expect(loadConfig().channels.discord?.reactOnlyReplies).toBe(true)
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('react_only_replies = false'))
      expect(loadConfig().channels.discord?.reactOnlyReplies).toBe(false)
      expect(loadConfig().channels.discord?.pins).toBe(true)
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('pins = false'))
      expect(loadConfig().channels.discord?.pins).toBe(false)
      expect(loadConfig().channels.discord?.teamChannels).toEqual([])
      expect(loadConfig().channels.discord?.maxBotHops).toBe(6)
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('team_channels = ["42"]\nmax_bot_hops = 3'))
      expect(loadConfig().channels.discord?.teamChannels).toEqual(['42'])
      expect(loadConfig().channels.discord?.maxBotHops).toBe(3)
    } finally {
      delete process.env.DISCORD_TOKEN
    }
  })

  test('Discord dm_users is unset by default and loads when given', async () => {
    process.chdir(tmpDir)
    process.env.DISCORD_TOKEN = 'test-token'
    const toml = (discord: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.discord]
allowed_channels = ["1", "dm"]
allowed_users = ["*"]
${discord}
`
    const { loadConfig } = await import('../../src/config/index')
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      expect(loadConfig().channels.discord?.dmUsers).toBeUndefined()
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('dm_users = ["222"]'))
      expect(loadConfig().channels.discord?.dmUsers).toEqual(['222'])
      expect(loadConfig().channels.discord?.allowedUsers).toEqual(['*'])
    } finally {
      delete process.env.DISCORD_TOKEN
    }
  })

  test('Discord threads are on by default and can be turned off', async () => {
    process.chdir(tmpDir)
    process.env.DISCORD_TOKEN = 'test-token'
    const toml = (discord: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.discord]
allowed_channels = ["1"]
${discord}
`
    const { loadConfig } = await import('../../src/config/index')
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      expect(loadConfig().channels.discord?.threads).toBe(true)
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('threads = false'))
      expect(loadConfig().channels.discord?.threads).toBe(false)
    } finally {
      delete process.env.DISCORD_TOKEN
    }
  })

  test('Discord presence is off by default and only an explicit enabled = true turns it on', async () => {
    process.chdir(tmpDir)
    process.env.DISCORD_TOKEN = 'test-token'
    const toml = (presence: string) => `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.discord]
allowed_channels = ["1"]
${presence}
`
    const { loadConfig } = await import('../../src/config/index')
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), toml(''))
      expect(loadConfig().channels.discord).toBeDefined()
      expect(loadConfig().channels.discord?.presence).toBeUndefined()
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        toml('[channels.discord.presence]\nidle_text = "Idle"'),
      )
      expect(loadConfig().channels.discord?.presence).toBeUndefined()
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        toml('[channels.discord.presence]\nenabled = false\nidle_text = "Idle"'),
      )
      expect(loadConfig().channels.discord?.presence).toBeUndefined()
      writeFileSync(join(tmpDir, 'egirl.toml'), toml('[channels.discord.presence]\nenabled = true'))
      expect(loadConfig().channels.discord?.presence).toEqual({ enabled: true })
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        toml('[channels.discord.presence]\nenabled = true\nidle_text = "Idle"'),
      )
      expect(loadConfig().channels.discord?.presence).toEqual({ enabled: true, idleText: 'Idle' })
    } finally {
      delete process.env.DISCORD_TOKEN
    }
  })

  test('loads the acp provider and its agent command', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.code_agent]
provider = "acp"
providers = ["acp", "claude"]
acp_command = ["gemini", "--acp"]

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.channels.codeAgent?.provider).toBe('acp')
    expect(config.channels.codeAgent?.providers).toEqual(['acp', 'claude'])
    expect(config.channels.codeAgent?.acpCommand).toEqual(['gemini', '--acp'])
  })

  test('run_code is off by default and reads its [run_code] section', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    const { loadConfig } = await import('../../src/config/index')
    const defaults = loadConfig()
    expect(defaults.tools.runCode).toBe(false)
    expect(defaults.runCode).toEqual({
      languages: ['python'],
      timeoutMs: 10_000,
      memoryMb: 512,
      binaries: {},
    })

    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `${base}
[tools]
run_code = true

[run_code]
languages = ["python"]
timeout_ms = 5000
memory_mb = 256
binaries = { python = "/opt/py/bin/python3" }
`,
    )
    const config = loadConfig()
    expect(config.tools.runCode).toBe(true)
    expect(config.runCode).toEqual({
      languages: ['python'],
      timeoutMs: 5000,
      memoryMb: 256,
      // Paths are resolved, so on Windows this is C:\\opt\\py\\bin\\python3
      binaries: { python: resolve('/opt/py/bin/python3') },
    })
  })

  test('falls back to claude_code for code_agent when explicit config is absent', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[channels.claude_code]
permission_mode = "acceptEdits"
working_dir = "${tmpDir}/bridge"

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.channels.claudeCode?.permissionMode).toBe('acceptEdits')
    expect(config.channels.codeAgent?.provider).toBe('claude')
    expect(config.channels.codeAgent?.permissionMode).toBe('acceptEdits')
    expect(config.channels.codeAgent?.workingDir.endsWith(`${sep}bridge`)).toBe(true)
    expect(config.source.codeAgentUsesClaudeCodeFallback).toBe(true)
  })

  test('conversation.max_turns defaults to 40 and can be raised', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    expect(loadConfig().conversation.maxTurns).toBe(40)

    writeFileSync(join(tmpDir, 'egirl.toml'), `${base}\n[conversation]\nmax_turns = 64\n`)
    expect(loadConfig().conversation.maxTurns).toBe(64)
  })

  test('conversation.turn_timestamps is on by default and can be turned off', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    expect(loadConfig().conversation.turnTimestamps).toBe(true)

    writeFileSync(join(tmpDir, 'egirl.toml'), `${base}\n[conversation]\nturn_timestamps = false\n`)
    expect(loadConfig().conversation.turnTimestamps).toBe(false)
  })

  test('permission supervisor: read-only tier on and memory recall off by default', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    const defaults = loadConfig().permissionSupervisor
    expect(defaults.readOnlyTier).toBe(true)
    expect(defaults.memoryRecall).toBe(false)

    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `${base}\n[permission_supervisor]\nread_only_tier = false\nmemory_recall = true\n`,
    )
    const set = loadConfig().permissionSupervisor
    expect(set.readOnlyTier).toBe(false)
    expect(set.memoryRecall).toBe(true)
  })

  test('permission supervisor escalation: 10 min then continue by default, both settable', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    writeFileSync(join(tmpDir, 'egirl.toml'), base)
    expect(loadConfig().permissionSupervisor.escalation).toEqual({
      timeoutMs: 600000,
      onUnanswered: 'continue',
    })

    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `${base}\n[permission_supervisor.escalation]\ntimeout_ms = 30000\non_unanswered = "halt"\n`,
    )
    expect(loadConfig().permissionSupervisor.escalation).toEqual({
      timeoutMs: 30000,
      onUnanswered: 'halt',
    })
  })

  test('escalation.to: explicit chat target, else a chat report.to, never a peer', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    const to = (extra: string) => {
      writeFileSync(join(tmpDir, 'egirl.toml'), `${base}\n${extra}\n`)
      return loadConfig().permissionSupervisor.escalation.to
    }
    expect(to('[report]\nto = "discord:123"')).toBe('discord:123')
    expect(to('[report]\nto = "peer:hermes"')).toBeUndefined()
    expect(to('[permission_supervisor.escalation]\nto = "xmpp:me@example.com"')).toBe(
      'xmpp:me@example.com',
    )
    expect(to('[permission_supervisor.escalation]\nto = "peer:hermes"')).toBeUndefined()
  })

  test('[principal]: a human chat target with fallback and a limit, never a peer', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    const principal = (extra: string) => {
      writeFileSync(join(tmpDir, 'egirl.toml'), `${base}\n${extra}\n`)
      return loadConfig().principal
    }
    expect(principal('')).toBeUndefined()
    expect(principal('[principal]\nto = "discord:dm:42"')).toEqual({
      to: 'discord:dm:42',
      maxPerHour: 6,
    })
    expect(
      principal(
        '[principal]\nto = "discord:123"\nfallback = "xmpp:me@example.com"\nmax_per_hour = 2',
      ),
    ).toEqual({ to: 'discord:123', fallback: 'xmpp:me@example.com', maxPerHour: 2 })
    expect(principal('[principal]\nto = "peer:hermes"')).toBeUndefined()
    expect(principal('[principal]\nto = "nonsense"')).toBeUndefined()
    // A peer fallback is dropped; the human target stands.
    expect(principal('[principal]\nto = "discord:123"\nfallback = "peer:hermes"')).toEqual({
      to: 'discord:123',
      maxPerHour: 6,
    })
    // mention: a Discord user id (digits), else warned about and ignored.
    expect(principal('[principal]\nto = "discord:123"\nmention = "987654321098765432"')).toEqual({
      to: 'discord:123',
      maxPerHour: 6,
      mention: '987654321098765432',
    })
    expect(principal('[principal]\nto = "discord:123"\nmention = "<@987654321098765432>"')).toEqual(
      { to: 'discord:123', maxPerHour: 6 },
    )
    expect(principal('[principal]\nto = "discord:123"\nmention = "nick"')).toEqual({
      to: 'discord:123',
      maxPerHour: 6,
    })
    // Per profile, like any other section.
    expect(
      principal('[defaults]\nprofile = "lab"\n\n[profiles.lab.principal]\nto = "discord:555"'),
    ).toEqual({ to: 'discord:555', maxPerHour: 6 })
  })

  test('composes profile, persona, and instance config', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[defaults]
workspace_root = "${tmpDir}"

[workspace]
path = "${tmpDir}/base"

[local]
endpoint = "http://localhost:8080"
model = "base-model"
context_length = 8192
max_concurrent = 1

[profiles.remote.local]
endpoint = "http://192.168.8.218:8080"
model = "remote-model"

[profiles.remote.channels.code_agent]
provider = "codex"
permission_mode = "default"

[personas.kira]
theme = "midnight"

[instances.kira-remote]
profile = "remote"
persona = "kira"

[instances.kira-remote.channels.api]
host = "127.0.0.1"
port = 3007

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig({ instance: 'kira-remote' })

    expect(config.source.instance).toBe('kira-remote')
    expect(config.source.profile).toBe('remote')
    expect(config.source.persona).toBe('kira')
    expect(config.workspace.path.endsWith(join('personas', 'kira'))).toBe(true)
    expect(config.theme).toBe('midnight')
    expect(config.local.endpoint).toBe('http://192.168.8.218:8080')
    expect(config.local.model).toBe('remote-model')
    expect(config.channels.codeAgent?.provider).toBe('codex')
    expect(config.channels.codeAgent?.permissionMode).toBe('default')
    expect(config.channels.api?.port).toBe(3007)
  })

  test('uses default instance when no instance option is passed', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[defaults]
instance = "ops"

[workspace]
path = "${tmpDir}/base"

[local]
endpoint = "http://localhost:8080"
model = "base-model"
context_length = 8192
max_concurrent = 1

[instances.ops.workspace]
path = "${tmpDir}/ops"

[instances.ops.local]
model = "ops-model"

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    const config = loadConfig()

    expect(config.source.instance).toBe('ops')
    expect(config.workspace.path.endsWith(`${sep}ops`)).toBe(true)
    expect(config.local.model).toBe('ops-model')
  })

  test('throws for unknown selected instance', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/base"

[local]
endpoint = "http://localhost:8080"
model = "base-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    expect(() => loadConfig({ instance: 'missing' })).toThrow('instance "missing"')
  })

  test('rejects unknown keys in a composition fragment', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[defaults]
profile = "bad"

[workspace]
path = "${tmpDir}/base"

[local]
endpoint = "http://localhost:8080"
model = "base-model"
context_length = 8192
max_concurrent = 1

[profiles.bad]
local_endpoint = "http://192.168.8.218:8080"

[skills]
dirs = ["{workspace}/skills"]
`,
    )

    const { loadConfig } = await import('../../src/config/index')
    expect(() => loadConfig()).toThrow('Invalid profile "bad"')
  })

  test('hosted operators default to no local model when [local] is omitted', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/hosted"

[operator]
provider = "antigravity"
antigravity_path = "/fake/agy_acp_server.par"

[skills]
dirs = ["{workspace}/skills"]
`,
    )
    const { loadConfig } = await import('../../src/config/index')
    const cfg = loadConfig()
    expect(cfg.operator?.provider).toBe('antigravity')
    expect(cfg.local.isNone).toBe(true)
  })

  test('rejects [local] provider = "none" on a local operator', async () => {
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/local-none"

[local]
provider = "none"

[skills]
dirs = ["{workspace}/skills"]
`,
    )
    const { loadConfig } = await import('../../src/config/index')
    expect(() => loadConfig()).toThrow('provider = "none" requires a hosted [operator]')
  })

  test('memory recall thresholds load defaults, TOML values, and env overrides', async () => {
    process.chdir(tmpDir)
    const base = `
[workspace]
path = "${tmpDir}/mem-thresh"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`
    const { loadConfig } = await import('../../src/config/index')
    const prevScore = process.env.EGIRL_MEMORY_SCORE_THRESHOLD
    const prevMatch = process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY
    delete process.env.EGIRL_MEMORY_SCORE_THRESHOLD
    delete process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY
    try {
      writeFileSync(join(tmpDir, 'egirl.toml'), base)
      const defaults = loadConfig()
      expect(defaults.memory.scoreThreshold).toBe(0.35)
      expect(defaults.memory.minMatchQuality).toBe(0.25)

      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        `${base}\n[memory]\nscore_threshold = 0.45\nmin_match_quality = 0.38\n`,
      )
      const fromToml = loadConfig()
      expect(fromToml.memory.scoreThreshold).toBe(0.45)
      expect(fromToml.memory.minMatchQuality).toBe(0.38)

      process.env.EGIRL_MEMORY_SCORE_THRESHOLD = '0.5'
      process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY = '0.42'
      const fromEnv = loadConfig()
      expect(fromEnv.memory.scoreThreshold).toBe(0.5)
      expect(fromEnv.memory.minMatchQuality).toBe(0.42)

      process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY = '1.5'
      expect(() => loadConfig()).toThrow('EGIRL_MEMORY_MIN_MATCH_QUALITY')
    } finally {
      if (prevScore === undefined) delete process.env.EGIRL_MEMORY_SCORE_THRESHOLD
      else process.env.EGIRL_MEMORY_SCORE_THRESHOLD = prevScore
      if (prevMatch === undefined) delete process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY
      else process.env.EGIRL_MEMORY_MIN_MATCH_QUALITY = prevMatch
    }
  })

  describe('[memory] enabled', () => {
    const base = (dir: string) => `
[workspace]
path = "${dir}/mem-switch"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
context_length = 8192
max_concurrent = 1

[skills]
dirs = ["{workspace}/skills"]
`

    test('defaults on, leaving retrieval, extraction and the memory tools as they were', async () => {
      process.chdir(tmpDir)
      writeFileSync(join(tmpDir, 'egirl.toml'), base(tmpDir))
      const { loadConfig } = await import('../../src/config/index')
      const config = loadConfig()
      expect(config.memory.enabled).toBe(true)
      expect(config.memory.proactiveRetrieval).toBe(true)
      expect(config.memory.autoExtract).toBe(true)
      expect(config.tools.memory).toBe(true)
    })

    test('off at the top level overrides retrieval, extraction and [tools] memory', async () => {
      process.chdir(tmpDir)
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        `${base(tmpDir)}
[memory]
enabled = false
proactive_retrieval = true
auto_extract = true

[tools]
memory = true
`,
      )
      const { loadConfig } = await import('../../src/config/index')
      const config = loadConfig()
      expect(config.memory.enabled).toBe(false)
      expect(config.memory.proactiveRetrieval).toBe(false)
      expect(config.memory.autoExtract).toBe(false)
      expect(config.tools.memory).toBe(false)
    })

    test('a profile turns it off for its instance only', async () => {
      process.chdir(tmpDir)
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        `${base(tmpDir)}
[profiles.roleplay.memory]
enabled = false

[instances.lily]
profile = "roleplay"

[instances.kira]
`,
      )
      const { loadConfig } = await import('../../src/config/index')
      const lily = loadConfig({ instance: 'lily' })
      expect(lily.memory.enabled).toBe(false)
      expect(lily.memory.proactiveRetrieval).toBe(false)
      expect(lily.tools.memory).toBe(false)

      const kira = loadConfig({ instance: 'kira' })
      expect(kira.memory.enabled).toBe(true)
      expect(kira.tools.memory).toBe(true)
    })

    test('an instance can turn it back on over its profile', async () => {
      process.chdir(tmpDir)
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        `${base(tmpDir)}
[profiles.roleplay.memory]
enabled = false

[instances.lily]
profile = "roleplay"

[instances.lily.memory]
enabled = true
`,
      )
      const { loadConfig } = await import('../../src/config/index')
      expect(loadConfig({ instance: 'lily' }).memory.enabled).toBe(true)
    })

    test('a profile with a non-boolean value is rejected', async () => {
      process.chdir(tmpDir)
      writeFileSync(
        join(tmpDir, 'egirl.toml'),
        `${base(tmpDir)}\n[profiles.bad.memory]\nenabled = "no"\n\n[instances.x]\nprofile = "bad"\n`,
      )
      const { loadConfig } = await import('../../src/config/index')
      expect(() => loadConfig({ instance: 'x' })).toThrow('Invalid profile "bad"')
    })
  })
})
