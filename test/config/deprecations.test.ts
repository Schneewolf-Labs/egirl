/**
 * Deprecated keys load through 1.x, each with one warning, never silently: ignored keys at
 * startup, the still-working [channels.claude_code] fallback in doctor and status.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadConfig } from '../../src/config'
import {
  CLAUDE_CODE_FALLBACK_WARNING,
  deprecationWarnings,
  THINKING_DIRECTIVE_WARNING,
  TRANSCRIPT_WARNING,
} from '../../src/config/deprecations'
import type { EgirlConfig } from '../../src/config/schema'
import { log } from '../../src/util/logger'

const toml = (value: unknown): EgirlConfig => value as EgirlConfig

describe('deprecationWarnings', () => {
  test('a current config gets none', () => {
    expect(deprecationWarnings(toml({ local: { model: 'm' }, channels: {} }))).toEqual([])
  })

  test('[channels.claude_code] as the code_agent fallback is left to doctor and status', () => {
    expect(deprecationWarnings(toml({ channels: { claude_code: {} } }))).toEqual([])
    expect(CLAUDE_CODE_FALLBACK_WARNING).toContain(
      'still works through 1.x; rename to [channels.code_agent]',
    )
  })

  test('[local] thinking_directive warns whatever its value', () => {
    for (const value of [true, false]) {
      expect(deprecationWarnings(toml({ local: { thinking_directive: value } }))).toEqual([
        THINKING_DIRECTIVE_WARNING,
      ])
    }
    expect(THINKING_DIRECTIVE_WARNING).toContain('ignored since 1.0.0; remove it')
  })

  test('[transcript] warns, even when empty', () => {
    expect(deprecationWarnings(toml({ transcript: {} }))).toEqual([TRANSCRIPT_WARNING])
    expect(TRANSCRIPT_WARNING).toContain('ignored since 1.0.0; remove it')
  })
})

describe('loadConfig on a deprecated config', () => {
  const originalCwd = process.cwd()
  let tmpDir = ''

  afterEach(() => {
    process.chdir(originalCwd)
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  test('logs each ignored key exactly once, flags the fallback, and still loads', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'egirl-deprecations-')).replace(/\\/g, '/')
    process.chdir(tmpDir)
    writeFileSync(
      join(tmpDir, 'egirl.toml'),
      `
[workspace]
path = "${tmpDir}/workspace"

[local]
endpoint = "http://localhost:8080"
model = "test-model"
thinking_directive = true

[channels.claude_code]
permission_mode = "acceptEdits"

[transcript]
enabled = true
`,
    )

    const warn = spyOn(log, 'warn').mockImplementation(() => {})
    let config: ReturnType<typeof loadConfig>
    let messages: unknown[]
    try {
      config = loadConfig()
      messages = warn.mock.calls.map((call) => call[1])
    } finally {
      warn.mockRestore()
    }
    for (const expected of [THINKING_DIRECTIVE_WARNING, TRANSCRIPT_WARNING]) {
      expect(messages.filter((m) => m === expected)).toHaveLength(1)
    }
    // Doctor loads the config before reporting it, so a startup line would double its warning.
    expect(messages).not.toContain(CLAUDE_CODE_FALLBACK_WARNING)
    expect(config.source.codeAgentUsesClaudeCodeFallback).toBe(true)
    expect(config.channels.codeAgent?.permissionMode).toBe('acceptEdits')
  })
})
