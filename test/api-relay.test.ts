/**
 * The relay scope: EGIRL_RELAY_TOKEN reaches only POST /chat and is the only token whose
 * `relay_caller` on POST /chat is honored. Then, end to end, the switchboard against a real API.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSessionEvents } from '../src/agent/session-events'
import { type APIDeps, startAPIServer } from '../src/api'
import { type RunningSwitchboard, startSwitchboard } from '../src/commands/switchboard'
import { authorize, scopeMayAllowPermission } from '../src/pairing/auth'
import { DeviceStore } from '../src/pairing/store'
import { ConsoleInbox } from '../src/report/console-channel'
import { resolveSwitchboardConfig } from '../src/switchboard/config'
import { createDiscordApi } from '../src/switchboard/discord-api'
import { log } from '../src/util/logger'
import { fakeOperator } from './contract/harness'
import { BOT_TOKEN, fakeDiscord, fakeGateway, waitFor } from './switchboard/fakes'

const ADMIN = 'admin-secret'
const RELAY = 'relay-secret'
const NINA = { surface: 'discord', user_id: '42', name: 'Nina', allowed: true, owner: true }

let server: ReturnType<typeof startAPIServer> | undefined
let devices: DeviceStore | undefined
let switchboard: RunningSwitchboard | undefined
let runs: string[] = []

function start(opts: { bearerToken?: string; deps?: Partial<APIDeps> } = {}): string {
  resetSessionEvents()
  runs = []
  const dir = mkdtempSync(join(tmpdir(), 'egirl-relay-'))
  devices = new DeviceStore(join(dir, 'devices.db'))
  server = startAPIServer(
    {
      host: '127.0.0.1',
      port: 0,
      relayToken: RELAY,
      ...(opts.bearerToken && { bearerToken: opts.bearerToken }),
    },
    {
      agentFactory: (id) => {
        const op = fakeOperator(id)
        const run = op.run.bind(op)
        op.run = (message, options) => {
          runs.push(message)
          return run(message, options)
        }
        return op
      },
      agents: new Map(),
      devices,
      ...opts.deps,
    },
  )
  return `http://127.0.0.1:${server.port}`
}

afterEach(async () => {
  await switchboard?.stop()
  switchboard = undefined
  server?.stop(true)
  server = undefined
  devices?.close()
  devices = undefined
})

const chat = (base: string, token: string | undefined, body: Record<string, unknown>) =>
  fetch(`${base}/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  })

describe('authorize with a relay token', () => {
  const req = (method: string, path: string, token: string) =>
    new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}` } })

  test('the relay token gets the relay scope on chat routes, and 403 elsewhere', () => {
    expect(authorize(req('POST', '/chat', RELAY), '/chat', ADMIN, undefined, RELAY)).toEqual({
      ok: true,
      scope: 'relay',
    })
    const memory = authorize(req('GET', '/memory', RELAY), '/memory', ADMIN, undefined, RELAY)
    expect(memory.ok).toBe(false)
    expect(!memory.ok && memory.status).toBe(403)
  })

  test('the relay token is 403 on every other route, chat-scope and open routes included', () => {
    const refused: Array<[string, string, Record<string, string>?]> = [
      // Chat-scope routes the switchboard doesn't call, the permission reply above all.
      ['POST', '/asks/abc/reply'],
      ['POST', '/asks/abc/dismiss'],
      ['GET', '/asks'],
      ['GET', '/info'],
      ['GET', '/sessions'],
      ['GET', '/sessions/switchboard:1'],
      ['POST', '/sessions/switchboard:1/interrupt'],
      ['POST', '/push/subscribe'],
      ['POST', '/v1/chat/completions'],
      // Admin routes.
      ['GET', '/memory'],
      ['POST', '/halt'],
      // Open routes: the relay check runs ahead of isOpenRoute, on purpose.
      ['GET', '/', { accept: 'text/html' }],
      ['GET', '/manifest.webmanifest'],
      ['GET', '/sw.js'],
      ['POST', '/pair'],
    ]
    for (const [method, path, headers] of refused) {
      const r = new Request(`http://x${path}`, {
        method,
        headers: { authorization: `Bearer ${RELAY}`, ...headers },
      })
      // With auth on and with auth off: the relay token is never `open` either way.
      for (const admin of [ADMIN, undefined]) {
        const d = authorize(r, path, admin, undefined, RELAY)
        expect({ method, path, admin, ok: d.ok, status: !d.ok && d.status }).toEqual({
          method,
          path,
          admin,
          ok: false,
          status: 403,
        })
      }
    }
  })

  test('only admin, or an API with auth off, may allow a permission request', () => {
    expect(scopeMayAllowPermission('admin')).toBe(true)
    expect(scopeMayAllowPermission('open')).toBe(true)
    // Fail closed: chat, relay, a scope added later, or none at all can only deny.
    for (const scope of ['chat', 'relay', 'operator', '', undefined]) {
      expect(scopeMayAllowPermission(scope)).toBe(false)
    }
  })

  test('the admin token is still admin, and with no relay token configured nothing is relay', () => {
    expect(authorize(req('POST', '/chat', ADMIN), '/chat', ADMIN, undefined, RELAY)).toEqual({
      ok: true,
      scope: 'admin',
    })
    expect(authorize(req('POST', '/chat', RELAY), '/chat', ADMIN, undefined, undefined).ok).toBe(
      false,
    )
  })
})

describe("a code agent's permission request and the relay token", () => {
  const reply = (base: string, token: string, id: string, answer: string) =>
    fetch(`${base}/asks/${id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ reply: answer }),
    })

  for (const bearerToken of [ADMIN, undefined]) {
    test(`relay can't allow or deny it; admin still can (auth ${bearerToken ? 'on' : 'off'})`, async () => {
      const inbox = new ConsoleInbox('kira')
      const base = start({
        ...(bearerToken && { bearerToken }),
        deps: { consoleInbox: inbox, replyBroker: { tryDeliver: () => true } },
      })
      let settled = false
      const pending = inbox
        .askPermission(
          {
            backend: 'claude',
            command: 'git push --force',
            reason: 'push',
            supervisorReason: 'ask_user',
            workingDir: '/repo',
          },
          5_000,
        )
        .then((a) => {
          settled = true
          return a
        })
      const id = inbox.list()[0]?.id ?? ''
      for (const answer of ['allow', 'deny']) {
        expect((await reply(base, RELAY, id, answer)).status).toBe(403)
      }
      await Bun.sleep(20)
      expect(settled).toBe(false)
      expect((await reply(base, bearerToken ?? 'anything', id, 'allow')).status).toBe(200)
      expect(await pending).toBe('allow')
    })
  }
})

describe('POST /chat with relay_caller', () => {
  test('is honored with the relay token and passes Discord surfaceNote to agentFactory', async () => {
    let seenNote: string | undefined
    const base = start({
      bearerToken: ADMIN,
      deps: {
        agentFactory: (id, opts) => {
          seenNote = opts?.surfaceNote
          return fakeOperator(id)
        },
      },
    })
    const res = await chat(base, RELAY, {
      message: 'hello',
      session_id: 'switchboard:1',
      relay_caller: NINA,
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toBe('echo: hello')
    expect(seenNote).toContain('talking with Nina')
    expect(seenNote).toContain('Do not write markdown pipe tables')
  })

  test('is refused with the admin token, a device token, or no token on an open API', async () => {
    const base = start({ bearerToken: ADMIN })
    const body = { message: 'hello', relay_caller: NINA }
    expect((await chat(base, ADMIN, body)).status).toBe(403)

    const code = devices?.createCode({ scope: 'admin' }).code ?? ''
    const paired = (await (
      await fetch(`${base}/pair`, { method: 'POST', body: JSON.stringify({ code }) })
    ).json()) as { token: string }
    expect((await chat(base, paired.token, body)).status).toBe(403)
    server?.stop(true)

    const open = start()
    expect((await chat(open, undefined, body)).status).toBe(403)
    // The same message without the assertion runs as it always has.
    expect((await chat(open, undefined, { message: 'hello' })).status).toBe(200)
    expect(runs).toEqual(['hello'])
  })

  test('the relay token is recognised on an open API too', async () => {
    const base = start()
    const res = await chat(base, RELAY, { message: 'hi', relay_caller: NINA })
    expect(res.status).toBe(200)
  })

  test('a caller who is neither allowed nor owner is refused', async () => {
    const base = start({ bearerToken: ADMIN })
    const res = await chat(base, RELAY, {
      message: 'hi',
      relay_caller: { ...NINA, allowed: false, owner: false },
    })
    expect(res.status).toBe(403)
    expect(runs).toEqual([])
  })

  test('a malformed assertion is a 400', async () => {
    const base = start({ bearerToken: ADMIN })
    expect(
      (await chat(base, RELAY, { message: 'hi', relay_caller: { allowed: true } })).status,
    ).toBe(400)
  })

  test('slash commands are checked against the caller, as on a Discord channel', async () => {
    const config = {
      channels: { discord: { builtinPermission: 'owner' } },
      tools: { skillManage: false },
    } as never
    const base = start({ bearerToken: ADMIN, deps: { config } })
    const guest = { ...NINA, user_id: '7', owner: false }
    const locked = await chat(base, RELAY, { message: '/think high', relay_caller: guest })
    expect(((await locked.json()) as { content: string }).content).toContain('🔒')

    const ok = await chat(base, RELAY, { message: '/think high', relay_caller: NINA })
    const body = (await ok.json()) as { content: string; provider: string }
    expect(body.provider).toBe('command')
    expect(body.content).not.toContain('🔒')
    expect(runs).toEqual([])
  })

  test('a relayed command answers a streaming request with a run_end frame', async () => {
    const base = start({ bearerToken: ADMIN })
    const res = await chat(base, RELAY, { message: '/think low', relay_caller: NINA, stream: true })
    const text = await res.text()
    expect(text).toContain('"t":"run_end"')
    expect(runs).toEqual([])
  })

  test('without relay_caller, a slash command still reaches the model as before', async () => {
    const base = start({ bearerToken: ADMIN })
    const res = await chat(base, ADMIN, { message: '/think high' })
    expect(((await res.json()) as { content: string }).content).toBe('echo: /think high')
  })
})

describe('switchboard → agent API, end to end', () => {
  test('a Discord message runs on the agent as the relayed caller and the streamed reply is posted', async () => {
    const base = start({ bearerToken: ADMIN })
    const discord = fakeDiscord()
    const gateway = fakeGateway()
    const lines: string[] = []
    const record = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      spyOn(log, level).mockImplementation(record),
    )
    try {
      switchboard = await startSwitchboard(
        resolveSwitchboardConfig({
          guild_id: '1',
          new_category_id: '2',
          allowed_users: ['42'],
          agents: [{ name: 'kira', api_url: base, api_token_env: 'KIRA_RELAY' }],
        }),
        {
          env: { EGIRL_SWITCHBOARD_TOKEN: BOT_TOKEN, KIRA_RELAY: RELAY },
          stateDir: mkdtempSync(join(tmpdir(), 'egirl-relay-sb-')),
          api: createDiscordApi(BOT_TOKEN, discord.fetch),
          gateway,
          editIntervalMs: 0,
        },
      )
      const channelId = switchboard.store.get('kira')?.channelId ?? ''
      gateway.emit({ channelId, authorId: '42', content: 'hello there' })
      await waitFor(() => discord.messages.some((m) => m.content === 'echo: hello there'))
      expect(runs).toEqual(['hello there'])
      expect(discord.messages.at(-1)?.username).toBe('kira')

      const webhookToken = switchboard.store.get('kira')?.webhookToken ?? ''
      for (const line of lines) {
        for (const secret of [BOT_TOKEN, RELAY, webhookToken]) expect(line).not.toContain(secret)
      }
      expect(lines.some((l) => l.includes('Relayed turn on switchboard:'))).toBe(true)
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })
})
