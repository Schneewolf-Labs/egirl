import { type SessionEvent, subscribeAll } from '../agent/session-events'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { knownToolPhrase } from './status-line'

/**
 * The bot's Discord presence as a glance at what she is doing: "Thinking", "Running a shell
 * command", "Checking GitHub" while any run is live, back to idle when the last one ends.
 *
 * It watches the session bus (agent/session-events.ts), so every run in the process counts:
 * Discord turns, other channels' turns and background tasks alike. Busy is a set of live
 * sessions -- a run_start adds one, its run_end or error (published from the loop's finally, so
 * aborts and crashes included) removes it -- and the latest activity of any of them wins.
 *
 * Privacy: presence is public to every member of every guild the bot is in. The text is only ever
 * a phrase from a fixed table keyed by tool NAME (status-line.ts's knownToolPhrase), or one of
 * the fixed words below. Arguments, outputs, tokens and unknown tool names never reach it.
 *
 * Discord throttles presence updates, so they go out at most once per `minIntervalMs`; a burst
 * in between coalesces into its latest state, which is always flushed. Every update is cosmetic:
 * a failure is logged and nothing else happens.
 */

export interface DiscordPresenceConfig {
  enabled: boolean
  /** Activity text while nothing runs. Absent: plain online, no activity. */
  idleText?: string
}

/** The part of discord.js's PresenceData sent here. */
export interface PresenceData {
  status: 'online'
  activities: Array<{ name: string; type: number; state: string }>
}

/** The part of discord.js's ClientUser used here. */
export interface PresenceUser {
  setPresence(data: PresenceData): unknown
}

export interface PresenceOptions {
  idleText?: string
  minIntervalMs?: number
  now?: () => number
}

export interface DiscordPresence {
  /** Feed one session-bus event. Never throws. */
  observe(sessionId: string, event: SessionEvent): void
  /** Send the current state now, throttle aside: the client has just (re)connected. */
  refresh(): void
  stop(): void
}

/** discord.js ActivityType.Custom: the activity is shown as plain text, with no "Playing". */
const CUSTOM_ACTIVITY = 4
/** Discord's cap on a custom status. */
const MAX_TEXT_LENGTH = 128
const WORKING = 'Working'
const THINKING = 'Thinking'
const WRITING = 'Writing'

/** A tool call as a presence line: a fixed phrase for a known tool, "Working" for any other. */
export function presenceForTool(name: string): string {
  const phrase = knownToolPhrase(name)
  if (!phrase) return WORKING
  return phrase.charAt(0).toUpperCase() + phrase.slice(1)
}

/** What a bus event says she is doing, or undefined when it is not an activity. */
export function presenceForEvent(event: SessionEvent): string | undefined {
  switch (event.t) {
    case 'run_start':
    case 'reasoning':
    case 'tool_done':
      return THINKING
    case 'token':
      return WRITING
    case 'tool': {
      const last = event.v[event.v.length - 1]
      return last ? presenceForTool(last.name) : WORKING
    }
    default:
      return undefined
  }
}

/** The presence payload: online, with the text as a custom status or no activity at all. */
export function presenceData(text: string | undefined): PresenceData {
  if (!text) return { status: 'online', activities: [] }
  return {
    status: 'online',
    activities: [
      { name: 'Custom Status', type: CUSTOM_ACTIVITY, state: text.slice(0, MAX_TEXT_LENGTH) },
    ],
  }
}

export function createDiscordPresence(
  user: () => PresenceUser | undefined,
  opts: PresenceOptions = {},
): DiscordPresence {
  const minIntervalMs = opts.minIntervalMs ?? 5_000
  const now = opts.now ?? Date.now
  const idleText = opts.idleText?.trim() || undefined
  const busy = new Set<string>()
  let activity = THINKING
  // What Discord shows: a freshly logged-in bot is plain online.
  let shown: string | undefined
  let lastSentAt = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined
  let isStopped = false

  const desired = (): string | undefined => (busy.size > 0 ? activity : idleText)

  const send = (): void => {
    timer = undefined
    if (isStopped) return
    const text = desired()
    shown = text
    lastSentAt = now()
    const target = user()
    if (!target) return
    try {
      const result = target.setPresence(presenceData(text))
      if (result instanceof Promise) {
        result.catch((error) => log.debug('discord', `Presence not set: ${errorMessage(error)}`))
      }
    } catch (error) {
      log.debug('discord', `Presence not set: ${errorMessage(error)}`)
    }
  }

  const schedule = (): void => {
    if (isStopped || timer) return
    if (desired() === shown) return
    const wait = lastSentAt + minIntervalMs - now()
    if (wait <= 0) {
      send()
      return
    }
    // The flush sends whatever is current when it fires, so a burst costs one update.
    timer = setTimeout(() => {
      if (desired() !== shown) send()
      else timer = undefined
    }, wait)
    ;(timer as { unref?: () => void }).unref?.()
  }

  return {
    observe(sessionId, event) {
      if (event.t === 'run_end' || event.t === 'error') {
        busy.delete(sessionId)
      } else {
        const next = presenceForEvent(event)
        if (!next) return
        // Only run_start opens a run. Any other event for a session not in the set is stale (it
        // arrived after its run_end) and must not resurrect it, or it would stay busy forever.
        if (event.t === 'run_start') busy.add(sessionId)
        else if (!busy.has(sessionId)) return
        activity = next
      }
      schedule()
    },
    refresh() {
      if (isStopped) return
      clearTimeout(timer)
      send()
    },
    stop() {
      isStopped = true
      clearTimeout(timer)
      timer = undefined
    },
  }
}

/**
 * Drive the bot's presence from the session bus. Undefined when presence is off (no config, or
 * enabled false): then nothing here ever touches it.
 */
export function startDiscordPresence(
  config: DiscordPresenceConfig | undefined,
  user: () => PresenceUser | undefined,
  opts: Omit<PresenceOptions, 'idleText'> = {},
): DiscordPresence | undefined {
  if (!config?.enabled) return undefined
  const presence = createDiscordPresence(user, { ...opts, idleText: config?.idleText })
  const unsubscribe = subscribeAll((sessionId, event) => presence.observe(sessionId, event))
  return {
    observe: presence.observe,
    refresh: presence.refresh,
    stop() {
      unsubscribe()
      presence.stop()
    },
  }
}
