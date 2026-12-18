/**
 * Drain over HTTP: GET /drain, POST /drain {timeout_s?, reason?}, DELETE /drain. Admin only:
 * a chat device and the relay token get 403. While this process drains, the run-starting routes
 * answer 503. GET /info says which build the process runs.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type APIDeps, startAPIServer } from '../src/api'
import { createHaltSwitch, type HaltSwitch } from '../src/halt/state'
import { DeviceStore } from '../src/pairing/store'
import { fakeOperator } from './contract/harness'

const TOKEN = 'admin-token'
const RELAY = 'relay-token'

describe('drain API', () => {
  let server: ReturnType<typeof startAPIServer>
  let base = ''
  let halt: HaltSwitch
  let devices: DeviceStore
  let runs: string[]

  const admin = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'egirl-api-drain-'))
    halt = createHaltSwitch({ dbPath: join(dir, 'halt.db') })
    // The api process is a supervised one: it registers, so a drain applies to it.
    halt.drain.register()
    devices = new DeviceStore(join(dir, 'devices.db'))
    runs = []
    const deps: APIDeps = {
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
      halt,
      devices,
    }
    server = startAPIServer(
      { host: '127.0.0.1', port: 0, bearerToken: TOKEN, relayToken: RELAY },
      deps,
    )
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
    halt.close()
    devices.close()
  })

  const send = (method: string, path: string, body?: unknown, headers = admin) =>
    fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })

  test('GET /drain before anything: not draining, nulls for what never happened', async () => {
    const res = await send('GET', '/drain')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      active: false,
      draining_here: false,
      generation: 0,
      requested_at: null,
      deadline: null,
      by: null,
      reason: null,
      outcome: null,
      ended_at: null,
      waiting_on: [],
    })
  })

  test('POST /drain, then the run-starting routes are refused, then DELETE /drain', async () => {
    const before = Date.now()
    const res = await send('POST', '/drain', { reason: 'update to 52e5cf9', timeout_s: 600 })
    expect(res.status).toBe(200)
    const state = (await res.json()) as Record<string, unknown>
    expect(state).toMatchObject({
      active: true,
      draining_here: true,
      generation: 1,
      by: 'api',
      reason: 'update to 52e5cf9',
      outcome: null,
      waiting_on: [process.pid],
    })
    expect(state.requested_at as number).toBeGreaterThanOrEqual(before)
    expect((state.deadline as number) - (state.requested_at as number)).toBe(600_000)

    const chat = await send('POST', '/chat', { message: 'hi' })
    expect(chat.status).toBe(503)
    expect(((await chat.json()) as { error: string }).error).toContain('restarting for an update')
    expect((await send('POST', '/peer/message', { from: 'luna', message: 'x' })).status).toBe(503)
    expect(runs).toEqual([])
    // Not a run: still answered.
    expect((await send('GET', '/sessions')).status).toBe(200)

    const cancel = await send('DELETE', '/drain')
    expect(await cancel.json()).toMatchObject({ active: false, outcome: 'cancelled' })
    expect((await send('POST', '/chat', { message: 'hi' })).status).toBe(200)
    expect(runs).toEqual(['hi'])
  })

  test('the default timeout is an hour', async () => {
    const state = (await (await send('POST', '/drain', {})).json()) as Record<string, number>
    expect(state.deadline - state.requested_at).toBe(3_600_000)
  })

  test('a bad timeout_s or reason is a 400 and changes nothing', async () => {
    for (const body of [
      { timeout_s: 'soon' },
      { timeout_s: 0 },
      { timeout_s: -5 },
      { reason: 7 },
    ]) {
      expect((await send('POST', '/drain', body)).status).toBe(400)
    }
    expect(halt.drain.state().generation).toBe(0)
  })

  test('admin only: no token is 401, a chat device and the relay token are 403', async () => {
    const anon = { 'content-type': 'application/json' }
    expect((await send('POST', '/drain', {}, anon)).status).toBe(401)

    const { code } = devices.createCode({ scope: 'chat' })
    const redeemed = devices.redeem(code, 'phone')
    if (!redeemed.ok) throw new Error('pairing failed')
    const chatDevice = {
      authorization: `Bearer ${redeemed.token}`,
      'content-type': 'application/json',
    }
    const relay = { authorization: `Bearer ${RELAY}`, 'content-type': 'application/json' }
    for (const who of [chatDevice, relay]) {
      expect((await send('GET', '/drain', undefined, who)).status).toBe(403)
      expect((await send('POST', '/drain', {}, who)).status).toBe(403)
      expect((await send('DELETE', '/drain', undefined, who)).status).toBe(403)
    }
    expect(halt.drain.state().generation).toBe(0)
  })

  test('GET /info has the running build and lists drain', async () => {
    const info = (await (await send('GET', '/info')).json()) as {
      version: { release: string; commit: string | null; started_at: number }
      api: { features: string[] }
    }
    expect(typeof info.version.release).toBe('string')
    expect(info.version.commit === null || /^[0-9a-f]{7}$/.test(info.version.commit)).toBe(true)
    expect(info.version.started_at).toBeLessThanOrEqual(Date.now())
    expect(info.version.started_at).toBeGreaterThan(Date.now() - 24 * 60 * 60 * 1000)
    expect(info.api.features).toContain('drain')
  })
})
