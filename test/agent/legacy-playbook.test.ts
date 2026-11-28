import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { LEGACY_PLAYBOOK, stripLegacyPlaybook } from '../../src/agent/legacy-playbook'

/** AGENTS.md as the template at bb425fc wrote it: what existing workspaces hold. */
const LEGACY = readFileSync(
  join(import.meta.dir, '../fixtures/workspace/legacy-AGENTS.md'),
  'utf-8',
)
const CURRENT = readFileSync(
  join(import.meta.dir, '../../src/workspace/templates/AGENTS.md'),
  'utf-8',
)

describe('stripLegacyPlaybook', () => {
  test('the old template holds the block verbatim', () => {
    expect(LEGACY).toContain(LEGACY_PLAYBOOK)
  })

  test('stripping the old template leaves no code_agent text', () => {
    const { text, isStripped } = stripLegacyPlaybook(LEGACY)
    expect(isStripped).toBe(true)
    expect(text).not.toContain('code_agent')
    expect(text).toContain('not a coding specialist.\n\n## Error Handling')
    expect(text).not.toMatch(/\n{3,}/)
  })

  test('CRLF line endings and trailing whitespace still match', () => {
    const crlf = LEGACY.replace(/\n/g, '  \r\n')
    const { text, isStripped } = stripLegacyPlaybook(crlf)
    expect(isStripped).toBe(true)
    expect(text).not.toContain('code_agent')
  })

  test('an edited block is left alone', () => {
    const edited = LEGACY.replace('costs a few cents', 'is cheap')
    expect(stripLegacyPlaybook(edited)).toEqual({ text: edited, isStripped: false })
  })

  test('the current template is unchanged', () => {
    expect(stripLegacyPlaybook(CURRENT)).toEqual({ text: CURRENT, isStripped: false })
  })
})
