/**
 * Contract: Rundel pairing. Rundel (the planned PWA) never holds EGIRL_API_TOKEN. The owner runs
 * `egirl pair`, the phone opens the link, and Rundel trades the code on POST /pair for its own
 * `chat` token, then uses that token for everything it does: /info, the session list, a streamed
 * chat and the live view of a run.
 *
 * If this fails, you are about to break how Rundel gets onto an instance. Fix egirl, or bump
 * the major version and update docs/api.md.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSessionEvents } from '../../src/agent/session-events'
import { DeviceStore } from '../../src/pairing/store'
import { ConsoleInbox } from '../../src/report/console-channel'
import { expectFields, post, readFrames, startServer } from './harness'

describe('Rundel pairing contract', () => {
  let srv: ReturnType<typeof startServer>
  let dir: string
  let devices: DeviceStore

  beforeEach(() => {
    resetSessionEvents()
    dir = mkdtempSync(join(tmpdir(), 'egirl-rundel-pair-'))
    devices = new DeviceStore(join(dir, 'devices.db'))
    srv = startServer({
      devices,
      consoleInbox: new ConsoleInbox('riko'),
      replyBroker: { tryDeliver: () => true },
    })
  })

  afterEach(async () => {
    await srv.stop()
    devices.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const authed = (token: string, path: string, init: RequestInit = {}) =>
    fetch(`${srv.base}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
    })

  test('POST /pair {code, device_name} -> {token, token_id, scope}', async () => {
    const { code } = devices.createCode({ scope: 'chat' })
    const res = await post(srv.base, '/pair', { code, device_name: 'Rundel on iPhone' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expectFields(body, { token: 'string', token_id: 'string', scope: 'string' })
    expect(body.token as string).toStartWith('egd_')
    expect(body.scope).toBe('chat')
  })

  test('a bad code: 401 with an error string Rundel can show', async () => {
    const res = await post(srv.base, '/pair', { code: 'NOTACODE22', device_name: 'x' })
    expect(res.status).toBe(401)
    expectFields(await res.json(), { error: 'string' })
  })

  test('with its token: /info lists pairing, sessions page, chat streams, events attach', async () => {
    const { code } = devices.createCode({ scope: 'chat' })
    const { token } = (await (
      await post(srv.base, '/pair', { code, device_name: 'Rundel' })
    ).json()) as { token: string }

    const info = (await (await authed(token, '/info')).json()) as {
      api: { features: string[] }
    }
    expect(info.api.features).toContain('pairing')

    const chat = await authed(token, '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi', session_id: 'rundel:a', stream: true }),
    })
    expect(chat.status).toBe(200)
    const frames = await readFrames(chat)
    expect(frames.at(-1)?.t).toBe('run_end')

    const sessions = await authed(token, '/sessions?limit=10')
    expect(sessions.status).toBe(200)
    expectFields(await sessions.json(), { sessions: 'array' })

    const events = await authed(token, `/sessions/${encodeURIComponent('rundel:a')}/events`)
    expect(events.status).toBe(200)
    expect((await readFrames(events)).map((f) => f.t)).toEqual(['idle'])
  })

  test('once paired, no token is 401 and an admin route is 403, both with an error string', async () => {
    const { code } = devices.createCode({ scope: 'chat' })
    const { token } = (await (await post(srv.base, '/pair', { code })).json()) as {
      token: string
    }

    const anon = await fetch(`${srv.base}/info`)
    expect(anon.status).toBe(401)
    expectFields(await anon.json(), { error: 'string' })

    const admin = await authed(token, '/memory?q=x')
    expect(admin.status).toBe(403)
    expectFields(await admin.json(), { error: 'string' })
  })
})
