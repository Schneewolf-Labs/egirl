/**
 * Contract: Rundel (planned PWA; no client code yet), a front end for several egirl instances
 * at once. These are the requests it is designed to make: /info to learn what an instance
 * offers, a paged session list, a live view of a session's run, and errors it can show.
 *
 * If this fails, you are about to break Rundel's design before it exists. Fix egirl, or bump
 * the major version and update docs/api.md.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRunning, resetSessionEvents } from '../../src/agent/session-events'
import { ConversationStore } from '../../src/conversation'
import { ConsoleInbox } from '../../src/report/console-channel'
import { expectFields, fakeOperator, post, readFrames, startServer } from './harness'

interface SessionsPage {
  sessions: Array<{ id: string }>
  next_cursor: string | null
}

describe('Rundel contract', () => {
  let srv: ReturnType<typeof startServer>
  let dir: string
  let store: ConversationStore
  let release: () => void

  beforeEach(() => {
    resetSessionEvents()
    dir = mkdtempSync(join(tmpdir(), 'egirl-rundel-'))
    store = new ConversationStore(join(dir, 'conversations.db'))
    const gate = new Promise<void>((r) => (release = r))
    srv = startServer({
      agentFactory: (id) => fakeOperator(id, id === 'rundel:live' ? { gate } : {}),
      conversationStore: store,
      consoleInbox: new ConsoleInbox('riko'),
      replyBroker: { tryDeliver: () => true },
    })
  })

  afterEach(async () => {
    release()
    // Wait for the server to stop before closing the store: a handler still running a query
    // keeps conversations.db open, and Windows then refuses to delete it (EBUSY).
    await srv.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  test('GET /info: api.version and the features this instance has', async () => {
    const info = (await (await fetch(`${srv.base}/info`)).json()) as Record<string, unknown>
    expectFields(info.api, { version: 'number', features: 'array' })
    const api = info.api as { version: number; features: string[] }
    expect(api.version).toBe(1)
    for (const f of api.features) expect(f).toBeString()
    // This fixture has an inbox but no memory, tasks, OpenAI factory or push: absent means off.
    expect(api).toEqual({
      version: 1,
      features: [
        'chat.stream',
        'sessions',
        'sessions.events',
        'sessions.events.follow',
        'sessions.events.resume',
        'asks',
        'peer',
        'pagination',
      ],
    })
  })

  test('GET /sessions?limit=2: follow next_cursor to null, each session once', async () => {
    const before = ['web:a', 'web:b', 'cli:c', 'task:d', 'peer:e']
    for (const id of before) store.appendMessages(id, [{ role: 'user', content: 'hi' }])

    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const res = await fetch(`${srv.base}/sessions?limit=2${q}`)
      expect(res.status).toBe(200)
      const page = (await res.json()) as SessionsPage
      expect(page.sessions.length).toBeLessThanOrEqual(2)
      for (const s of page.sessions) {
        expectFields(s, {
          id: 'string',
          channel: 'string',
          message_count: 'number',
          busy: 'boolean',
        })
        seen.push(s.id)
      }
      expect(page.next_cursor === null || typeof page.next_cursor === 'string').toBe(true)
      cursor = page.next_cursor
      // A session starts while Rundel is mid-walk.
      if (++pages === 1) store.appendMessages('web:new', [{ role: 'user', content: 'hey' }])
    } while (cursor !== null)

    expect(new Set(seen).size).toBe(seen.length)
    for (const id of before) expect(seen).toContain(id)
    expect(pages).toBeGreaterThanOrEqual(3)
  })

  test('GET /sessions/:id/events: a turn started with POST /chat arrives as events', async () => {
    const turn = post(srv.base, '/chat', { message: 'status?', session_id: 'rundel:live' })
    while (!isRunning('rundel:live')) await Bun.sleep(5)

    const events = await fetch(`${srv.base}/sessions/${encodeURIComponent('rundel:live')}/events`)
    expect(events.status).toBe(200)
    expect(events.headers.get('content-type')).toContain('text/event-stream')
    release()

    const frames = await readFrames(events)
    const types = frames.map((f) => f.t)
    expect(types).toContain('token')
    expect(types).toContain('tool')
    expect(types).toContain('tool_done')
    expect(types.at(-1)).toBe('run_end')
    expectFields(frames.at(-1)?.v, { content: 'string', aborted: 'boolean', awaiting: 'boolean' })
    expect((frames.at(-1)?.v as { content: string }).content).toBe('echo: status?')

    const res = await turn
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toBe('echo: status?')
  })

  test('GET /sessions/:id/events on an idle session: one idle frame, then it closes', async () => {
    const frames = await readFrames(await fetch(`${srv.base}/sessions/rundel%3Aquiet/events`))
    expect(frames).toEqual([{ t: 'idle', v: null }])
  })

  test('an error is a 4xx with body {error: string}', async () => {
    for (const path of ['/sessions?limit=lots', '/sessions?cursor=nope', '/no-such-route']) {
      const res = await fetch(`${srv.base}${path}`)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
      const body = await res.json()
      expectFields(body, { error: 'string' })
    }
  })
})
