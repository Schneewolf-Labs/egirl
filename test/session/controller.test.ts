/**
 * Session control.
 *
 * These are the rules that decide what happens to input arriving at an awkward moment, and to a
 * run someone changed their mind about. Both surfaces read them, so a disagreement here shows up
 * as a terminal and a browser behaving differently on the same session -- which is the exact
 * failure putting this in one place is meant to prevent.
 */

import { describe, expect, test } from 'bun:test'
import { SessionController } from '../../src/session/controller'

describe('queue', () => {
  test('holds messages typed during a turn', () => {
    const s = new SessionController()
    s.enqueue('first')
    s.enqueue('second')
    expect(s.peek()).toHaveLength(2)
  })

  test('drains as one message, not several turns', () => {
    // Three thoughts typed while it was thinking are one intent. Delivered separately the agent
    // answers the first and rediscovers the rest afterwards.
    const s = new SessionController()
    s.enqueue('a')
    s.enqueue('b')
    expect(s.drain()).toBe('a\nb')
    expect(s.peek()).toHaveLength(0)
  })

  test('a queued harness turn keeps its mark alone, and loses it joined with typed text', () => {
    const s = new SessionController()
    s.enqueue('continue prompt', { isHarnessTurn: true })
    expect(s.drainTurn()).toEqual({ text: 'continue prompt', isHarnessTurn: true })
    s.enqueue('continue prompt', { isHarnessTurn: true })
    s.enqueue('and fix the tests')
    expect(s.drainTurn()).toEqual({ text: 'continue prompt\nand fix the tests' })
  })

  test('drains to undefined when empty, so callers can tell nothing was waiting', () => {
    expect(new SessionController().drain()).toBeUndefined()
  })

  test('ignores whitespace-only input', () => {
    const s = new SessionController()
    s.enqueue('   ')
    s.enqueue('\n')
    expect(s.peek()).toHaveLength(0)
  })
})

describe('editing the queue', () => {
  const texts = (s: SessionController): string[] => s.peek().map((m) => m.text)

  test('removeAt takes one message out by index, and refuses one that is not there', () => {
    const s = new SessionController()
    for (const t of ['a', 'b', 'c']) s.enqueue(t)
    expect(s.removeAt(1)?.text).toBe('b')
    expect(texts(s)).toEqual(['a', 'c'])
    expect(s.removeAt(2)).toBeUndefined()
    expect(s.removeAt(-1)).toBeUndefined()
    expect(s.removeAt(0.5)).toBeUndefined()
    expect(texts(s)).toEqual(['a', 'c'])
  })

  test('insertAt puts a message back where it was', () => {
    const s = new SessionController()
    for (const t of ['a', 'b', 'c']) s.enqueue(t)
    const taken = s.removeAt(1)
    if (!taken) throw new Error('nothing taken')
    s.insertAt(1, taken)
    expect(texts(s)).toEqual(['a', 'b', 'c'])
    // The same object back: its timestamp and marks are unchanged.
    expect(s.peek()[1]).toBe(taken)
  })

  test('insertAt past the end of a drained queue puts it at the end', () => {
    const s = new SessionController()
    for (const t of ['a', 'b', 'c']) s.enqueue(t)
    const taken = s.removeAt(2)
    if (!taken) throw new Error('nothing taken')
    s.drain()
    s.enqueue('d')
    s.insertAt(2, taken)
    expect(texts(s)).toEqual(['d', 'c'])
  })
})

describe('interrupt', () => {
  test('aborts a running turn', () => {
    const s = new SessionController()
    const signal = s.begin()
    expect(signal.aborted).toBe(false)
    expect(s.interrupt()).toBe(true)
    expect(signal.aborted).toBe(true)
  })

  test('reports false when nothing is running', () => {
    // A stray Esc at the prompt must not read as a successful interrupt, or the UI claims to
    // have stopped something that was never going.
    expect(new SessionController().interrupt()).toBe(false)
  })

  test('each turn gets a fresh signal', () => {
    const s = new SessionController()
    const first = s.begin()
    s.interrupt()
    s.end()
    const second = s.begin()
    expect(first.aborted).toBe(true)
    expect(second.aborted).toBe(false)
  })

  test('interrupted state resets on the next turn', () => {
    const s = new SessionController()
    s.begin()
    s.interrupt()
    expect(s.wasInterrupted).toBe(true)
    s.end()
    s.begin()
    expect(s.wasInterrupted).toBe(false)
  })
})

describe('mode', () => {
  test('defaults to asking before running past the turn cap', () => {
    expect(new SessionController().shouldContinuePastCap()).toBe(false)
  })

  test('auto continues without asking', () => {
    const s = new SessionController()
    s.toggleMode()
    expect(s.get().mode).toBe('auto')
    expect(s.shouldContinuePastCap()).toBe(true)
  })

  test('toggles back', () => {
    const s = new SessionController()
    s.toggleMode()
    s.toggleMode()
    expect(s.get().mode).toBe('ask')
  })
})
