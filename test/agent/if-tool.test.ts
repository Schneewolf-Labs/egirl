import { describe, expect, spyOn, test } from 'bun:test'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/agent/context'
import { applyIfToolBlocks } from '../../src/agent/if-tool'
import type { ToolDefinition } from '../../src/providers/types'
import { log } from '../../src/util/logger'
import { makeConfig, makeWorkspace } from './helpers'

const has =
  (...names: string[]) =>
  (name: string): boolean =>
    names.includes(name)

const BLOCK = 'Before.\n\n<!-- if-tool: code_agent -->\nDelegate it.\n<!-- end-if -->\n\nAfter.\n'

describe('if-tool blocks', () => {
  test('kept when the tool is registered, markers removed', () => {
    const { text, warning } = applyIfToolBlocks(BLOCK, has('code_agent'))
    expect(text).toBe('Before.\n\nDelegate it.\n\nAfter.\n')
    expect(warning).toBeUndefined()
  })

  test('stripped when the tool is absent, without leaving a gap', () => {
    const { text, warning } = applyIfToolBlocks(BLOCK, has('web_search'))
    expect(text).toBe('Before.\n\nAfter.\n')
    expect(warning).toBeUndefined()
  })

  test('two blocks in one file, each judged on its own tool', () => {
    const src = [
      'A',
      '<!-- if-tool: code_agent -->',
      'code',
      '<!-- end-if -->',
      'B',
      '<!-- if-tool: web_search -->',
      'search',
      '<!-- end-if -->',
      'C',
    ].join('\n')
    expect(applyIfToolBlocks(src, has('web_search')).text).toBe('A\nB\nsearch\nC')
    expect(applyIfToolBlocks(src, has('code_agent')).text).toBe('A\ncode\nB\nC')
    expect(applyIfToolBlocks(src, has()).text).toBe('A\nB\nC')
  })

  test('any tool name, including MCP-style ones', () => {
    const src = 'x<!-- if-tool: mcp__wald.lookup-v2 -->y<!-- end-if -->z'
    expect(applyIfToolBlocks(src, has('mcp__wald.lookup-v2')).text).toBe('xyz')
    expect(applyIfToolBlocks(src, has()).text).toBe('xz')
  })

  test('an unclosed marker keeps the rest of the file and warns', () => {
    const src = 'Before.\n<!-- if-tool: code_agent -->\nDelegate it.\n\nThe rest of the file.\n'
    const { text, warning } = applyIfToolBlocks(src, has())
    expect(text).toBe('Before.\nDelegate it.\n\nThe rest of the file.\n')
    expect(warning).toContain('unclosed')
  })

  test('a nested marker keeps all the text and warns', () => {
    const src = [
      '<!-- if-tool: a -->',
      'one',
      '<!-- if-tool: b -->',
      'two',
      '<!-- end-if -->',
      'three',
      '<!-- end-if -->',
      'four',
    ].join('\n')
    const { text, warning } = applyIfToolBlocks(src, has())
    expect(text).toBe('one\ntwo\nthree\nfour')
    expect(warning).toContain('nested')
  })

  test('a stray end-if warns and is removed', () => {
    const { text, warning } = applyIfToolBlocks('one\n<!-- end-if -->\ntwo', has())
    expect(text).toBe('one\ntwo')
    expect(warning).toContain('end-if')
  })

  test('a file without markers is untouched', () => {
    const src = 'Plain <!-- an ordinary comment --> text.\n'
    expect(applyIfToolBlocks(src, has())).toEqual({ text: src })
  })
})

describe('if-tool blocks in the system prompt', () => {
  function prompt(soul: string, tools: string[]): string {
    const ws = makeWorkspace()
    writeFileSync(join(ws, 'SOUL.md'), soul)
    const defs: ToolDefinition[] = tools.map((name) => ({
      name,
      description: `${name}.`,
      parameters: { type: 'object', properties: {} },
    }))
    return buildSystemPrompt(makeConfig(ws), { tools: defs }).full
  }

  test('resolved against the tools the session is handed', () => {
    const with_ = prompt(BLOCK, ['code_agent'])
    expect(with_).toContain('Delegate it.')
    const without = prompt(BLOCK, ['web_search'])
    expect(without).not.toContain('Delegate it.')
    for (const full of [with_, without]) {
      expect(full).not.toContain('if-tool')
      expect(full).not.toContain('end-if')
    }
  })

  test('a malformed file is logged once and its text kept', () => {
    const warn = spyOn(log, 'warn').mockImplementation(() => {})
    try {
      const full = prompt('Soul.\n<!-- if-tool: code_agent -->\nUnclosed text.\n', [])
      expect(full).toContain('Unclosed text.')
      expect(full).not.toContain('if-tool')
      const calls = warn.mock.calls.filter((c) => String(c[1]).includes('SOUL.md'))
      expect(calls.length).toBe(1)
      expect(String(calls[0]?.[1])).toContain('unclosed')
    } finally {
      warn.mockRestore()
    }
  })
})
