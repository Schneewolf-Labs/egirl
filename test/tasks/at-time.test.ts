import { describe, expect, test } from 'bun:test'
import { formatAt, formatLateness, lateBy, parseAt, wallTimeToEpoch } from '../../src/tasks/at-time'

/**
 * The `at` grammar: absolute and ISO wall times in the instance's zone, an ISO instant with an
 * offset, relative durations, today/tomorrow. Bounds: a minute in the past, a year ahead.
 */

const NY = 'America/New_York'
// Sat 2026-12-19 12:00 EST
const NOW = Date.parse('2026-12-19T17:00:00Z')

function at(input: string, now = NOW, tz = NY): number {
  const parsed = parseAt(input, now, tz)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.at
}

function error(input: string, now = NOW, tz = NY): string {
  const parsed = parseAt(input, now, tz)
  if (parsed.ok) throw new Error(`expected "${input}" to be refused`)
  return parsed.error
}

describe('parseAt', () => {
  test('absolute local wall time, read in the given zone', () => {
    expect(at('2026-12-22 09:00')).toBe(Date.parse('2026-12-22T14:00:00Z'))
    expect(at('2026-12-22 09:00:30')).toBe(Date.parse('2026-12-22T14:00:30Z'))
    expect(at('2026-12-22 9:05')).toBe(Date.parse('2026-12-22T14:05:00Z'))
  })

  test('ISO: T separator is a wall time; Z or an offset is that instant', () => {
    expect(at('2026-12-22T09:00')).toBe(Date.parse('2026-12-22T14:00:00Z'))
    expect(at('2026-12-22T09:00Z')).toBe(Date.parse('2026-12-22T09:00:00Z'))
    expect(at('2026-12-22T09:00+01:00')).toBe(Date.parse('2026-12-22T08:00:00Z'))
    expect(at('2026-12-22T09:00-0500')).toBe(Date.parse('2026-12-22T14:00:00Z'))
  })

  test('relative: an exact duration from now, units combine', () => {
    expect(at('in 2h')).toBe(NOW + 2 * 3_600_000)
    expect(at('in 90m')).toBe(NOW + 90 * 60_000)
    expect(at('in 3d')).toBe(NOW + 3 * 86_400_000)
    expect(at('in 1h 30m')).toBe(NOW + 90 * 60_000)
    expect(at('in 1h30m')).toBe(NOW + 90 * 60_000)
    expect(at('In 2 hours')).toBe(NOW + 2 * 3_600_000)
    expect(at('in 1 week')).toBe(NOW + 7 * 86_400_000)
  })

  test('tomorrow and today at a wall time', () => {
    expect(at('tomorrow 09:00')).toBe(Date.parse('2026-12-20T14:00:00Z'))
    expect(at('today 17:00')).toBe(Date.parse('2026-12-19T22:00:00Z'))
    // 23:30 EST on the 19th is already the 20th in UTC; "tomorrow" is still the 20th locally.
    const lateEvening = Date.parse('2026-12-20T04:30:00Z')
    expect(at('tomorrow 08:00', lateEvening)).toBe(Date.parse('2026-12-20T13:00:00Z'))
  })

  test('rejects a time in the past, but allows up to a minute of slack', () => {
    expect(error('2026-12-18 09:00')).toContain('in the past')
    expect(error('2026-12-18 09:00')).toContain('Fri 2026-12-18 09:00 EST')
    expect(error('today 08:00')).toContain('in the past')
    expect(at('2026-12-19 11:59:30')).toBe(NOW - 30_000)
  })

  test('rejects more than a year out', () => {
    expect(error('2028-01-01 09:00')).toContain('more than a year')
    expect(error('in 400d')).toContain('more than a year')
    expect(at('in 365d')).toBe(NOW + 365 * 86_400_000)
  })

  test('rejects garbage with the grammar in the message', () => {
    for (const bad of [
      'next tuesday',
      '9am',
      '09:00',
      '2026-12-22',
      'in',
      'in 2',
      'in 2 fortnights',
      'in 2h and a bit',
      '2026-13-01 09:00',
      '2026-02-30 09:00',
      '2026-12-22 24:00',
      'tomorrow 25:00',
      '',
    ]) {
      const parsed = parseAt(bad, NOW, NY)
      expect(parsed.ok).toBe(false)
    }
    expect(error('next tuesday')).toContain('tomorrow 09:00')
  })
})

describe('across a DST boundary (America/New_York)', () => {
  // 2026-03-08 02:00 EST → 03:00 EDT
  test('wall times either side of spring forward use their own offset', () => {
    const sat = Date.parse('2026-03-07T15:00:00Z') // Sat 10:00 EST
    expect(at('2026-03-08 01:30', sat)).toBe(Date.parse('2026-03-08T06:30:00Z'))
    expect(at('2026-03-08 03:00', sat)).toBe(Date.parse('2026-03-08T07:00:00Z'))
    expect(at('2026-03-09 09:00', sat)).toBe(Date.parse('2026-03-09T13:00:00Z'))
    // "tomorrow 09:00" is 09:00 on the clock, 23 hours away, not 24.
    expect(at('tomorrow 09:00', sat)).toBe(Date.parse('2026-03-08T13:00:00Z'))
    expect(formatAt(at('tomorrow 09:00', sat), NY)).toBe('Sun 2026-03-08 09:00 EDT')
  })

  test('a wall time the clocks skip is refused', () => {
    const sat = Date.parse('2026-03-07T15:00:00Z')
    expect(error('2026-03-08 02:30', sat)).toContain('daylight saving')
  })

  test('the hour repeated in the fall is its first pass', () => {
    // 2026-11-01 02:00 EDT → 01:00 EST: 01:30 happens at 05:30Z and again at 06:30Z.
    expect(
      wallTimeToEpoch({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 }, NY),
    ).toBe(Date.parse('2026-11-01T05:30:00Z'))
  })

  test('relative times are exact durations even across the change', () => {
    const sat = Date.parse('2026-03-07T15:00:00Z')
    expect(at('in 1d', sat)).toBe(sat + 86_400_000)
    expect(formatAt(at('in 1d', sat), NY)).toBe('Sun 2026-03-08 11:00 EDT')
  })
})

describe('formatting', () => {
  test('formatAt carries the weekday and zone', () => {
    expect(formatAt(Date.parse('2026-12-19T22:00:00Z'), NY)).toBe('Sat 2026-12-19 17:00 EST')
  })

  test('lateness', () => {
    expect(lateBy(NOW, NOW + 60_000)).toBeUndefined()
    expect(lateBy(undefined, NOW)).toBeUndefined()
    expect(lateBy(NOW, NOW + 2 * 3_600_000)).toBe(2 * 3_600_000)
    expect(formatLateness(2 * 3_600_000)).toBe('2h')
    expect(formatLateness(125 * 60_000)).toBe('2h 5m')
    expect(formatLateness(12 * 60_000)).toBe('12 min')
    expect(formatLateness(27 * 3_600_000)).toBe('1d 3h')
  })
})
