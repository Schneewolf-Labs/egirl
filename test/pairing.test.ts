import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSessionEvents } from '../src/agent/session-events'
import { type APIDeps, startAPIServer } from '../src/api'
import { pairingLink, parsePairArgs } from '../src/commands/pair'
import { formatTokenTable } from '../src/commands/tokens'
import { chatScopeAllows } from '../src/pairing/auth'
import { createFailureLimiter } from '../src/pairing/route'
import { CODE_TTL_MS, DeviceStore, TOKEN_PREFIX } from '../src/pairing/store'
import { ConsoleInbox } from '../src/report/console-channel'
import { fakeOperator } from './contract/harness'

const ADMIN = 'admin-secret-token'

let dir: string
let clock: number
const now = () => clock
let store: DeviceStore
let server: ReturnType<typeof startAPIServer> | undefined
let base: string

function start(opts: { bearerToken?: string; deps?: Partial<APIDeps> } = {}): void {
  server = startAPIServer(
    { host: '127.0.0.1', port: 0, ...(opts.bearerToken && { bearerToken: opts.bearerToken }) },
    {
      agentFactory: (id) => fakeOperator(id),
      agents: new Map(),
      devices: store,
      pairLimiter: createFailureLimiter({ now }),
      consoleInbox: new ConsoleInbox('nina'),
      replyBroker: { tryDeliver: () => true },
      ...opts.deps,
    },
  )
  base = `http://127.0.0.1:${server.port}`
}

function call(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

async function pair(
  code: string,
  deviceName = 'test phone',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call('POST', '/pair', undefined, { code, device_name: deviceName })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function pairedToken(scope: 'chat' | 'admin' = 'chat'): Promise<string> {
  const { code } = store.createCode({ scope })
  const r = await pair(code)
  expect(r.status).toBe(200)
  return r.body.token as string
}

beforeEach(() => {
  resetSessionEvents()
  dir = mkdtempSync(join(tmpdir(), 'egirl-pairing-'))
  clock = 1_800_000_000_000
  store = new DeviceStore(join(dir, 'devices.db'), { now })
})

afterEach(async () => {
  await server?.stop(true)
  server = undefined
  store.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('pairing flow', () => {
  test('a code becomes a scoped egd_ token that works on the API', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat', name: "Nina's phone" })
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTWXYZ2-9]{10}$/)

    const r = await pair(code)
    expect(r.status).toBe(200)
    const token = r.body.token as string
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true)
    // 32 random bytes, base64url: 43 characters.
    expect(token.slice(TOKEN_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]{43,}$/)
    expect(r.body.scope).toBe('chat')
    expect(r.body.token_id).toBeString()

    const chat = await call('POST', '/chat', token, { message: 'hi', session_id: 'web:p' })
    expect(chat.status).toBe(200)
    expect(((await chat.json()) as { content: string }).content).toBe('echo: hi')

    // The owner's --name wins over what the device calls itself.
    const [listed] = store.list()
    expect(listed?.name).toBe("Nina's phone")
    expect(listed?.id).toBe(r.body.token_id as string)
  })

  test('without a name at `egirl pair`, the device name from the request is kept', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    await pair(code, 'pixel\u0007 9')
    expect(store.list()[0]?.name).toBe('pixel 9')
  })

  test('a code is matched case-insensitively, with dashes and spaces ignored', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    const typed = `${code.slice(0, 5).toLowerCase()}-${code.slice(5)} `
    expect((await pair(typed)).status).toBe(200)
  })

  test('a code is single use', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    expect((await pair(code)).status).toBe(200)
    const again = await pair(code)
    expect(again.status).toBe(401)
    expect(again.body.error).toBeString()
    expect(store.list()).toHaveLength(1)
  })

  test('a code expires after ten minutes', async () => {
    start()
    const { code, expiresAt } = store.createCode({ scope: 'chat' })
    expect(expiresAt).toBe(clock + CODE_TTL_MS)
    clock += CODE_TTL_MS
    const r = await pair(code)
    expect(r.status).toBe(401)
    expect(r.body.error).toBeString()

    const fresh = store.createCode({ scope: 'chat' })
    clock += CODE_TTL_MS - 1
    expect((await pair(fresh.code)).status).toBe(200)
  })

  test('a wrong code is 401, and failures are rate-limited per address', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    for (let i = 0; i < 5; i++) {
      const r = await pair('WRONGCODE1')
      expect(r.status).toBe(401)
      expect(r.body.error).toBeString()
    }
    // Limited: even the right code gets nothing, and the code is not burned by trying.
    const limited = await pair(code)
    expect(limited.status).toBe(429)
    expect(limited.body.error).toBeString()
    expect(store.list()).toHaveLength(0)

    clock += 60_001
    expect((await pair(code)).status).toBe(200)
  })

  test('a missing or malformed body is a failed attempt, not a crash', async () => {
    start()
    expect((await call('POST', '/pair', undefined, {})).status).toBe(401)
    expect((await call('POST', '/pair', undefined, null)).status).toBe(401)
    const raw = await fetch(`${base}/pair`, { method: 'POST', body: 'not json' })
    expect(raw.status).toBe(401)
  })

  test('the scope comes from the code, not the request', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    const res = await call('POST', '/pair', undefined, { code, device_name: 'x', scope: 'admin' })
    expect(((await res.json()) as { scope: string }).scope).toBe('chat')
  })

  test('POST /pair is 503 and pairing is not a feature without a device store', async () => {
    start({ deps: { devices: undefined } })
    expect((await pair('ANYTHING12')).status).toBe(503)
    const info = (await (await call('GET', '/info')).json()) as { api: { features: string[] } }
    expect(info.api.features).not.toContain('pairing')
  })

  test('/info lists pairing when it is wired', async () => {
    start({ bearerToken: ADMIN })
    const info = (await (await call('GET', '/info', ADMIN)).json()) as {
      api: { features: string[] }
    }
    expect(info.api.features).toContain('pairing')
  })
})

describe('scopes', () => {
  test('a chat token reaches the chat routes', async () => {
    start({ bearerToken: ADMIN })
    const token = await pairedToken('chat')
    const allowed: Array<[string, string, unknown?]> = [
      ['GET', '/'],
      ['GET', '/info'],
      ['POST', '/chat', { message: 'hi', session_id: 'web:s' }],
      ['GET', '/sessions'],
      ['GET', '/sessions/web%3As'],
      ['GET', '/sessions/web%3As/context'],
      ['GET', '/sessions/web%3As/events'],
      ['POST', '/sessions/web%3As/interrupt', { action: 'abort' }],
      ['POST', '/sessions/web%3As/thinking', { level: 'low' }],
      ['GET', '/asks'],
      ['POST', '/asks/nope/dismiss', {}],
      ['GET', '/v1/models'],
    ]
    for (const [method, path, body] of allowed) {
      const res = await call(method, path, token, body)
      expect({ path, status: res.status }).toEqual({ path, status: 200 })
    }
    // Reached, but nothing behind them on this fixture: not an auth refusal.
    expect((await call('POST', '/asks/nope/reply', token, { reply: 'x' })).status).toBe(404)
    expect((await call('GET', '/push/key', token)).status).toBe(503)
    expect((await call('POST', '/push/subscribe', token, {})).status).toBe(503)
    expect((await call('DELETE', '/push/subscribe', token, {})).status).toBe(503)
    expect((await call('POST', '/push/test', token)).status).toBe(503)
    expect((await call('POST', '/v1/chat/completions', token, {})).status).toBe(503)
  })

  test('a chat token is 403 outside its scope', async () => {
    start({ bearerToken: ADMIN })
    const token = await pairedToken('chat')
    const refused: Array<[string, string]> = [
      ['DELETE', '/sessions/web%3As'],
      ['POST', '/sessions/web%3As/compact'],
      ['GET', '/memory?q=x'],
      ['POST', '/memory'],
      ['DELETE', '/memory/k'],
      ['GET', '/tasks'],
      ['POST', '/tasks'],
      ['POST', '/tasks/t1/run'],
      ['GET', '/prompt'],
      ['GET', '/peers'],
      ['GET', '/peer/identity'],
      ['POST', '/peer/message'],
      ['GET', '/growth'],
      ['GET', '/traces'],
      ['GET', '/nowhere'],
    ]
    for (const [method, path] of refused) {
      const res = await call(method, path, token, method === 'GET' ? undefined : {})
      expect({ path, status: res.status }).toEqual({ path, status: 403 })
      expect(((await res.json()) as { error: unknown }).error).toBeString()
    }
  })

  test('an admin-scope device token reaches the admin routes', async () => {
    start()
    const token = await pairedToken('admin')
    expect((await call('GET', '/prompt', token)).status).toBe(200)
    expect((await call('DELETE', '/sessions/web%3Ax', token)).status).toBe(200)
  })

  test('chatScopeAllows: method matters, not only the path', () => {
    expect(chatScopeAllows('GET', '/sessions/a')).toBe(true)
    expect(chatScopeAllows('DELETE', '/sessions/a')).toBe(false)
    expect(chatScopeAllows('POST', '/sessions/a/compact')).toBe(false)
    expect(chatScopeAllows('POST', '/pair')).toBe(false)
  })
})

describe('tokens', () => {
  test('a revoked token gets 401 on its next request', async () => {
    start({ bearerToken: ADMIN })
    const token = await pairedToken()
    expect((await call('GET', '/info', token)).status).toBe(200)
    const id = store.list()[0]?.id as string
    expect(store.revoke(id)).toBe(true)
    const res = await call('GET', '/info', token)
    expect(res.status).toBe(401)
    expect(((await res.json()) as { error: unknown }).error).toBe('unauthorized')
    expect(store.revoke(id)).toBe(false)
    expect(store.list()[0]?.revokedAt).toBe(clock)
  })

  test('an unknown egd_ token is 401, and /v1 answers in its own error shape', async () => {
    start({ bearerToken: ADMIN })
    await pairedToken()
    expect((await call('GET', '/info', `${TOKEN_PREFIX}forged`)).status).toBe(401)
    const v1 = await call('GET', '/v1/models', `${TOKEN_PREFIX}forged`)
    expect(v1.status).toBe(401)
    expect(((await v1.json()) as { error: { message: string } }).error.message).toBe('unauthorized')
  })

  test('last_used_at is written on use, at most once a minute', async () => {
    start()
    const token = await pairedToken()
    expect(store.list()[0]?.lastUsedAt).toBeUndefined()
    const first = clock
    await call('GET', '/info', token)
    expect(store.list()[0]?.lastUsedAt).toBe(first)
    clock += 30_000
    await call('GET', '/info', token)
    expect(store.list()[0]?.lastUsedAt).toBe(first)
    clock += 30_000
    await call('GET', '/info', token)
    expect(store.list()[0]?.lastUsedAt).toBe(clock)
  })

  test('the database holds no plaintext token or code', async () => {
    start()
    const { code } = store.createCode({ scope: 'chat' })
    const unused = store.createCode({ scope: 'chat' }).code
    const token = (await pair(code)).body.token as string
    await call('GET', '/info', token)

    // Every byte on disk, WAL included, and every value SQLite returns.
    const bytes = ['devices.db', 'devices.db-wal']
      .map((f) => join(dir, f))
      .filter(existsSync)
      .map((p) => readFileSync(p).toString('latin1'))
      .join('')
    const db = new Database(join(dir, 'devices.db'), { readonly: true })
    const values = JSON.stringify([
      db.query('SELECT * FROM pairing_codes').all(),
      db.query('SELECT * FROM device_tokens').all(),
    ])
    db.close()
    for (const secret of [token, token.slice(TOKEN_PREFIX.length), code, unused]) {
      expect(bytes.includes(secret)).toBe(false)
      expect(values.includes(secret)).toBe(false)
    }
    expect(values).toContain(new Bun.CryptoHasher('sha256').update(token).digest('hex'))
  })
})

describe('auth modes', () => {
  test('EGIRL_API_TOKEN keeps working, and a wrong one is 401', async () => {
    start({ bearerToken: ADMIN })
    expect((await call('GET', '/prompt', ADMIN)).status).toBe(200)
    expect((await call('GET', '/prompt', 'wrong')).status).toBe(401)
    expect((await call('GET', '/prompt')).status).toBe(401)
    // Still admin once devices exist.
    await pairedToken()
    expect((await call('GET', '/prompt', ADMIN)).status).toBe(200)
    expect((await call('GET', '/memory?q=x', ADMIN)).status).toBe(503)
  })

  test('POST /pair needs no token even when one is set', async () => {
    start({ bearerToken: ADMIN })
    const { code } = store.createCode({ scope: 'chat' })
    expect((await pair(code)).status).toBe(200)
  })

  test('no token and no devices: open; the first paired device closes it for good', async () => {
    start()
    expect((await call('GET', '/prompt')).status).toBe(200)
    expect((await call('GET', '/info')).status).toBe(200)

    const token = await pairedToken()
    for (const path of ['/prompt', '/info', '/sessions', '/']) {
      const res = await call('GET', path)
      expect({ path, status: res.status }).toEqual({ path, status: 401 })
    }
    expect((await call('GET', '/info', token)).status).toBe(200)
    // Nobody holds admin now: that is what setting EGIRL_API_TOKEN is for.
    expect((await call('GET', '/prompt', token)).status).toBe(403)

    // The routes that carry no data stay open, and pairing still works.
    const page = await call('GET', '/', undefined, undefined, { accept: 'text/html' })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("localStorage.getItem('egirl-token')")
    expect((await call('GET', '/manifest.webmanifest')).status).toBe(200)
    expect((await call('GET', '/sw.js')).status).toBe(200)
    const { code } = store.createCode({ scope: 'chat' })
    expect((await pair(code)).status).toBe(200)

    // Revoking every device does not reopen the API: a revoked token would get back in.
    for (const t of store.list()) store.revoke(t.id)
    expect((await call('GET', '/info')).status).toBe(401)
    expect((await call('GET', '/info', token)).status).toBe(401)
  })

  test('a code minted but never redeemed leaves an open instance open', async () => {
    start()
    store.createCode({ scope: 'chat' })
    expect((await call('GET', '/prompt')).status).toBe(200)
  })
})

describe('commands', () => {
  test('parsePairArgs: chat by default, --name and --scope, unknown flags refused', () => {
    expect(parsePairArgs([])).toEqual({ scope: 'chat' })
    expect(parsePairArgs(['--name', "Nina's phone", '--scope', 'admin'])).toEqual({
      name: "Nina's phone",
      scope: 'admin',
    })
    expect(() => parsePairArgs(['--scope', 'root'])).toThrow()
    expect(() => parsePairArgs(['--name'])).toThrow()
    expect(() => parsePairArgs(['--nmae', 'x'])).toThrow()
  })

  test('pairingLink fills {url} and {code}, encoded; no template, no link', () => {
    expect(
      pairingLink(
        'https://rundel.example/pair#url={url}&code={code}',
        'http://10.0.0.2:3000',
        'AB',
      ),
    ).toBe('https://rundel.example/pair#url=http%3A%2F%2F10.0.0.2%3A3000&code=AB')
    expect(pairingLink(undefined, 'http://x', 'AB')).toBeUndefined()
  })

  test('formatTokenTable: one row per token, revoked ones marked', () => {
    const lines = formatTokenTable([
      { id: 'a1', name: 'phone', scope: 'chat', createdAt: 0 },
      { id: 'b2', name: 'tablet', scope: 'admin', createdAt: 0, lastUsedAt: 0, revokedAt: 0 },
    ])
    expect(lines).toHaveLength(3)
    expect(lines[0]).toStartWith('ID')
    expect(lines[1]).toContain('active')
    expect(lines[2]).toContain('revoked')
  })
})
