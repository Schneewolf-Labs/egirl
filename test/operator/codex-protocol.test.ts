import { describe, expect, test } from 'bun:test'
import {
  codexAppServerArgs,
  codexEffort,
  codexMcpSwitches,
  codexThreadSettings,
  codexToolResponse,
  codexTurnParams,
  isStaleThread,
} from '../../src/operator/codex-protocol'

describe('codex wire helpers', () => {
  test('thinking off leaves the model default; other levels pass through as effort', () => {
    expect(codexEffort('off')).toBeUndefined()
    expect(codexEffort('high')).toBe('high')
    expect(codexTurnParams({ threadId: 't', text: 'x', thinking: 'low' }).effort).toBe('low')
  })

  test('a failed result says so, and a note rides after it', () => {
    expect(codexToolResponse({ success: false, output: 'nope' }, 'wrap up')).toEqual({
      contentItems: [
        { type: 'inputText', text: 'nope' },
        { type: 'inputText', text: 'wrap up' },
      ],
      success: false,
    })
  })

  test('an image result that is not a data URL goes back as text', () => {
    expect(
      codexToolResponse({ success: true, output: '/tmp/shot.png', isImage: true }).contentItems,
    ).toEqual([{ type: 'inputText', text: '/tmp/shot.png' }])
  })

  test('only a missing rollout or thread counts as stale', () => {
    expect(isStaleThread('{"message":"no rollout found for thread id abc"}')).toBe(true)
    expect(isStaleThread('thread not found: abc')).toBe(true)
    expect(isStaleThread('Codex exited before completion (code 1)')).toBe(false)
  })

  test("app-server starts with the machine's Codex setup switched off", () => {
    const args = codexAppServerArgs()
    expect(args.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://'])
    const overrides = args.slice(3).filter((_, i) => i % 2 === 1)
    expect(
      args
        .slice(3)
        .filter((_, i) => i % 2 === 0)
        .every((flag) => flag === '-c'),
    ).toBe(true)
    expect(overrides).toEqual(
      expect.arrayContaining([
        // connectors, plugins and their skills, MCP-borne tool suggestions
        'features.apps=false',
        'features.plugins=false',
        'features.tool_suggest=false',
        'skills.include_instructions=false',
        'skills.bundled.enabled=false',
        // sub-agents, the user's hooks and notify program, Codex memories
        'agents.enabled=false',
        'features.hooks=false',
        'notify=[]',
        'features.memories=false',
        // the user's instructions: AGENTS.md and configured developer instructions
        'project_doc_max_bytes=0',
        'developer_instructions=""',
        // no prompt about Codex's sandbox or approvals
        'include_permissions_instructions=false',
        // Codex's own tools
        'features.shell_tool=false',
        'web_search="disabled"',
      ]),
    )
  })

  test('the image generation opt-in switches image_gen on and changes nothing else', () => {
    const pairs = (args: string[]) => args.slice(3).filter((_, i) => i % 2 === 1)
    const off = pairs(codexAppServerArgs())
    const on = pairs(codexAppServerArgs({ imageGeneration: true }))
    expect(off).toContain('features.image_generation=false')
    expect(on).toContain('features.image_generation=true')
    expect(on.filter((o) => !off.includes(o))).toEqual(['features.image_generation=true'])
    expect(off.filter((o) => !on.includes(o))).toEqual(['features.image_generation=false'])
    expect(pairs(codexAppServerArgs({ imageGeneration: false }))).toEqual(off)
  })

  test('every MCP server in the effective config is switched off by name', () => {
    expect(codexMcpSwitches({ mcp_servers: { node_repl: {}, github: { enabled: true } } })).toEqual(
      {
        'mcp_servers.node_repl.enabled': false,
        'mcp_servers.github.enabled': false,
      },
    )
    expect(codexMcpSwitches({})).toEqual({})
  })

  test('the thread runs with no approvals and a read-only sandbox for Codex itself', () => {
    const settings = codexThreadSettings({
      cwd: '/ws',
      instructions: 'You are Juno.',
      machineConfig: { mcp_servers: { node_repl: {} } },
    })
    expect(settings).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: 'You are Juno.',
      config: { 'mcp_servers.node_repl.enabled': false, 'features.shell_tool': false },
    })
  })
})
