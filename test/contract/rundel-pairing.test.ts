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
import { consoleApprover } from '../../src/permissions/console-approver'
import { createPermissionSupervisor } from '../../src/permissions/supervisor'
import { ConsoleInbox } from '../../src/report/console-channel'
import { buildCanUseTool } from '../../src/tools/builtin/code-agent/claude'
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

describe('Rundel pairing contract: permission asks', () => {
  const ADMIN_TOKEN = 'admin-secret'
  let srv: ReturnType<typeof startServer>
  let dir: string
  let devices: DeviceStore
  let canUseTool: ReturnType<typeof buildCanUseTool>

  beforeEach(() => {
    resetSessionEvents()
    dir = mkdtempSync(join(tmpdir(), 'egirl-rundel-pair-perm-'))
    devices = new DeviceStore(join(dir, 'devices.db'))
    const inbox = new ConsoleInbox('riko')
    // Gated by policy.ask_user: only a human may approve these, so they go to the inbox (a
    // judge's own ask_user would go to the operator instead). No judge: the test decides.
    const sup = createPermissionSupervisor({
      config: {
        mode: 'supervised',
        defaultAction: 'deny',
        thinkBeforeDeciding: false,
        minConfidence: 0.65,
        askUserBelowConfidence: false,
        readOnlyTier: true,
        memoryRecall: false,
        memoryWrite: false,
        policy: { allow: [], deny: [], askUser: ['git push --force'] },
      },
    })
    sup.setApprover(consoleApprover(inbox, 5_000))
    canUseTool = buildCanUseTool(sup.forSession('web:phone'), 'clean up', '/repo', () => {})
    srv = startServer(
      { devices, consoleInbox: inbox, replyBroker: { tryDeliver: () => true } },
      { bearerToken: ADMIN_TOKEN },
    )
  })

  afterEach(async () => {
    await srv.stop()
    devices.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  async function pairToken(scope: 'chat' | 'admin'): Promise<string> {
    const { code } = devices.createCode({ scope })
    const res = await post(srv.base, '/pair', { code, device_name: `Rundel ${scope}` })
    return ((await res.json()) as { token: string }).token
  }

  function requestForcePush(): ReturnType<typeof canUseTool> {
    return canUseTool('Bash', { command: 'git push --force', description: 'push' }, {
      signal: new AbortController().signal,
      decisionReason: 'Claude Code wants to force-push the branch.',
      toolUseID: 'tool-1',
    } as Parameters<typeof canUseTool>[2])
  }

  async function waitForPermission(token: string): Promise<string> {
    for (let i = 0; i < 50; i++) {
      const res = await fetch(`${srv.base}/asks`, { headers: { authorization: `Bearer ${token}` } })
      const { asks } = (await res.json()) as { asks: Array<{ id: string; kind: string }> }
      const found = asks.find((a) => a.kind === 'permission')
      if (found) return found.id
      await Bun.sleep(10)
    }
    throw new Error('no permission ask')
  }

  const reply = (token: string, id: string, answer: string) =>
    fetch(`${srv.base}/asks/${id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ reply: answer }),
    })

  test('a chat device cannot allow: 403, and the request is still waiting', async () => {
    const token = await pairToken('chat')
    let settled = false
    const pending = requestForcePush().then((r) => {
      settled = true
      return r
    })
    const id = await waitForPermission(token)
    const res = await reply(token, id, 'allow')
    expect(res.status).toBe(403)
    expectFields(await res.json(), { error: 'string' })
    await Bun.sleep(50)
    expect(settled).toBe(false)
    // Still listed, and still answerable: the owner's deny clears it.
    expect(await waitForPermission(token)).toBe(id)
    expect((await reply(ADMIN_TOKEN, id, 'deny')).status).toBe(200)
    expect(await pending).toMatchObject({ behavior: 'deny' })
  })

  test('a chat device can deny', async () => {
    const token = await pairToken('chat')
    const pending = requestForcePush()
    const id = await waitForPermission(token)
    const res = await reply(token, id, 'deny')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, delivered: true })
    expect(await pending).toMatchObject({ behavior: 'deny' })
  })

  test('the admin token can allow', async () => {
    const pending = requestForcePush()
    const id = await waitForPermission(ADMIN_TOKEN)
    const res = await reply(ADMIN_TOKEN, id, 'allow')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, delivered: true })
    expect(await pending).toMatchObject({ behavior: 'allow' })
  })

  test('an admin device can allow', async () => {
    const token = await pairToken('admin')
    const pending = requestForcePush()
    const id = await waitForPermission(token)
    const res = await reply(token, id, 'allow')
    expect(res.status).toBe(200)
    expect(await pending).toMatchObject({ behavior: 'allow' })
  })
})
