/**
 * Contract: Rundel watching a session from a phone over a flaky network. It holds one
 * `GET /sessions/:id/events?follow=1` open across runs, and when the connection drops it
 * reconnects with the last SSE id it saw (Last-Event-ID, or `last_event_id` on EventSource's
 * first connect) to get exactly what it missed, or `gap` when that is no longer buffered.
 *
 * If this fails, you are about to break Rundel's design before it exists. Fix egirl, or bump
 * the major version and update docs/api.md.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  bufferedEventCount,
  EVENT_BUFFER_MAX,
  EVENT_BUFFER_MS,
  eventsSince,
  publish,
  resetSessionEvents,
  subscribe,
} from '../../src/agent/session-events'
import { type Frame, post, readSSE, sseBlock, startServer } from './harness'

interface IdFrame {
  id: string | undefined
  frame: Frame
}

/** An events stream read block by block, for a stream that doesn't end on its own. */
function openEvents(url: string, headers: Record<string, string> = {}) {
  const ctl = new AbortController()
  const response = fetch(url, { headers, signal: ctl.signal })
  const dec = new TextDecoder()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let buf = ''

  async function nextBlock(): Promise<string | undefined> {
    if (!reader) {
      const body = (await response).body
      if (!body) throw new Error('no body')
      reader = body.getReader()
    }
    for (;;) {
      const i = buf.indexOf('\n\n')
      if (i >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        return block
      }
      const { value, done } = await reader.read()
      if (done) return undefined
      buf += dec.decode(value, { stream: true })
    }
  }

  async function nextFrame(): Promise<IdFrame | undefined> {
    for (;;) {
      const block = await nextBlock()
      if (block === undefined) return undefined
      if (block.startsWith(':')) continue
      const { id, data } = sseBlock(block)
      return { id, frame: JSON.parse(data ?? 'null') as Frame }
    }
  }

  /** Frames up to and including the first of type `t`. */
  async function until(t: string): Promise<IdFrame[]> {
    const out: IdFrame[] = []
    for (;;) {
      const f = await nextFrame()
      if (!f) throw new Error(`stream ended before ${t}: ${JSON.stringify(out)}`)
      out.push(f)
      if (f.frame.t === t) return out
    }
  }

  return { response, nextBlock, nextFrame, until, close: () => ctl.abort() }
}

const eventsUrl = (base: string, id: string, query = '') =>
  `${base}/sessions/${encodeURIComponent(id)}/events${query}`

describe('Rundel events: follow and resume', () => {
  let srv: ReturnType<typeof startServer>
  const open: Array<{ close: () => void }> = []
  const watch = (url: string, headers?: Record<string, string>) => {
    const s = openEvents(url, headers)
    open.push(s)
    return s
  }

  beforeEach(() => {
    resetSessionEvents()
    srv = startServer({}, { followKeepaliveMs: 40 })
  })

  afterEach(async () => {
    for (const s of open.splice(0)) s.close()
    setSystemTime()
    await srv.stop()
    resetSessionEvents()
  })

  test('/info lists sessions.events.follow and sessions.events.resume', async () => {
    const info = (await (await fetch(`${srv.base}/info`)).json()) as {
      api: { features: string[] }
    }
    expect(info.api.features).toContain('sessions.events.follow')
    expect(info.api.features).toContain('sessions.events.resume')
  })

  test('follow=1: idle first, then two runs on one connection, and it stays open', async () => {
    const s = watch(eventsUrl(srv.base, 'rundel:f', '?follow=1'))
    expect((await s.response).headers.get('content-type')).toContain('text/event-stream')
    const first = await s.nextFrame()
    expect(first?.frame).toEqual({ t: 'idle', v: null })
    expect(first?.id).toBeString()

    for (const message of ['one', 'two']) {
      await post(srv.base, '/chat', { message, session_id: 'rundel:f' })
      const run = await s.until('run_end')
      expect(run[0]?.frame).toEqual({ t: 'run_start', v: { message } })
      expect((run.at(-1)?.frame.v as { content: string }).content).toBe(`echo: ${message}`)
      // Every bus frame has an id, and no two are the same.
      for (const f of run) expect(f.id).toBeString()
      expect(new Set(run.map((f) => f.id)).size).toBe(run.length)
    }

    // Still open after the second run_end: the next thing on the wire is a keepalive.
    expect(await s.nextBlock()).toBe(': keepalive')
  })

  test('follow=1 on an idle session sends keepalive comments', async () => {
    const s = watch(eventsUrl(srv.base, 'rundel:ka', '?follow=1'))
    expect((await s.nextFrame())?.frame.t).toBe('idle')
    expect(await s.nextBlock()).toBe(': keepalive')
    expect(await s.nextBlock()).toBe(': keepalive')
  })

  test('reconnecting with Last-Event-ID replays exactly the missed events', async () => {
    const sid = 'rundel:resume'
    // `truth` never drops; `phone` drops mid-run and reconnects after another whole run.
    const truth = watch(eventsUrl(srv.base, sid, '?follow=1'))
    const phone = watch(eventsUrl(srv.base, sid, '?follow=1'))
    await truth.until('idle')
    await phone.until('idle')

    await post(srv.base, '/chat', { message: 'one', session_id: sid })
    const seen = await truth.until('run_end')
    const phoneSeen = await phone.until('tool')
    phone.close()
    await post(srv.base, '/chat', { message: 'two', session_id: sid })
    seen.push(...(await truth.until('run_end')))

    const last = phoneSeen.at(-1)?.id as string
    const expected = seen.slice(seen.findIndex((f) => f.id === last) + 1)
    expect(expected.length).toBeGreaterThan(8)

    for (const [url, headers] of [
      [eventsUrl(srv.base, sid, '?follow=1'), { 'last-event-id': last }],
      [eventsUrl(srv.base, sid, `?follow=1&last_event_id=${encodeURIComponent(last)}`), {}],
    ] as const) {
      const again = watch(url, headers)
      const replay = await again.until('idle')
      expect(replay.slice(0, -1)).toEqual(expected)
      // Caught up: resuming from the idle frame's id has nothing more to replay.
      const caughtUp = watch(eventsUrl(srv.base, sid), { 'last-event-id': replay.at(-1)?.id ?? '' })
      expect((await caughtUp.until('idle')).map((f) => f.frame.t)).toEqual(['idle'])
    }
  })

  test('an id older than the buffer, deleted, expired or not ours gets gap first', async () => {
    const sid = 'rundel:old'
    const ids: string[] = []
    const unsubscribe = subscribe(sid, (_ev, id) => ids.push(id))
    for (let i = 0; i < EVENT_BUFFER_MAX + 50; i++) publish(sid, { t: 'token', v: String(i) })
    unsubscribe()

    const framesFor = async (lastId: string) =>
      (
        await readSSE(
          await fetch(eventsUrl(srv.base, sid), { headers: { 'last-event-id': lastId } }),
        )
      ).data.map((d) => JSON.parse(d) as Frame)

    // Pruned past: the client can't be given what it missed.
    expect(await framesFor(ids[0] as string)).toEqual([
      { t: 'gap', v: null },
      { t: 'idle', v: null },
    ])
    // Still buffered: exactly the events after it.
    const replay = await framesFor(ids[100] as string)
    expect(replay.length).toBe(ids.length - 101 + 1)
    expect(replay[0]).toEqual({ t: 'token', v: '101' })
    expect(replay.at(-1)).toEqual({ t: 'idle', v: null })

    for (const bogus of ['nope', '0-1', `${ids[0]}999999`]) {
      expect((await framesFor(bogus))[0]).toEqual({ t: 'gap', v: null })
    }

    // Aged out.
    setSystemTime(new Date(Date.now() + EVENT_BUFFER_MS + 1000))
    expect((await framesFor(ids[300] as string))[0]).toEqual({ t: 'gap', v: null })
  })

  test('the buffer stays bounded and is freed when the session is deleted', async () => {
    const sid = 'rundel:bounded'
    const ids: string[] = []
    const unsubscribe = subscribe(sid, (_ev, id) => ids.push(id))
    for (let i = 0; i < EVENT_BUFFER_MAX * 4; i++) publish(sid, { t: 'token', v: 'x'.repeat(10) })
    unsubscribe()
    expect(bufferedEventCount(sid)).toBe(EVENT_BUFFER_MAX)
    const buffered = ids.at(-10) as string
    expect(eventsSince(sid, buffered)?.length).toBe(9)

    const res = await fetch(`${srv.base}/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(bufferedEventCount(sid)).toBe(0)
    // What was buffered is gone with it: resuming from there is a gap now.
    expect(eventsSince(sid, buffered)).toBeUndefined()
    // The newest id missed nothing, so it still resumes cleanly, with nothing to replay.
    expect(eventsSince(sid, ids.at(-1) as string)).toEqual([])

    // A quiet session's buffer empties once its events age out.
    publish(sid, { t: 'token', v: 'later' })
    expect(bufferedEventCount(sid)).toBe(1)
    setSystemTime(new Date(Date.now() + EVENT_BUFFER_MS + 1000))
    eventsSince(sid, ids.at(-1) as string)
    expect(bufferedEventCount(sid)).toBe(0)
  })

  test('a plain request has no id: lines: ids are only for follow or resume', async () => {
    // Fetch-based readers that split on a blank line and keep blocks starting with `data:`
    // (the console's, until it parsed line by line) drop every frame that leads with `id:`.
    const sid = 'rundel:plain'
    const res = await fetch(eventsUrl(srv.base, sid))
    const text = await res.text()
    expect(text).toContain('data: {"t":"idle","v":null}')
    expect(text).not.toMatch(/^id:/m)
  })

  test('without follow: an idle session is one idle frame, then the stream closes', async () => {
    const res = await fetch(eventsUrl(srv.base, 'rundel:quiet'))
    const { data } = await readSSE(res)
    expect(data.map((d) => JSON.parse(d))).toEqual([{ t: 'idle', v: null }])
  })
})
