/**
 * The halt over HTTP: GET /halt, POST /halt {reason?}, POST /resume. Admin routes like any other
 * that changes the instance. While halted, the routes that would start an agent run answer 503
 * instead of running.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLoop } from '../src/agent'
import { type APIDeps, startAPIServer } from '../src/api'
import { createHaltSwitch, type HaltSwitch } from '../src/halt/state'
import { DeviceStore } from '../src/pairing/store'

const TOKEN = 'admin-token'

describe('halt API', () => {
  let server: ReturnType<typeof startAPIServer>
  let base = ''
  let halt: HaltSwitch
  let devices: DeviceStore
  let runs: string[]

  const admin = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'egirl-api-halt-'))
    halt = createHaltSwitch({ dbPath: join(dir, 'halt.db') })
    devices = new DeviceStore(join(dir, 'devices.db'))
    runs = []
    const deps: APIDeps = {
      agentFactory: () =>
        ({
          async run(message: string) {
            runs.push(message)
            return { content: 'ok', provider: 'test', usage: { input_tokens: 1, output_tokens: 1 } }
          },
        }) as unknown as AgentLoop,
      agents: new Map(),
      statelessAgentFactory: () =>
        ({
          async run(message: string) {
            runs.push(message)
            return { content: 'ok', provider: 'test', usage: { input_tokens: 1, output_tokens: 1 } }
          },
        }) as never,
      halt,
      devices,
    }
    server = startAPIServer({ host: '127.0.0.1', port: 0, bearerToken: TOKEN }, deps)
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
    halt.close()
    devices.close()
  })

  const post = (path: string, body: unknown, headers: Record<string, string> = admin) =>
    fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })

  test('GET /halt before anything: not halted, nulls for what never happened', async () => {
    const res = await fetch(`${base}/halt`, { headers: admin })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      halted: false,
      at: null,
      by: null,
      reason: null,
      source: 'local',
    })
  })

  test('POST /halt, then the run-starting routes are refused, then POST /resume', async () => {
    const before = Date.now()
    const h = await post('/halt', { reason: 'runaway' })
    expect(h.status).toBe(200)
    const state = (await h.json()) as { halted: boolean; at: number; by: string; reason: string }
    expect(state).toMatchObject({ halted: true, by: 'api', reason: 'runaway', source: 'local' })
    expect(state.at).toBeGreaterThanOrEqual(before)

    const chat = await post('/chat', { message: 'hi' })
    expect(chat.status).toBe(503)
    expect(((await chat.json()) as { error: string }).error).toContain('halted')

    const peer = await post('/peer/message', { from: 'luna', message: 'do a thing' })
    expect(peer.status).toBe(503)
    expect(((await peer.json()) as { error: string }).error).toContain('halted')

    const openai = await post('/v1/chat/completions', {
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(openai.status).toBe(503)
    expect(((await openai.json()) as { error: { message: string } }).error.message).toContain(
      'halted',
    )
    expect(runs).toEqual([])

    // Read-only routes still answer.
    expect((await fetch(`${base}/halt`, { headers: admin })).status).toBe(200)

    const r = await post('/resume', {})
    expect(r.status).toBe(200)
    expect(((await r.json()) as { halted: boolean }).halted).toBe(false)

    const again = await post('/chat', { message: 'hi' })
    expect(again.status).toBe(200)
    expect(runs).toEqual(['hi'])
  })

  test('a reason that is not a string is a 400', async () => {
    const res = await post('/halt', { reason: 42 })
    expect(res.status).toBe(400)
    expect(halt.isHalted()).toBe(false)
  })

  test('needs a token, and a chat-scope device cannot pull it', async () => {
    const anon = await post('/halt', {}, { 'content-type': 'application/json' })
    expect(anon.status).toBe(401)

    const { code } = devices.createCode({ scope: 'chat' })
    const redeemed = devices.redeem(code, 'phone')
    if (!redeemed.ok) throw new Error('pairing failed')
    const chatDevice = {
      authorization: `Bearer ${redeemed.token}`,
      'content-type': 'application/json',
    }
    expect((await post('/halt', {}, chatDevice)).status).toBe(403)
    expect((await post('/resume', {}, chatDevice)).status).toBe(403)
    expect(halt.isHalted()).toBe(false)
  })
})
