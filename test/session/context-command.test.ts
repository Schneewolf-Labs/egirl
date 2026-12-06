/**
 * `/context <size>` and the `/settings` rows that report it, through the shared dispatcher.
 *
 * The fake operator keeps its window in a real config object and changes it with the real
 * applyContextLength, so what is asserted is what a session would see.
 */

import { describe, expect, test } from 'bun:test'
import { applyContextLength, contextWindowInfo } from '../../src/agent/context-setting'
import type { ContextStatus } from '../../src/agent/status'
import type { RuntimeConfig } from '../../src/config'
import type { Operator } from '../../src/operator/types'
import { handleCommand } from '../../src/session/commands'
import { SessionController } from '../../src/session/controller'

const K = 1024

interface FakeOptions {
  contextLength?: number
  serverSlot?: number
  isHosted?: boolean
  minimum?: number
  lastPromptTokens?: number
  managedBy?: ContextStatus['managedBy']
}

function fakeAgent(o: FakeOptions = {}): { agent: Operator; local: RuntimeConfig['local'] } {
  const local = {
    endpoint: 'https://user:secret@api.example.com/v1?key=abc',
    model: 'qwen3-235b',
    contextLength: o.contextLength ?? 128 * K,
    ...(o.serverSlot !== undefined && { serverContextLength: o.serverSlot }),
    ...(o.isHosted && { isHosted: true }),
  } as RuntimeConfig['local']
  const status = async (): Promise<ContextStatus> => ({
    sessionId: 'cli:default',
    contextLength: local.contextLength,
    systemPromptTokens: 6000,
    messageCount: 80,
    messageTokens: 50_000,
    summaryTokens: 0,
    totalUsed: 56_000,
    available: local.contextLength - 58_048,
    utilization: 56_000 / local.contextLength,
    hasSummary: false,
    ...(o.lastPromptTokens !== undefined && { lastPromptTokens: o.lastPromptTokens }),
    ...(o.managedBy && { managedBy: o.managedBy }),
  })
  const agent = {
    isRunning: () => false,
    getThinking: () => ({ level: 'medium', source: 'config' }),
    contextStatus: status,
    ...(o.managedBy
      ? { describeModel: () => ({ operator: 'Claude' }) }
      : {
          contextWindow: () => contextWindowInfo(local),
          setContextLength: async (size: number | undefined) =>
            applyContextLength(local, size, o.minimum ?? 12 * K),
          describeModel: () => ({
            operator: o.isHosted ? 'local loop · hosted API' : 'local loop · llama-server',
            model: local.model,
            endpoint: 'https://api.example.com/v1',
          }),
        }),
  } as unknown as Operator
  return { agent, local }
}

const run = async (text: string, agent: Operator, session?: SessionController) =>
  (await handleCommand(text, { agent, ...(session && { session }) })).message ?? ''

describe('/context <size>', () => {
  test('a preset sets the window for every session, from the next turn', async () => {
    const { agent, local } = fakeAgent({ isHosted: true })
    const r = await run('/context 64k', agent)
    expect(local.contextLength).toBe(64 * K)
    expect(r).toStartWith('📊 context window 128k → 64k · set by /context; config 128k\n')
    expect(r).toContain('every session, from the next turn; back to the config value on restart')
    // Going down needs no warning about the provider's limit.
    expect(r).not.toContain('note:')
  })

  test('Nk and plain numbers are accepted', async () => {
    const { agent, local } = fakeAgent()
    await run('/context 40k', agent)
    expect(local.contextLength).toBe(40 * K)
    await run('/context 50000', agent)
    expect(local.contextLength).toBe(50000)
  })

  test('default goes back to the config value', async () => {
    const { agent, local } = fakeAgent()
    await run('/context 32k', agent)
    const r = await run('/context default', agent)
    expect(local.contextLength).toBe(128 * K)
    expect(local.configuredContextLength).toBeUndefined()
    expect(r).toStartWith('📊 context window 32k → 128k · config\n')
    expect(await run('/context default', agent)).toBe('📊 context window already 128k · config')
  })

  test('garbage gets the usage, and changes nothing', async () => {
    const { agent, local } = fakeAgent()
    expect(await run('/context huge', agent)).toBe(
      '📊 usage: /context [16k|32k|48k|64k|96k|128k|<tokens>|<N>k|default]',
    )
    expect(local.contextLength).toBe(128 * K)
  })

  test('below the floor is refused with the minimum', async () => {
    const { agent, local } = fakeAgent({ minimum: 23 * K })
    expect(await run('/context 16k', agent)).toBe(
      '📊 16k is too small: the system prompt, tool definitions and output reserve need at least 23k (23,552t)',
    )
    expect(local.contextLength).toBe(128 * K)
  })

  test("above the server's slot is refused with the maximum", async () => {
    const { agent, local } = fakeAgent({ contextLength: 64 * K, serverSlot: 64 * K })
    expect(await run('/context 128k', agent)).toBe(
      "📊 128k is over the server's slot: it runs 64k (65,536t) per session, the most /context can set",
    )
    expect(local.contextLength).toBe(64 * K)
  })

  test('a hosted endpoint above config is allowed, with a note', async () => {
    const { agent, local } = fakeAgent({ isHosted: true })
    const r = await run('/context 256k', agent)
    expect(local.contextLength).toBe(256 * K)
    expect(r).toContain("note: a hosted API doesn't report its limit")
  })

  test('history already over the new window: the next turn compacts', async () => {
    const { agent } = fakeAgent({ lastPromptTokens: 60_000 })
    const r = await run('/context 32k', agent)
    expect(r).toContain('history ~60,000t is over the new window: the next turn will compact it')
    const roomy = await run('/context 96k', agent)
    expect(roomy).not.toContain('compact it')
  })

  test('a hosted harness manages its own window: refused, with the explanation', async () => {
    const { agent } = fakeAgent({ managedBy: 'claude' })
    const r = await run('/context 64k', agent)
    expect(r).toStartWith(
      '📊 /context 64k changes nothing here: Claude runs this window, not egirl\n',
    )
    expect(r).toContain("📊 context managed by Claude · it compacts automatically; egirl's limit")
  })

  test('the report names the window, its source and the presets', async () => {
    const { agent } = fakeAgent()
    expect(await run('/context', agent)).toContain(
      '🎚️ window 128k · config · /context 16k 32k 48k 64k 96k 128k default',
    )
    await run('/context 64k', agent)
    const after = await run('/context', agent)
    expect(after).toContain('/ 65,536')
    expect(after).toContain('🎚️ window 64k · set by /context; config 128k')
  })
})

describe('/settings', () => {
  test('groups what a command set, the model, and what needs a restart', async () => {
    const { agent } = fakeAgent({ serverSlot: 128 * K })
    await run('/context 64k', agent)
    const lines = (await run('/settings', agent, new SessionController())).split('\n')
    expect(lines[0]).toBe('⚡ Now (by command; back to config on restart)')
    expect(lines).toContain(
      '  context window  64k · set by /context; config 128k  /context <size|default>',
    )
    expect(lines).toContain('🤖 Model')
    expect(lines).toContain('  operator        local loop · llama-server')
    expect(lines).toContain('  model           qwen3-235b')
    expect(lines).toContain('  endpoint        https://api.example.com/v1')
    expect(lines).toContain('  window          64k · server slot 128k')
    expect(lines).toContain('📄 At startup (edit egirl.toml / egirl.d, then restart)')
    expect(lines.length).toBeLessThanOrEqual(20)
    expect(lines.join('\n')).not.toContain('secret')
  })

  test('the commands line up in one column', async () => {
    const { agent } = fakeAgent()
    const lines = (await run('/settings', agent, new SessionController())).split('\n')
    const now = lines.slice(1, lines.indexOf('🤖 Model'))
    const columns = now.map((l) => l.lastIndexOf('  /') + 2)
    expect(columns.length).toBeGreaterThan(5)
    expect(new Set(columns).size).toBe(1)
  })

  test('a hosted endpoint says its limit is not reported', async () => {
    const { agent } = fakeAgent({ isHosted: true })
    const r = await run('/settings', agent)
    expect(r).toContain('  operator        local loop · hosted API')
    expect(r).toContain('  window          128k · hosted API, limit not reported')
  })

  test('a managed operator: the window is the harness’s', async () => {
    const { agent } = fakeAgent({ managedBy: 'claude' })
    const r = await run('/settings', agent)
    expect(r).toContain('  context window  managed by Claude')
    expect(r).toContain('  operator        Claude')
    expect(r).toContain('  model           harness default')
  })
})
