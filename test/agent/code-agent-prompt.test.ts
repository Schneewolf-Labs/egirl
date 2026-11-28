/**
 * The code-agent playbook reaches the model only when the instance has `code_agent`.
 *
 * It used to live in the stock AGENTS.md, which every instance loads, so the minimal setup
 * (no code agent) was told to delegate real coding work to a tool it could not call. Built here
 * from fresh templates in a temp workspace, never the developer's ~/.egirl/workspace.
 */

import { describe, expect, test } from 'bun:test'
import { buildSystemPrompt } from '../../src/agent/context'
import type { ToolDefinition } from '../../src/providers/types'
import { makeConfig, makeStockWorkspace } from './helpers'

function def(name: string): ToolDefinition {
  return { name, description: `${name}.`, parameters: { type: 'object', properties: {} } }
}

const BASE = ['read_file', 'edit_file', 'execute_command', 'git_status', 'web_search']

function stockPrompt(tools: string[]): string {
  return buildSystemPrompt(makeConfig(makeStockWorkspace()), { tools: tools.map(def) }).full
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
