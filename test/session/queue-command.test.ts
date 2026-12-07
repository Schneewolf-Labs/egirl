/**
 * `/queue` and its subcommands: list, edit, drop and clear what was typed mid-turn.
 *
 * Numbers are the ones `/queue` lists, from 1; a number outside the queue says which are valid.
 */

import { describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import { handleCommand } from '../../src/session/commands'
import { SessionController } from '../../src/session/controller'

const agent = {} as AgentLoop

function queued(...texts: string[]): SessionController {
  const s = new SessionController()
  for (const t of texts) s.enqueue(t)
  return s
}

const run = (input: string, session: SessionController) => handleCommand(input, { agent, session })
const texts = (s: SessionController): string[] => s.peek().map((m) => m.text)

describe('/queue', () => {
  test('lists the queue with how to act on it', async () => {
    const r = await run('/queue', queued('one', 'two'))
    expect(r.message).toBe(
      '📥 queued:\n  1. one\n  2. two\n/queue edit N · /queue drop N · /queue clear',
    )
  })

  test('says when it is empty', async () => {
    expect((await run('/queue', queued())).message).toBe('📥 queue empty')
  })

  test('drop N removes that message and shows it, cut short', async () => {
    const long = `fix ${'the thing '.repeat(20)}`
    const s = queued('one', long, 'three')
    const r = await run('/queue drop 2', s)
    expect(texts(s)).toEqual(['one', 'three'])
    expect(r.message).toStartWith('🗑️ dropped 2: fix the thing')
    expect(r.message).toContain('…')
    expect(r.message).toEndWith('· 2 still queued')
    expect((r.message ?? '').length).toBeLessThan(100)
  })

  test('edit N names the message for the terminal to take, and leaves the queue to it', async () => {
    const s = queued('one', 'two')
    const r = await run('/queue edit 2', s)
    expect(r.editQueued).toBe(1)
    expect(r.message).toBeUndefined()
    expect(texts(s)).toEqual(['one', 'two'])
  })

  test('clear drops everything and says how many', async () => {
    const s = queued('a', 'b', 'c')
    expect((await run('/queue clear', s)).message).toBe('🧹 dropped 3 messages from the queue')
    expect(s.peek()).toHaveLength(0)
  })

  test('a bad N names the valid range and changes nothing', async () => {
    const s = queued('a', 'b', 'c')
    for (const input of ['/queue drop 4', '/queue drop 0', '/queue edit x', '/queue edit 1.5']) {
      const r = await run(input, s)
      expect(r.message).toContain('pick 1–3')
      expect(r.editQueued).toBeUndefined()
    }
    expect((await run('/queue drop', s)).message).toBe(
      '📥 /queue drop needs a number — the queue has 3 messages, pick 1–3',
    )
    expect(texts(s)).toEqual(['a', 'b', 'c'])
  })

  test('a number on an empty queue says there is nothing to act on', async () => {
    expect((await run('/queue drop 1', queued())).message).toBe('📥 queue empty — nothing to drop')
  })

  test('an unknown subcommand shows the usage', async () => {
    const s = queued('a')
    expect((await run('/queue shuffle', s)).message).toContain('/queue edit N · /queue drop N')
    expect((await run('/queue clear 2', s)).message).toContain('usage')
    expect(texts(s)).toEqual(['a'])
  })
})
