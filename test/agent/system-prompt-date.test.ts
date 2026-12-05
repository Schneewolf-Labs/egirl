import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSystemPrompt, formatCurrentDate } from '../../src/agent/context'
import { makeConfig } from './helpers'

describe('current date in the system prompt', () => {
  const now = new Date(2026, 9, 6, 9, 30) // local time, month is 0-based

  test('formats the local date with the weekday', () => {
    expect(formatCurrentDate(now)).toBe('2026-10-06 (Tuesday)')
  })

  test('is in the volatile tail, after the cached stable prefix', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-date-'))
    writeFileSync(join(workspace, 'IDENTITY.md'), '# Identity\n\nTest agent.')
    const parts = buildSystemPrompt(makeConfig(workspace), { now })
    expect(parts.volatile).toContain('Current date: 2026-10-06 (Tuesday)')
    expect(parts.stable).not.toContain('Current date')
    expect(parts.full).toMatch(/Current date: 2026-10-06 \(Tuesday\), timezone \S+$/)
  })

  test('names the timezone but stays day-granular, so it changes once a day', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-date-tz-'))
    writeFileSync(join(workspace, 'IDENTITY.md'), '# Identity\n\nTest agent.')
    const config = makeConfig(workspace)
    const timeZone = 'America/New_York'
    const morning = buildSystemPrompt(config, { now, timeZone })
    const evening = buildSystemPrompt(config, { now: new Date(2026, 9, 6, 21, 42), timeZone })
    expect(morning.volatile).toBe('Current date: 2026-10-06 (Tuesday), timezone America/New_York')
    expect(evening.full).toBe(morning.full)
    expect(morning.full).not.toMatch(/\d{2}:\d{2}/)
  })

  test('defaults to the machine timezone', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-date-local-'))
    writeFileSync(join(workspace, 'IDENTITY.md'), '# Identity\n\nTest agent.')
    const parts = buildSystemPrompt(makeConfig(workspace), { now })
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(parts.volatile).toContain(`Current date: 2026-10-06 (Tuesday), timezone ${local}`)
  })

  test('the minimal fallback prompt also carries the date', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-date-empty-'))
    const parts = buildSystemPrompt(makeConfig(workspace), { now })
    expect(parts.full).toContain('Current date: 2026-10-06 (Tuesday)')
  })
})
