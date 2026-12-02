import { describe, expect, test } from 'bun:test'
import { getCodeAgentConfig } from '../src/bootstrap'
import type { RuntimeConfig } from '../src/config/schema'

describe('getCodeAgentConfig', () => {
  test('passes the failover chain, the timeout and the acp command through to the tool', () => {
    const config = {
      channels: {
        codeAgent: {
          provider: 'claude',
          providers: ['claude', 'codex'],
          permissionMode: 'default',
          workingDir: '/work',
          timeoutMs: 1_800_000,
          acpCommand: ['npx', '@agentclientprotocol/claude-agent-acp'],
        },
      },
    } as unknown as RuntimeConfig
    const cc = getCodeAgentConfig(config)
    expect(cc?.providers).toEqual(['claude', 'codex'])
    expect(cc?.timeoutMs).toBe(1_800_000)
    expect(cc?.acpCommand).toEqual(['npx', '@agentclientprotocol/claude-agent-acp'])
  })

  test('passes idle_timeout_ms through, including 0 (off)', () => {
    const config = (idleTimeoutMs: number) =>
      ({
        channels: {
          codeAgent: {
            provider: 'claude',
            permissionMode: 'default',
            workingDir: '/w',
            idleTimeoutMs,
          },
        },
      }) as unknown as RuntimeConfig
    expect(getCodeAgentConfig(config(120_000))?.idleTimeoutMs).toBe(120_000)
    expect(getCodeAgentConfig(config(0))?.idleTimeoutMs).toBe(0)
  })

  test('passes the antigravity binary and home through', () => {
    const config = {
      channels: {
        codeAgent: {
          provider: 'antigravity',
          permissionMode: 'default',
          workingDir: '/w',
          antigravityPath: '/agy/agy_acp_server.par',
          antigravityHome: '/agy/home',
        },
      },
    } as unknown as RuntimeConfig
    const cc = getCodeAgentConfig(config)
    expect(cc?.antigravityPath).toBe('/agy/agy_acp_server.par')
    expect(cc?.antigravityHome).toBe('/agy/home')
  })

  test("passes 'auto' through so Claude Code's classifier settles routine calls", () => {
    const config = {
      channels: { codeAgent: { provider: 'claude', permissionMode: 'auto', workingDir: '/work' } },
    } as unknown as RuntimeConfig
    expect(getCodeAgentConfig(config)?.permissionMode).toBe('auto')
  })
})
