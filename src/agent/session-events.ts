/**
 * Session event bus — the one place a live run announces itself and narrates what it is doing.
 *
 * Every Operator run publishes here regardless of who started it (a chat request, a background
 * task, a peer message, the CLI), so anything that wants to watch a session — the SSE spectator
 * route, the trace journal, a future channel — subscribes here instead of being threaded into
 * the loop's `events` handler by each caller. The wire shape is `{ t, v }` end to end: the same
 * object a subscriber receives is what goes down an SSE connection.
 *
 * A module-level singleton, like the trace store and the logger: one process, one set of
 * sessions, and the loop must be able to publish without every constructor site being taught
 * about a bus.
 */

import type { Operator } from '../operator/types'

export type SessionEvent =
  /** A run began on this session. */
  | { t: 'run_start'; v: { message: string } }
  /** An operator message was queued into the running turn (Operator.inject). */
  | { t: 'inject'; v: string }
  | { t: 'reasoning'; v: string }
  | { t: 'token'; v: string }
  /**
   * A tool call the model is still writing, throttled: its name, the argument characters so
   * far, and the `path` argument once it has streamed in full. Never the arguments themselves.
   */
  | { t: 'tool_input'; v: { name: string; chars: number; path?: string } }
  /** Tool calls about to execute: name and the arguments as JSON, so a watcher sees what a long tool is doing while it runs. */
  | { t: 'tool'; v: { name: string; args: string }[] }
  | {
      t: 'tool_done'
      v: { name: string; success: boolean; args: string; output: string }
    }
  /** The repeat detector flagged calls in a batch as a likely loop (names of the calls). */
  | { t: 'repeat_warning'; v: string[] }
  /** A security event the user should hear about: an egress block, injected instructions. */
  | { t: 'security'; v: string }
  /** One completed inference, with everything the journal keeps. */
  | {
      t: 'turn'
      v: {
        model: string
        input_tokens: number
        output_tokens: number
        duration_ms: number
        content: string
        thinking: string
        tool_calls: string
      }
    }
  | {
      t: 'run_end'
      v: {
        content: string
        input_tokens: number
        output_tokens: number
        turns: number
        duration_ms: number
        aborted: boolean
        awaiting: boolean
        /** Present (true) only when the turn cap ended the run. */
        turn_limit_reached?: boolean
      }
    }
  /** The run threw. Always the last event of a run that ends this way. */
  | { t: 'error'; v: string }

/** `id` is the event's resume id (see `eventsSince`), the SSE `id:` line on the wire. */
export type SessionListener = (event: SessionEvent, id: string) => void
export type GlobalListener = (sessionId: string, event: SessionEvent) => void

interface RunningEntry {
  loop: Operator
  startedAt: number
}

/**
 * Resume buffer limits: each session keeps its last EVENT_BUFFER_MAX events, none older than
 * EVENT_BUFFER_MS, so a client that dropped off can reconnect with Last-Event-ID and get what
 * it missed. Whichever limit is hit first wins; a session quiet for EVENT_BUFFER_MS has its
 * buffer freed entirely.
 */
export const EVENT_BUFFER_MAX = 500
export const EVENT_BUFFER_MS = 5 * 60_000

interface Buffered {
  n: number
  at: number
  event: SessionEvent
}

/** Every event of the session with a sequence number above `floor` is in `events`. */
interface EventBuffer {
  events: Buffered[]
  floor: number
  timer?: ReturnType<typeof setTimeout>
}

// Ids are `<boot>-<n>`: n is one process-wide counter (so monotonic per session, and never
// reused when a buffer is freed and rebuilt), boot tells an id from a previous process apart.
const BOOT = Date.now().toString(36)
let counter = 0
// Every event of a freed buffer has n <= freedThrough, so a new buffer starts with that floor.
let freedThrough = 0

const running = new Map<string, RunningEntry>()
const listeners = new Map<string, Set<SessionListener>>()
const globalListeners = new Set<GlobalListener>()
const buffers = new Map<string, EventBuffer>()

const formatId = (n: number): string => `${BOOT}-${n}`

function prune(buf: EventBuffer, now: number): void {
  while (
    buf.events.length > EVENT_BUFFER_MAX ||
    (buf.events.length > 0 && (buf.events[0] as Buffered).at <= now - EVENT_BUFFER_MS)
  ) {
    buf.floor = (buf.events.shift() as Buffered).n
  }
}

function freeBuffer(sessionId: string, buf: EventBuffer): void {
  clearTimeout(buf.timer)
  freedThrough = Math.max(freedThrough, buf.events.at(-1)?.n ?? buf.floor)
  buffers.delete(sessionId)
}

/** One timer per buffer, due when its oldest event expires; frees the buffer once it is empty. */
function armExpiry(sessionId: string, buf: EventBuffer): void {
  if (buf.timer || buf.events.length === 0) return
  const wait = (buf.events[0] as Buffered).at + EVENT_BUFFER_MS - Date.now()
  buf.timer = setTimeout(() => {
    buf.timer = undefined
    prune(buf, Date.now())
    if (buf.events.length === 0) freeBuffer(sessionId, buf)
    else armExpiry(sessionId, buf)
  }, Math.max(wait, 0) + 1)
  // A buffer must not keep a finished process alive.
  ;(buf.timer as { unref?: () => void }).unref?.()
}

function record(sessionId: string, event: SessionEvent): number {
  const n = ++counter
  let buf = buffers.get(sessionId)
  if (!buf) {
    buf = { events: [], floor: freedThrough }
    buffers.set(sessionId, buf)
  }
  const now = Date.now()
  buf.events.push({ n, at: now, event })
  prune(buf, now)
  armExpiry(sessionId, buf)
  return n
}

export function publish(sessionId: string, event: SessionEvent): void {
  const id = formatId(record(sessionId, event))
  // A subscriber that throws must not take the run down with it: it is an observer.
  for (const fn of listeners.get(sessionId) ?? []) {
    try {
      fn(event, id)
    } catch {}
  }
  for (const fn of globalListeners) {
    try {
      fn(sessionId, event)
    } catch {}
  }
}

/** Watch one session. Returns the unsubscribe function. */
export function subscribe(sessionId: string, listener: SessionListener): () => void {
  let set = listeners.get(sessionId)
  if (!set) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(sessionId)
  }
}

/** Watch every session. Returns the unsubscribe function. */
export function subscribeAll(listener: GlobalListener): () => void {
  globalListeners.add(listener)
  return () => {
    globalListeners.delete(listener)
  }
}

/**
 * Mark a run as live and announce it. The loop handle is what interrupt/inject reach for by
 * session id, wherever the run was started from.
 */
export function startRun(sessionId: string, loop: Operator, message: string): void {
  running.set(sessionId, { loop, startedAt: Date.now() })
  publish(sessionId, { t: 'run_start', v: { message } })
}

/** The run is over, one way or the other. Cleared before publishing so `isRunning` agrees. */
export function endRun(
  sessionId: string,
  event: Extract<SessionEvent, { t: 'run_end' | 'error' }>,
): void {
  running.delete(sessionId)
  publish(sessionId, event)
}

export function isRunning(sessionId: string): boolean {
  return running.has(sessionId)
}

export function anyRunning(): boolean {
  return running.size > 0
}

export function runningSessions(): string[] {
  return [...running.keys()]
}

/** The loop driving a session's in-flight run, if any. */
export function runningLoop(sessionId: string): Operator | undefined {
  return running.get(sessionId)?.loop
}

/**
 * The session's events published after `lastId`, oldest first, for a client resuming with
 * Last-Event-ID. Undefined when they can't all be given -- the id is older than the buffer,
 * from another process, or not one of ours -- so the client must refetch the session instead.
 */
export function eventsSince(
  sessionId: string,
  lastId: string,
): { id: string; event: SessionEvent }[] | undefined {
  const m = /^([0-9a-z]+)-(\d+)$/.exec(lastId)
  if (!m || m[1] !== BOOT) return undefined
  const n = Number(m[2])
  if (n > counter) return undefined
  let buf = buffers.get(sessionId)
  if (buf) {
    prune(buf, Date.now())
    if (buf.events.length === 0) {
      freeBuffer(sessionId, buf)
      buf = undefined
    }
  }
  if (n < (buf?.floor ?? freedThrough)) return undefined
  return (buf?.events ?? [])
    .filter((e) => e.n > n)
    .map((e) => ({ id: formatId(e.n), event: e.event }))
}

/**
 * Where the session's event stream stands now, as an event id: a frame that isn't itself a bus
 * event (`idle`, `gap`) carries it, so a client that resumes from it misses nothing after it.
 */
export function currentEventId(sessionId: string): string {
  return formatId(buffers.get(sessionId)?.events.at(-1)?.n ?? counter)
}

/** Drop a session's resume buffer: it was deleted, and resuming it must report a gap. */
export function forgetSessionEvents(sessionId: string): void {
  const buf = buffers.get(sessionId)
  if (buf) freeBuffer(sessionId, buf)
}

/** How many events the session's resume buffer holds; for tests and introspection. */
export function bufferedEventCount(sessionId: string): number {
  return buffers.get(sessionId)?.events.length ?? 0
}

/** Test hook: forget every run, listener and buffer. */
export function resetSessionEvents(): void {
  running.clear()
  listeners.clear()
  globalListeners.clear()
  for (const buf of buffers.values()) clearTimeout(buf.timer)
  buffers.clear()
}
