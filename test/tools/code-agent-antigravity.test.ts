import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  antigravityCommand,
  ensureAntigravityProfile,
  runAntigravityCodeAgent,
  signInUrl,
} from '../../src/tools/builtin/code-agent/antigravity'
import { shouldFailover } from '../../src/tools/builtin/code-agent/failover'
import type { CodeAgentConfig } from '../../src/tools/builtin/code-agent/types'

// Windows cannot run a .ts file as a binary, so there the backend starts it through a .cmd shim.
const FAKE = join(
  import.meta.dir,
  '..',
  'fixtures',
  process.platform === 'win32' ? 'antigravity-fake-agent.cmd' : 'antigravity-fake-agent.ts',
)
const homes: string[] = []
// Each run spawns the fake server (bun starting a .ts that loads the ACP SDK): ~0.1s alone, but
// past bun's 5s default when the full suite has the machine busy.
const SPAWN_TIMEOUT_MS = 20_000

function config(overrides: Partial<CodeAgentConfig> = {}): CodeAgentConfig {
  const home = mkdtempSync(join(tmpdir(), 'egirl-agy-'))
  homes.push(home)
  return {
    provider: 'antigravity',
    permissionMode: 'bypassPermissions',
    workingDir: tmpdir(),
    antigravityPath: FAKE,
    antigravityHome: home,
    timeoutMs: 10_000,
    ...overrides,
  }
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('antigravity code agent', () => {
  test(
    'signs in, selects the model, refuses questions, and answers permissions',
    async () => {
      const cfg = config({ model: 'gemini-3-pro' })
      const result = await runAntigravityCodeAgent(cfg, 'Fix it', tmpdir())

      expect(result.success).toBe(true)
      const report = JSON.parse(result.output.split('\n\n')[0] ?? '')
      expect(report).toEqual({
        argv: process.platform === 'linux' ? ['--uid='] : [],
        auth: 'oauth-personal',
        fileStorage: '1',
        model: 'gemini-3-pro',
        question: 'no',
        permission: 'yes',
      })
      expect(result.output).toContain('[code_agent: antigravity ')
    },
    SPAWN_TIMEOUT_MS,
  )

  test(
    'a model the account does not offer fails before the prompt',
    async () => {
      const result = await runAntigravityCodeAgent(
        config({ model: 'gemini-9' }),
        'Fix it',
        tmpdir(),
      )
      expect(result.success).toBe(false)
      expect(result.output).toContain('does not offer model "gemini-9"')
      expect(result.output).toContain('gemini-3-flash, gemini-3-pro')
    },
    SPAWN_TIMEOUT_MS,
  )

  test(
    'signed out, the run stops at the sign-in link instead of waiting on a browser',
    async () => {
      const cfg = config()
      writeFileSync(join(cfg.antigravityHome ?? '', 'mode'), 'signed-out')
      const started = Date.now()
      const result = await runAntigravityCodeAgent(cfg, 'Fix it', tmpdir())

      expect(result.success).toBe(false)
      expect(result.output).toContain('egirl antigravity login')
      expect(Date.now() - started).toBeLessThan(5000)
      expect(shouldFailover(result)).toBe(true)
    },
    SPAWN_TIMEOUT_MS,
  )

  test('a missing binary is a start failure, so a failover chain moves on', async () => {
    const result = await runAntigravityCodeAgent(
      config({ antigravityPath: '/nonexistent/agy_acp_server.par' }),
      'Fix it',
      tmpdir(),
    )
    expect(result.success).toBe(false)
    expect(shouldFailover(result)).toBe(true)
  })
})

describe('antigravity helpers', () => {
  test('signInUrl finds the link after the prefix, and only a Google one', () => {
    const url = 'https://accounts.google.com/o/oauth2/auth?x=1'
    expect(
      signInUrl(`noise\nOpen the following link to authenticate the ACP server: ${url}\n`),
    ).toBe(url)
    expect(signInUrl(`go to ${url} now`)).toBe(url)
    expect(signInUrl('https://evil.example/accounts.google.com')).toBeUndefined()
    expect(signInUrl('Starting Antigravity ACP server')).toBeUndefined()
  })

  test('Linux gets --uid=, others do not', () => {
    expect(antigravityCommand('/x/agy', 'linux')).toEqual(['/x/agy', '--uid='])
    expect(antigravityCommand('/x/agy', 'darwin')).toEqual(['/x/agy'])
  })

  test('the profile pins the personal sign-in and leaves an edited one alone', () => {
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-'))
    homes.push(home)
    ensureAntigravityProfile(home)
    const settings = join(home, 'antigravity-acp', 'settings.json')
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ auth: { type: 'oauth-personal' } })
    writeFileSync(settings, '{"auth":{"type":"oauth-business"}}')
    ensureAntigravityProfile(home)
    expect(readFileSync(settings, 'utf8')).toContain('oauth-business')
  })
})
