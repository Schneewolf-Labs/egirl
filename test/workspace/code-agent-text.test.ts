import { describe, expect, test } from 'bun:test'
import { copyFileSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { checkWorkspaceCodeAgentText } from '../../src/workspace/code-agent-text'
import { makeStockWorkspace } from '../agent/helpers'

const LEGACY_AGENTS = join(import.meta.dir, '../fixtures/workspace/legacy-AGENTS.md')

/** The playbook an AGENTS.md copied from the pre-change template still carries (abridged). */
const OLD_PLAYBOOK = `## Using code_agent

\`code_agent\` launches the configured coding agent — Claude Code or Codex — so it can explore the codebase.

**Delegate when any of these is true** — check them, don't weigh them:
- The change touches more than one file
`

function workspaceWithOldAgents(): string {
  const ws = makeStockWorkspace()
  const path = join(ws, 'AGENTS.md')
  writeFileSync(path, `${readFileSync(path, 'utf-8')}\n${OLD_PLAYBOOK}`)
  return ws
}

describe('doctor: code_agent text in the workspace', () => {
  test('a clean stock workspace passes with or without a code agent', () => {
    const ws = makeStockWorkspace()
    expect(checkWorkspaceCodeAgentText(ws, false).level).toBe('ok')
    expect(checkWorkspaceCodeAgentText(ws, true).level).toBe('ok')
  })

  test('code_agent mentioned outside a block, without a code agent, warns and names the fix', () => {
    const result = checkWorkspaceCodeAgentText(workspaceWithOldAgents(), false)
    expect(result.level).toBe('warn')
    expect(result.message).toContain('AGENTS.md')
    expect(result.message).toContain("code_agent isn't configured")
    expect(result.message).toContain('<!-- if-tool: code_agent -->')
    expect(result.message).toContain('delete')
  })

  test('an old SOUL.md line outside a block is caught too', () => {
    const ws = makeStockWorkspace()
    writeFileSync(join(ws, 'SOUL.md'), 'For real coding work she calls `code_agent`.\n')
    const result = checkWorkspaceCodeAgentText(ws, false)
    expect(result.level).toBe('warn')
    expect(result.message).toContain('SOUL.md')
    expect(result.message).not.toContain('AGENTS.md')
  })

  test('the old playbook wrapped in an if-tool block is fine without a code agent', () => {
    const ws = makeStockWorkspace()
    const path = join(ws, 'AGENTS.md')
    writeFileSync(
      path,
      `${readFileSync(path, 'utf-8')}\n<!-- if-tool: code_agent -->\n${OLD_PLAYBOOK}<!-- end-if -->\n`,
    )
    expect(checkWorkspaceCodeAgentText(ws, false).level).toBe('ok')
  })

  test('an edited old playbook with a code agent configured warns', () => {
    const result = checkWorkspaceCodeAgentText(workspaceWithOldAgents(), true)
    expect(result.level).toBe('warn')
    expect(result.message).toContain('AGENTS.md')
    expect(result.message).toContain('edited copy')
    expect(result.message).toContain('delete')
  })

  test('a verbatim legacy AGENTS.md is handled, with or without a code agent', () => {
    const ws = makeStockWorkspace()
    copyFileSync(LEGACY_AGENTS, join(ws, 'AGENTS.md'))
    for (const hasCodeAgent of [true, false]) {
      const result = checkWorkspaceCodeAgentText(ws, hasCodeAgent)
      expect(result.level).toBe('ok')
      expect(result.message).toContain('handled automatically')
    }
  })

  test('a legacy AGENTS.md with its playbook edited warns', () => {
    const ws = makeStockWorkspace()
    const edited = readFileSync(LEGACY_AGENTS, 'utf-8').replace(
      'A wasted code_agent call costs a few cents.',
      'A wasted code_agent call is cheap.',
    )
    writeFileSync(join(ws, 'AGENTS.md'), edited)
    expect(checkWorkspaceCodeAgentText(ws, true).level).toBe('warn')
    expect(checkWorkspaceCodeAgentText(ws, false).level).toBe('warn')
  })
})
