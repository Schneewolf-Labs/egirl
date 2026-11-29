/**
 * Contract: Rundel as a browser PWA on its own origin, calling egirl cross-origin. The browser
 * preflights each request (it sends Authorization and JSON), then reads the response only if
 * Access-Control-Allow-Origin names Rundel's origin -- SSE streams and errors included.
 *
 * If this fails, Rundel's browser will refuse every response from egirl. Fix egirl, or bump
 * the major version and update docs/api.md.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLoop } from '../../src/agent'
import { isRunning, resetSessionEvents } from '../../src/agent/session-events'
import { loadConfig } from '../../src/config'
import { parseCorsOrigins } from '../../src/config/cors'
import type { StatelessAgentFactory } from '../../src/openai-compat'
import { fakeOperator, readFrames, startServer } from './harness'

const RUNDEL = 'https://rundel.example.org'
const EVIL = 'https://evil.example.com'
const TOKEN = 'rundel-secret'
const auth = { authorization: `Bearer ${TOKEN}` }

const openai: StatelessAgentFactory = () =>
  fakeOperator(`openai:${crypto.randomUUID()}`) as unknown as AgentLoop

function preflight(base: string, path: string, origin: string, method = 'GET'): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': method,
      'access-control-request-headers': 'authorization, content-type',
    },
  })
}

function chat(base: string, origin: string, body: unknown): Promise<Response> {
  return fetch(`${base}/chat`, {
    method: 'POST',
    headers: { ...auth, origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const CORS_HEADERS = [
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-max-age',
  'access-control-allow-credentials',
]

function corsHeadersOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of CORS_HEADERS) {
    const v = res.headers.get(h)
    if (v !== null) out[h] = v
  }
  return out
}

describe('Rundel CORS contract', () => {
  let srv: ReturnType<typeof startServer> | undefined
  let release = () => {}

  function start(corsOrigins?: string[]): NonNullable<typeof srv> {
    resetSessionEvents()
    const gate = new Promise<void>((r) => (release = r))
    srv = startServer(
      {
        agentFactory: (id) => fakeOperator(id, id === 'rundel:live' ? { gate } : {}),
        statelessAgentFactory: openai,
      },
      { bearerToken: TOKEN, ...(corsOrigins && { corsOrigins }) },
    )
    return srv
  }

  afterEach(async () => {
    release()
    await srv?.stop()
    srv = undefined
  })

  test('preflight from an allowlisted origin: 204, no token needed, the grant Rundel needs', async () => {
    const { base } = start([RUNDEL, 'http://localhost:5173'])
    for (const path of ['/sessions', '/chat', '/v1/chat/completions', '/no-such-route']) {
      const res = await preflight(base, path, RUNDEL, 'POST')
      expect(res.status).toBe(204)
      expect(res.headers.get('access-control-allow-origin')).toBe(RUNDEL)
      const methods = (res.headers.get('access-control-allow-methods') ?? '').split(/,\s*/)
      for (const m of ['GET', 'POST', 'DELETE']) expect(methods).toContain(m)
      expect(res.headers.get('access-control-allow-headers')).toBe(
        'authorization, content-type, last-event-id',
      )
      expect(res.headers.get('access-control-max-age')).toBe('600')
      expect(res.headers.get('vary')).toContain('Origin')
      expect(res.headers.get('access-control-allow-credentials')).toBeNull()
    }
  })

  test('a real GET carries Allow-Origin and Vary, and errors do too', async () => {
    const { base } = start([RUNDEL])
    const ok = await fetch(`${base}/info`, { headers: { ...auth, origin: RUNDEL } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('access-control-allow-origin')).toBe(RUNDEL)
    expect(ok.headers.get('vary')).toContain('Origin')
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull()

    // Rundel has to be able to read why: a 401 and a 404 it cannot see are just "network error".
    const noToken = await fetch(`${base}/sessions`, { headers: { origin: RUNDEL } })
    expect(noToken.status).toBe(401)
    expect(noToken.headers.get('access-control-allow-origin')).toBe(RUNDEL)
    const missing = await fetch(`${base}/no-such-route`, { headers: { ...auth, origin: RUNDEL } })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('access-control-allow-origin')).toBe(RUNDEL)

    const models = await fetch(`${base}/v1/models`, { headers: { ...auth, origin: RUNDEL } })
    expect(models.status).toBe(200)
    expect(models.headers.get('access-control-allow-origin')).toBe(RUNDEL)
  })

  test('SSE responses carry it: /chat stream and /sessions/:id/events', async () => {
    const { base } = start([RUNDEL])
    const stream = await chat(base, RUNDEL, {
      message: 'hi',
      session_id: 'rundel:stream',
      stream: true,
    })
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    expect(stream.headers.get('access-control-allow-origin')).toBe(RUNDEL)
    expect((await readFrames(stream)).at(-1)?.t).toBe('run_end')

    const turn = chat(base, RUNDEL, { message: 'status?', session_id: 'rundel:live' })
    while (!isRunning('rundel:live')) await Bun.sleep(5)
    const events = await fetch(`${base}/sessions/${encodeURIComponent('rundel:live')}/events`, {
      headers: { ...auth, origin: RUNDEL, 'last-event-id': '0' },
    })
    expect(events.headers.get('content-type')).toContain('text/event-stream')
    expect(events.headers.get('access-control-allow-origin')).toBe(RUNDEL)
    release()
    expect((await readFrames(events)).at(-1)?.t).toBe('run_end')
    expect((await turn).status).toBe(200)
  })

  test('a non-listed origin gets no CORS headers and still needs the token', async () => {
    const { base } = start([RUNDEL])
    const pre = await preflight(base, '/sessions', EVIL)
    expect(pre.status).toBe(204)
    expect(corsHeadersOf(pre)).toEqual({})

    const anon = await fetch(`${base}/sessions`, { headers: { origin: EVIL } })
    expect(anon.status).toBe(401)
    expect(corsHeadersOf(anon)).toEqual({})

    const authed = await fetch(`${base}/info`, { headers: { ...auth, origin: EVIL } })
    expect(authed.status).toBe(200)
    expect(corsHeadersOf(authed)).toEqual({})

    // A near miss is a different origin: no trailing-slash or port leniency.
    for (const near of [`${RUNDEL}/`, `${RUNDEL}:8443`, 'http://rundel.example.org']) {
      const res = await fetch(`${base}/info`, { headers: { ...auth, origin: near } })
      expect(corsHeadersOf(res)).toEqual({})
    }
  })

  test('unset config: no CORS headers anywhere, OPTIONS handled as before', async () => {
    const { base } = start()
    const pre = await preflight(base, '/sessions', RUNDEL)
    // As before CORS existed: OPTIONS is just an unauthenticated request to an unknown route.
    expect(pre.status).toBe(401)
    expect(corsHeadersOf(pre)).toEqual({})
    expect(pre.headers.get('vary')).toBeNull()

    for (const path of ['/info', '/sessions', '/no-such-route', '/v1/models']) {
      const res = await fetch(`${base}${path}`, { headers: { ...auth, origin: RUNDEL } })
      expect(corsHeadersOf(res)).toEqual({})
      expect(res.headers.get('vary')).toBeNull()
    }
    const stream = await chat(base, RUNDEL, { message: 'hi', session_id: 's', stream: true })
    expect(corsHeadersOf(stream)).toEqual({})
    await stream.text()
  })
})

describe('cors_origins validation', () => {
  test('accepts exact origins and drops duplicates', () => {
    expect(
      parseCorsOrigins([RUNDEL, 'http://localhost:5173', RUNDEL, 'http://100.64.0.7:3000']),
    ).toEqual([RUNDEL, 'http://localhost:5173', 'http://100.64.0.7:3000'])
    expect(parseCorsOrigins([])).toEqual([])
  })

  test('rejects * and any wildcard, saying why', () => {
    expect(() => parseCorsOrigins(['*'])).toThrow(/any website/)
    expect(() => parseCorsOrigins(['https://*.example.org'])).toThrow(/not allowed/)
  })

  test('rejects malformed origins with a clear error', () => {
    for (const bad of [
      'rundel.example.org',
      `${RUNDEL}/`,
      `${RUNDEL}/app`,
      'https://Rundel.example.org',
      'https://rundel.example.org:443',
      'ftp://rundel.example.org',
      'null',
      '',
    ]) {
      expect(() => parseCorsOrigins([bad])).toThrow(/cors_origins/)
    }
    expect(() => parseCorsOrigins([`${RUNDEL}/`])).toThrow(`did you mean "${RUNDEL}"`)
    expect(() => parseCorsOrigins(RUNDEL)).toThrow(/array/)
    expect(() => parseCorsOrigins([3000])).toThrow(/not a string/)
  })

  test('egirl.toml: loads cors_origins, defaults to empty, refuses * at startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egirl-cors-'))
    const before = process.env.EGIRL_CONFIG
    const load = (api: string) => {
      const path = join(dir, 'egirl.toml')
      writeFileSync(
        path,
        `[workspace]\npath = "${dir.replace(/\\/g, '/')}"\n\n[channels.api]\n${api}\n`,
      )
      process.env.EGIRL_CONFIG = path
      return loadConfig()
    }
    try {
      expect(load('port = 3000').channels.api?.corsOrigins).toEqual([])
      expect(load(`cors_origins = ["${RUNDEL}"]`).channels.api?.corsOrigins).toEqual([RUNDEL])
      expect(() => load('cors_origins = ["*"]')).toThrow(/any website/)
      expect(() => load(`cors_origins = ["${RUNDEL}/"]`)).toThrow(/not an exact origin/)
    } finally {
      if (before === undefined) delete process.env.EGIRL_CONFIG
      else process.env.EGIRL_CONFIG = before
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
