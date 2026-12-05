/**
 * Per-turn timestamps. Each message the principal sends reaches the model prefixed with when it
 * arrived, `[Fri 2026-12-04 21:42 EST]`, and is stored that way, so a reloaded or long-running
 * session shows the model how much time passed between messages ("that was four days ago").
 * The system prompt keeps only the day (./context.ts): a time of day there would change the
 * prompt every turn and miss the prompt cache each time.
 *
 * Stamped where a turn enters an operator (prepareRunInput, HostedSession.run, each inject), on
 * the principal's own words only: never a tool result, a nudge or a recall. Wrappers (planning
 * mode, the interjection nudge) go outside the stamp. A text that already carries one is left
 * alone, so a turn handed back in (a retry, a replay) is not stamped twice.
 */

import type { RuntimeConfig } from '../config'

const STAMP_PATTERN =
  /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Za-z0-9+\-:]+\] /

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((p) => p.type === type)?.value ?? ''
}

/** "EST", "UTC", or "UTC+05:30" for a zone with no short name in en-US. */
function zoneName(now: Date, timeZone: string | undefined): string {
  const short = part(
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' }).formatToParts(now),
    'timeZoneName',
  )
  if (short && !/^GMT[+-]/.test(short)) return short === 'GMT' ? 'UTC' : short
  const offset = part(
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(now),
    'timeZoneName',
  )
  return offset.replace(/^GMT/, 'UTC') || 'UTC'
}

/** `[Fri 2026-12-04 21:42 EST]` in the machine's timezone, or `timeZone` when given (tests). */
export function formatTurnStamp(now: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const date = `${part(parts, 'year')}-${part(parts, 'month')}-${part(parts, 'day')}`
  const time = `${part(parts, 'hour')}:${part(parts, 'minute')}`
  return `[${part(parts, 'weekday')} ${date} ${time} ${zoneName(now, timeZone)}]`
}

export function hasTurnStamp(text: string): boolean {
  return STAMP_PATTERN.test(text)
}

/** The text with its arrival stamp in front; unchanged when it already has one. */
export function stampTurn(text: string, now: Date = new Date(), timeZone?: string): string {
  if (hasTurnStamp(text)) return text
  return `${formatTurnStamp(now, timeZone)} ${text}`
}

/** stampTurn when `[conversation] turn_timestamps` is on, else the text as it came. */
export function stampIfEnabled(config: RuntimeConfig, text: string): string {
  return config.conversation.turnTimestamps ? stampTurn(text) : text
}

/** The text without a leading arrival stamp: what a client or a text matcher should see. */
export function stripTurnStamp(text: string): string {
  return text.replace(STAMP_PATTERN, '')
}
