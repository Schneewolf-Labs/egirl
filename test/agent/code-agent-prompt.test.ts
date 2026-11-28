/**
 * The code-agent playbook reaches the model only when the instance has `code_agent`.
 *
 * It used to live in the stock AGENTS.md, which every instance loads, so the minimal setup
 * (no code agent) was told to delegate real coding work to a tool it could not call. Built here
 * from fresh templates in a temp workspace, never the developer's ~/.egirl/workspace.
 */

import { describe, expect, test } from 'bun:test'
import { copyFileSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/agent/context'
import type { ToolDefinition } from '../../src/providers/types'
import { makeConfig, makeStockWorkspace } from './helpers'

function def(name: string): ToolDefinition {
  return { name, description: `${name}.`, parameters: { type: 'object', properties: {} } }
}

const BASE = ['read_file', 'edit_file', 'execute_command', 'git_status', 'web_search']

const LEGACY_AGENTS = join(import.meta.dir, '../fixtures/workspace/legacy-AGENTS.md')

function promptFor(ws: string, tools: string[]): string {
  return buildSystemPrompt(makeConfig(ws), { tools: tools.map(def) }).full
}

function stockPrompt(tools: string[]): string {
  return promptFor(makeStockWorkspace(), tools)
}

/** A stock workspace whose AGENTS.md is the one the template wrote before the playbook moved. */
function legacyWorkspace(edit: (text: string) => string = (t) => t): string {
  const ws = makeStockWorkspace()
  const path = join(ws, 'AGENTS.md')
  copyFileSync(LEGACY_AGENTS, path)
  writeFileSync(path, edit(readFileSync(path, 'utf-8')))
  return ws
}

/** The AGENTS.md section of a prompt: from its title to the next file's separator. */
function agentsSection(full: string): string {
  const start = full.indexOf('# Operating Instructions')
  const end = full.indexOf('\n---\n', start)
  return full.slice(start, end === -1 ? undefined : end)
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('code-agent guidance in the stock system prompt', () => {
  test('absent entirely without code_agent', () => {
    const full = stockPrompt(BASE)
    expect(full).toContain('## Your Role')
    expect(full).not.toMatch(/code[ _-]?agent/i)
    expect(full).not.toMatch(/delegat/i)
    expect(full).not.toContain('if-tool')
    expect(full).not.toContain('end-if')
  })

  test('the playbook appears exactly once with code_agent', () => {
    const full = stockPrompt([...BASE, 'code_agent'])
    expect(count(full, '### Delegating to the code agent')).toBe(1)
    expect(count(full, 'Delegate coding work to the code agent by default')).toBe(1)
    expect(count(full, "check them, don't weigh them")).toBe(1)
    expect(count(full, 'How to use it well')).toBe(1)
    expect(count(full, '"When in doubt, delegate" is not a usable rule')).toBe(1)
    expect(full).toContain('Only use edit_file directly')
    // The persona lines inside if-tool blocks come back, without their markers.
    expect(full).toContain('Drives the configured code agent via `code_agent`')
    expect(full).toContain('For real coding work she calls `code_agent`')
    expect(full).not.toContain('if-tool')
    expect(full).not.toContain('end-if')
  })
})

describe('a workspace AGENTS.md from the old template', () => {
  test('with code_agent the playbook appears exactly once, from the tools section', () => {
    const full = promptFor(legacyWorkspace(), [...BASE, 'code_agent'])
    expect(count(full, "check them, don't weigh them")).toBe(1)
    expect(count(full, '"When in doubt, delegate" is not a usable rule')).toBe(1)
    expect(count(full, 'How to use it well')).toBe(1)
    expect(full).toContain('### Delegating to the code agent')
    expect(full).not.toContain('## Using code_agent')
    expect(full).not.toContain('**Your strengths (handle directly):**')
  })

  test('without code_agent nothing in AGENTS.md mentions it', () => {
    const full = promptFor(legacyWorkspace(), BASE)
    const agents = agentsSection(full)
    expect(agents).toContain('## Your Role')
    expect(agents).toContain('## Error Handling')
    expect(agents).not.toMatch(/code[ _-]?agent/i)
    expect(full).not.toMatch(/code[ _-]?agent/i)
  })

  test('an edited old block stays in and the tools section adds no second playbook', () => {
    const ws = legacyWorkspace((t) => t.replace('costs a few cents', 'is cheap'))
    const full = promptFor(ws, [...BASE, 'code_agent'])
    expect(full).toContain('A wasted code_agent call is cheap.')
    expect(count(full, "check them, don't weigh them")).toBe(1)
    expect(full).not.toContain('### Delegating to the code agent')
    // The one-line tool entry is still there.
    expect(full).toContain('- `code_agent` - Delegate coding work')
  })
})
