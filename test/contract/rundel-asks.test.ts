/**
 * Contract: Rundel's inbox. Every wait on a human is in GET /asks with a `kind`, a permission
 * request is answered allow/deny through POST /asks/:id/reply and reaches the waiting code
 * agent, and each new ask sends one Web Push whose payload Rundel's service worker reads.
 *
 * If this fails, you are about to break Rundel's design before it exists. Fix egirl, or bump
 * the major version and update docs/api.md.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSessionEvents } from '../../src/agent/session-events'
import { consoleApprover } from '../../src/permissions/console-approver'
import {
  createPermissionSupervisor,
  type PermissionSupervisor,
} from '../../src/permissions/supervisor'
import {
  createPushNotifier,
  generateVapidKeys,
  type PushPayload,
  PushStore,
  pushNewAsks,
} from '../../src/push'
import { ConsoleInbox } from '../../src/report/console-channel'
import { TaskStore } from '../../src/tasks/store'
import { buildCanUseTool } from '../../src/tools/builtin/code-agent/claude'
import { expectFields, post, quietOperator, startServer } from './harness'

type CanUseTool = ReturnType<typeof buildCanUseTool>
type Asks = { asks: Array<Record<string, unknown>>; next_cursor: string | null }

const COMMAND = 'rm -rf build && git push --force'
const AGENT_REASON = 'Claude Code wants to clean the build and force-push the branch.'

function supervisor(): PermissionSupervisor {
  // Gated by policy.ask_user: only a human may approve these, so they go to the inbox (a
  // judge's own ask_user would go to the operator instead). No judge: the test decides.
  return createPermissionSupervisor({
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
}

/** A Claude Code permission request, as the SDK makes it, from session `web:phone`. */
function requestBash(canUseTool: CanUseTool): ReturnType<CanUseTool> {
  return canUseTool('Bash', { command: COMMAND, description: 'clean and push' }, {
    signal: new AbortController().signal,
    decisionReason: AGENT_REASON,
    toolUseID: 'tool-1',
  } as Parameters<CanUseTool>[2])
}

async function listAsks(base: string): Promise<Asks> {
  const res = await fetch(`${base}/asks`)
  expect(res.status).toBe(200)
  return (await res.json()) as Asks
}

async function waitForAsk(base: string, kind: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 50; i++) {
    const found = (await listAsks(base)).asks.find((a) => a.kind === kind)
    if (found) return found
    await Bun.sleep(10)
  }
  throw new Error(`no ask of kind ${kind}`)
}

describe('Rundel asks contract', () => {
  let srv: ReturnType<typeof startServer>
  let inbox: ConsoleInbox
  let sup: PermissionSupervisor
  let canUseTool: CanUseTool
  let dir: string
  let tasks: TaskStore

  beforeEach(() => {
    resetSessionEvents()
    dir = mkdtempSync(join(tmpdir(), 'egirl-rundel-asks-'))
    tasks = new TaskStore(join(dir, 'tasks.db'))
    inbox = new ConsoleInbox('riko')
    sup = supervisor()
    sup.setApprover(consoleApprover(inbox, 5_000))
    canUseTool = buildCanUseTool(sup.forSession('web:phone'), 'clean up', '/repo', () => {})
    srv = startServer({
      agentFactory: (id) => quietOperator(id),
      consoleInbox: inbox,
      replyBroker: { tryDeliver: () => true },
      taskStore: tasks,
      selfName: 'riko',
    })
  })

  afterEach(async () => {
    await srv.stop()
    tasks.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  test('an escalated permission request appears with kind permission and its context', async () => {
    const pending = requestBash(canUseTool)
    const ask = await waitForAsk(srv.base, 'permission')
    // The fields Stage reads are still there, with their types.
    expectFields(ask, { id: 'string', from: 'string', question: 'string', kind: 'string' })
    expect(ask).toMatchObject({
      kind: 'permission',
      from: 'riko',
      instance: 'riko',
      session_id: 'web:phone',
      asker: 'code_agent:claude',
      answers: ['allow', 'deny'],
      permission: {
        backend: 'claude',
        tool: 'Bash',
        command: COMMAND,
        reason: AGENT_REASON,
        working_dir: '/repo',
      },
    })
    expectFields(ask.permission, { supervisor_reason: 'string' })
    await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'deny' })
    await pending
  })

  test('allow resumes the waiting agent', async () => {
    const pending = requestBash(canUseTool)
    const ask = await waitForAsk(srv.base, 'permission')
    const res = await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'allow' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, delivered: true })
    expect(await pending).toMatchObject({ behavior: 'allow' })
    // Answered: gone from the list, and a second answer finds nothing.
    expect((await listAsks(srv.base)).asks).toEqual([])
    expect((await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'allow' })).status).toBe(404)
  })

  test('deny refuses the action without halting the agent', async () => {
    const pending = requestBash(canUseTool)
    const ask = await waitForAsk(srv.base, 'permission')
    expect((await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'deny' })).status).toBe(200)
    const result = (await pending) as { behavior: string; message?: string; interrupt?: boolean }
    expect(result.behavior).toBe('deny')
    expect(result.interrupt).toBeUndefined()
    expect(result.message).toContain('denied')
  })

  test('a permission reply that is neither allow nor deny is a 400 and keeps it waiting', async () => {
    const pending = requestBash(canUseTool)
    const ask = await waitForAsk(srv.base, 'permission')
    const res = await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'maybe later' })
    expect(res.status).toBe(400)
    expectFields(await res.json(), { error: 'string' })
    expect((await listAsks(srv.base)).asks.length).toBe(1)
    await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'deny' })
    await pending
  })

  test('a parked task appears with kind task_input, and a reply resumes it', async () => {
    const task = tasks.create({
      name: 'nightly',
      description: 'nightly run',
      kind: 'oneshot',
      prompt: 'do the thing',
      channel: 'api',
      channelTarget: 'api:default',
      createdBy: 'user',
    })
    tasks.update(task.id, { status: 'awaiting' })
    const ask = await waitForAsk(srv.base, 'task_input')
    expect(ask).toMatchObject({
      id: `task:${task.id}`,
      kind: 'task_input',
      instance: 'riko',
      session_id: `task:${task.id}`,
      task: { id: task.id, name: 'nightly' },
    })
    const res = await post(srv.base, `/asks/${ask.id}/reply`, { reply: 'use the staging db' })
    expect(await res.json()).toEqual({ ok: true, delivered: true })
    for (let i = 0; i < 50 && tasks.get(task.id)?.status === 'awaiting'; i++) await Bun.sleep(10)
    expect(tasks.get(task.id)?.status).toBe('active')
  })
})

// --- Push --------------------------------------------------------------------

/** A browser's side of a push subscription: the keys, and RFC 8291 decryption with them. */
function fakeBrowser() {
  const ecdh = createECDH('prime256v1')
  const publicKey = ecdh.generateKeys()
  const auth = randomBytes(16)
  const b64 = (b: Buffer) => b.toString('base64url')
  const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest()
  const expand = (prk: Buffer, info: string | Buffer, n: number) =>
    hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n)
  return {
    keys: { p256dh: b64(publicKey), auth: b64(auth) },
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16)
      const idLen = body.readUInt8(20)
      const asPublic = body.subarray(21, 21 + idLen)
      const ciphertext = body.subarray(21 + idLen)
      const shared = ecdh.computeSecret(asPublic)
      const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, asPublic])
      const ikm = expand(hmac(auth, shared), keyInfo, 32)
      const prk = hmac(salt, ikm)
      const cek = expand(prk, 'Content-Encoding: aes128gcm\0', 16)
      const nonce = expand(prk, 'Content-Encoding: nonce\0', 12)
      const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
      const plain = Buffer.concat([
        decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
        decipher.final(),
      ])
      expect(plain[plain.length - 1]).toBe(2)
      return JSON.parse(plain.subarray(0, plain.length - 1).toString())
    },
  }
}

describe('Rundel push contract', () => {
  let dir: string
  let store: PushStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-rundel-push-'))
    store = new PushStore(join(dir, 'push.db'))
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  /** Raise one permission request and one report ask; return what the fake push service got. */
  async function pushesFor(includeText: boolean) {
    const browser = fakeBrowser()
    store.subscribe({ endpoint: 'https://push.example.com/sub/1', ...browser.keys })
    const sent: Array<{ headers: Record<string, string>; payload: PushPayload }> = []
    const push = createPushNotifier(
      store,
      generateVapidKeys(),
      'mailto:egirl@riko',
      async (_url, init) => {
        const body = Buffer.from(init.body as Uint8Array)
        sent.push({
          headers: init.headers as Record<string, string>,
          payload: browser.decrypt(body) as PushPayload,
        })
        return new Response(null, { status: 201 })
      },
    )
    const inbox = new ConsoleInbox('riko')
    pushNewAsks(inbox, push, 'riko', includeText)
    const sup = supervisor()
    sup.setApprover(consoleApprover(inbox, 5_000))
    const canUseTool = buildCanUseTool(sup.forSession('web:phone'), 'clean up', '/repo', () => {})

    const pending = requestBash(canUseTool)
    await inbox.ask('console:nick', 'Ship the release tonight?', 'task:abc')
    await inbox.notice('console:nick', 'nightly done') // one-way: no push
    for (let i = 0; i < 50 && sent.length < 2; i++) await Bun.sleep(10)
    const permission = inbox.list().find((a) => a.kind === 'permission')
    inbox.answerPermission(permission?.id ?? '', 'deny')
    await pending
    return sent
  }

  test('one push per new ask, with the payload shape Rundel reads', async () => {
    const sent = await pushesFor(false)
    expect(sent.length).toBe(2)
    for (const { headers, payload } of sent) {
      expect(headers['Content-Encoding']).toBe('aes128gcm')
      expect(Object.keys(payload).sort()).toEqual(
        ['ask_id', 'body', 'instance', 'kind', 'session_id', 'title'].sort(),
      )
      expectFields(payload, { ask_id: 'string', title: 'string', body: 'string' })
      expect(payload.instance).toBe('riko')
    }
    const byKind = Object.fromEntries(sent.map((s) => [s.payload.kind, s.payload]))
    expect(byKind.permission?.session_id).toBe('web:phone')
    expect(byKind.ask?.session_id).toBe('task:abc')
  })

  test('include_text off: no message text in the payload', async () => {
    const sent = await pushesFor(false)
    for (const { payload } of sent) {
      const raw = JSON.stringify(payload)
      expect(raw).not.toContain('rm -rf')
      expect(raw).not.toContain('force-push')
      expect(raw).not.toContain('Ship the release')
    }
  })

  test('include_text on: the body carries the command and the question', async () => {
    const sent = await pushesFor(true)
    const byKind = Object.fromEntries(sent.map((s) => [s.payload.kind, s.payload]))
    expect(byKind.permission?.body).toContain(COMMAND)
    expect(byKind.ask?.body).toContain('Ship the release tonight?')
  })
})
