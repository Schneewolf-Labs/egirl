import { formatTurnStamp } from '../agent/turn-stamp'

/**
 * `at` for one-shot tasks: when a wake-up or a reminder is due. A small, fixed grammar, no
 * natural-language parsing, so a misread is an error rather than a guess:
 *
 *   2026-12-22 09:00        absolute, local wall time (seconds optional: 09:00:30)
 *   2026-12-22T09:00        ISO; with a Z or ±HH:MM offset it is that instant instead
 *   in 2h / in 90m / in 3d  relative: an exact duration from now (m, h, d, w; combine: in 1h 30m)
 *   tomorrow 09:00          that wall time tomorrow; `today 17:00` likewise
 *
 * Wall times are read in the instance's timezone: the machine's (the TZ the process runs
 * under), the same one the system prompt's date line names and cron schedules run in. A wall
 * time that does not exist (skipped by a DST change) is refused; one that happens twice (the
 * hour repeated in the fall) is the first.
 */

/** A due time may be this far in the past and still be accepted (it runs straight away). */
export const AT_PAST_TOLERANCE_MS = 60_000
/** Furthest ahead a due time may be. */
export const AT_MAX_AHEAD_MS = 366 * 86_400_000

export const AT_GRAMMAR_HINT =
  'Use "2026-12-22 09:00", "2026-12-22T09:00", "in 2h", "in 1h 30m", "in 3d", "tomorrow 09:00" or "today 17:00".'

export type AtParse = { ok: true; at: number } | { ok: false; error: string }

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
}

const ABSOLUTE = /^(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2}):(\d{2})(?::(\d{2}))?(z|[+-]\d{2}:?\d{2})?$/
const RELATIVE_SEGMENT = /(\d+)\s*([a-z]+)/g
const DAY_TIME = /^(today|tomorrow)\s+(\d{1,2}):(\d{2})$/

interface WallTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function wallTimeAt(epochMs: number, timeZone: string | undefined): WallTime {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(epochMs))
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  }
}

function asUtc(w: WallTime): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
}

/** The zone's offset from UTC at an instant, in ms (EST: -5h). */
function offsetAt(epochMs: number, timeZone: string | undefined): number {
  return asUtc(wallTimeAt(epochMs, timeZone)) - Math.floor(epochMs / 1000) * 1000
}

function sameWallTime(a: WallTime, b: WallTime): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  )
}

/** The instant a wall time names in a zone; undefined when DST skips it. */
export function wallTimeToEpoch(w: WallTime, timeZone: string | undefined): number | undefined {
  const guess = asUtc(w)
  // Of the offsets either side of the guess, the earlier instant that reads back as `w` wins:
  // in the repeated fall hour that is the first pass.
  const candidates = [
    guess - offsetAt(guess - 86_400_000, timeZone),
    guess - offsetAt(guess + 86_400_000, timeZone),
  ]
    .filter((t) => sameWallTime(wallTimeAt(t, timeZone), w))
    .sort((a, b) => a - b)
  return candidates[0]
}

function validWallTime(w: WallTime): boolean {
  if (w.month < 1 || w.month > 12 || w.hour > 23 || w.minute > 59 || w.second > 59) return false
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day))
  return d.getUTCMonth() === w.month - 1 && d.getUTCDate() === w.day
}

function parseOffset(raw: string): number {
  if (raw === 'z') return 0
  const sign = raw.startsWith('-') ? -1 : 1
  const digits = raw.slice(1).replace(':', '')
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000
}

function resolve(input: string, now: number, timeZone: string | undefined): AtParse {
  const text = input.trim().toLowerCase().replace(/\s+/g, ' ')

  const abs = ABSOLUTE.exec(text)
  if (abs) {
    const w: WallTime = {
      year: Number(abs[1]),
      month: Number(abs[2]),
      day: Number(abs[3]),
      hour: Number(abs[4]),
      minute: Number(abs[5]),
      second: Number(abs[6] ?? 0),
    }
    if (!validWallTime(w)) return { ok: false, error: `"${input}" is not a valid date and time.` }
    if (abs[7]) return { ok: true, at: asUtc(w) - parseOffset(abs[7]) }
    const at = wallTimeToEpoch(w, timeZone)
    if (at === undefined) {
      return {
        ok: false,
        error: `"${input}" does not exist in ${zoneLabel(timeZone)}: the clocks skip that hour (daylight saving).`,
      }
    }
    return { ok: true, at }
  }

  if (text.startsWith('in ')) {
    const rest = text.slice(3).replace(/\band\b|,/g, ' ')
    let total = 0
    let consumed = ''
    for (const m of rest.matchAll(RELATIVE_SEGMENT)) {
      const unit = UNIT_MS[m[2] ?? '']
      if (!unit)
        return { ok: false, error: `Unknown unit "${m[2]}" in "${input}". ${AT_GRAMMAR_HINT}` }
      total += Number(m[1]) * unit
      consumed += m[0]
    }
    if (total > 0 && consumed.replace(/\s/g, '') === rest.replace(/\s/g, '')) {
      return { ok: true, at: now + total }
    }
  }

  const dayTime = DAY_TIME.exec(text)
  if (dayTime) {
    const today = wallTimeAt(now, timeZone)
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day))
    if (dayTime[1] === 'tomorrow') date.setUTCDate(date.getUTCDate() + 1)
    const w: WallTime = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: Number(dayTime[2]),
      minute: Number(dayTime[3]),
      second: 0,
    }
    if (!validWallTime(w)) return { ok: false, error: `"${input}" is not a valid time of day.` }
    const at = wallTimeToEpoch(w, timeZone)
    if (at === undefined) {
      return {
        ok: false,
        error: `"${input}" does not exist in ${zoneLabel(timeZone)}: the clocks skip that hour (daylight saving).`,
      }
    }
    return { ok: true, at }
  }

  return { ok: false, error: `Could not parse at: "${input}". ${AT_GRAMMAR_HINT}` }
}

/**
 * Parse an `at` expression into epoch ms and check it is within bounds: not more than a minute
 * past, not more than a year ahead. Errors say what it resolved to, so a misread shows.
 */
export function parseAt(input: string, now: number = Date.now(), timeZone?: string): AtParse {
  const parsed = resolve(input, now, timeZone)
  if (!parsed.ok) return parsed
  if (parsed.at < now - AT_PAST_TOLERANCE_MS) {
    return {
      ok: false,
      error: `"${input}" is in the past: it resolved to ${formatAt(parsed.at, timeZone)}, and it is now ${formatAt(now, timeZone)}.`,
    }
  }
  if (parsed.at > now + AT_MAX_AHEAD_MS) {
    return {
      ok: false,
      error: `"${input}" is more than a year away (${formatAt(parsed.at, timeZone)}). Pick something sooner.`,
    }
  }
  return parsed
}

function zoneLabel(timeZone: string | undefined): string {
  return timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local time'
}

/** "Sat 2026-12-19 17:00 EST": weekday and zone, so a misread date or zone is visible. */
export function formatAt(epochMs: number, timeZone?: string): string {
  return formatTurnStamp(new Date(epochMs), timeZone).slice(1, -1)
}

/** "2h 5m", "3d 4h", "12 min": how late a due time was met. */
export function formatLateness(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`
}

/** A due time met within this is on time; past it the run or the reminder says it is late. */
export const LATE_AFTER_MS = 2 * 60_000

/** How late a due task is running, when late enough to say so. */
export function lateBy(dueAt: number | undefined, now: number): number | undefined {
  if (dueAt === undefined) return undefined
  const late = now - dueAt
  return late > LATE_AFTER_MS ? late : undefined
}

/** What a wake-up prompt that starts late opens with. */
export function wakeLateNote(dueAt: number, lateMs: number, timeZone?: string): string {
  return `[Running late: this wake-up was due ${formatAt(dueAt, timeZone)} and is starting ${formatLateness(lateMs)} late (the instance was down, halted or busy at the due time). Allow for that: anything time-bound in the request below may have passed.]`
}
