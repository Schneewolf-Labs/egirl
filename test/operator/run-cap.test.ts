import { describe, expect, test } from 'bun:test'
import {
  CAP_GRACE,
  capPlaceholder,
  capRefusal,
  capVerdict,
  type RunCap,
} from '../../src/operator/run-cap'
import { capNote, createRunSignals } from '../../src/operator/run-signals'

const CALLS: RunCap = { max: 30, unit: 'tool call' }
const STEPS: RunCap = { max: 30, unit: 'step' }

describe('capVerdict', () => {
  test('runs up to the cap, refuses through the grace allowance, then stops', () => {
    expect(capVerdict(29, CALLS)).toBe('run')
    expect(capVerdict(30, CALLS)).toBe('last')
    expect(capVerdict(31, CALLS)).toBe('refuse')
    expect(capVerdict(30 + CAP_GRACE, CALLS)).toBe('refuse')
    expect(capVerdict(31 + CAP_GRACE, CALLS)).toBe('stop')
  })
})

describe('cap wording names the limit that fired', () => {
  test('a tool-call cap says tool calls', () => {
    expect(capPlaceholder(CALLS)).toBe(
      '(Stopped at the 30-tool-call limit before writing a reply.)',
    )
    expect(capRefusal(CALLS).output).toContain('Tool limit reached (30 tool calls)')
  })

  test("a step cap keeps the turn-limit placeholder Claude's runs have always had", () => {
    expect(capPlaceholder(STEPS)).toBe('(Stopped at the 30-turn limit before writing a reply.)')
    expect(capRefusal(STEPS).output).toContain('Step limit reached (30 steps)')
  })
})

describe('capNote on a tool-call cap', () => {
  test('fires on the call that leaves the warning window, once, naming tool calls', () => {
    const signals = createRunSignals()
    const notes = Array.from({ length: 30 }, (_, i) => capNote(signals, 30, i + 1))
    expect(notes.findIndex(Boolean)).toBe(26)
    expect(notes[26]).toContain('3 tool calls left in this run — it stops after tool call 30')
    expect(notes.filter(Boolean)).toHaveLength(1)
  })
})
