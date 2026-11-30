import { describe, expect, test } from 'bun:test'
import { checkOptionalDeps } from '../../src/commands/doctor'
import type { RuntimeConfig } from '../../src/config'
import { isOptionalDepInstalled } from '../../src/util/optional-dep'

function minimalConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    local: {
      endpoint: 'http://localhost:8080',
      model: 'qwen3',
      contextLength: 32768,
    },
    tools: {
      browser: false,
      codeAgent: false,
    },
    channels: {},
    ...overrides,
  } as unknown as RuntimeConfig
}

describe('checkOptionalDeps', () => {
  test('reports nothing for a minimal local-only config', () => {
    const results = checkOptionalDeps(minimalConfig(), () => false)
    expect(results).toEqual([])
  })

  test('flags missing @anthropic-ai/claude-agent-sdk when Claude is configured', () => {
    const cfg = minimalConfig({
      operator: { provider: 'claude' },
    } as Partial<RuntimeConfig>)
    const results = checkOptionalDeps(cfg, () => false)
    expect(results).toHaveLength(1)
    expect(results[0]?.level).toBe('fail')
    expect(results[0]?.label).toBe('@anthropic-ai/claude-agent-sdk')
    expect(results[0]?.message).toContain('bun add -g @anthropic-ai/claude-agent-sdk')
  })

  test('checks playwright, discord.js, and @xmpp/client only when enabled', () => {
    const cfg = minimalConfig({
      tools: { browser: true, codeAgent: true } as RuntimeConfig['tools'],
      channels: {
        codeAgent: { provider: 'claude', permissionMode: 'default' },
        discord: { token: 'tok' },
        xmpp: { service: 'xmpps://chat.example.com:5223' },
      } as RuntimeConfig['channels'],
    })
    const installed = new Set(['playwright', 'discord.js'])
    const results = checkOptionalDeps(cfg, (pkg) => installed.has(pkg))
    expect(results.map((r) => [r.label, r.level])).toEqual([
      ['@anthropic-ai/claude-agent-sdk', 'fail'],
      ['playwright', 'ok'],
      ['discord.js', 'ok'],
      ['@xmpp/client', 'fail'],
    ])
  })

  test('does not require claude SDK when code_agent uses codex', () => {
    const cfg = minimalConfig({
      tools: { browser: false, codeAgent: true } as RuntimeConfig['tools'],
      channels: {
        codeAgent: { provider: 'codex', permissionMode: 'default' },
      } as RuntimeConfig['channels'],
    })
    expect(checkOptionalDeps(cfg, () => false)).toEqual([])
  })
})

describe('isOptionalDepInstalled', () => {
  test('returns true for installed packages and false for missing ones', () => {
    expect(isOptionalDepInstalled('yaml')).toBe(true)
    expect(isOptionalDepInstalled('@schneewolf-labs/does-not-exist-pkg')).toBe(false)
  })
})
