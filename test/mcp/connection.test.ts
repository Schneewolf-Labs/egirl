/**
 * A streamable-HTTP server that restarts forgets its sessions, and the client has to notice and
 * start a new one rather than failing every call until egirl itself is restarted. Exercised
 * against a minimal in-process server that behaves like Wald does for a stale session id: HTTP
 * 404 with `{"error":{"code":-32600,"message":"Session not found"}}`.
 *
 * The line that matters most is between "the server rejected the call" (safe to re-send, even a
 * message) and "the call may have run" (a timeout or a dropped connection: never re-sent).
 */

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { connectMcpServers, type McpConnection } from '../../src/mcp/client'
import { log } from '../../src/util/logger'

const JSON_HEADERS = { 'content-type': 'application/json' }

const state = {
  sessions: new Set<string>(),
  initializes: 0,
  executed: [] as string[],
  nextSession: 1,
}

function reset(): void {
  state.sessions.clear()
  state.initializes = 0
  state.executed = []
}

const TOOLS = [
  { name: 'echo', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } },
  { name: 'send_agent_message', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow', inputSchema: { type: 'object', properties: {} } },
]

async function handle(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('', { status: 405 })
  const msg = (await req.json()) as {
    id?: number
    method: string
    params?: { name?: string; arguments?: { msg?: string } }
  }

  if (msg.method === 'initialize') {
    state.initializes++
    const id = `s${state.nextSession++}`
    state.sessions.add(id)
    const result = {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-wald', version: '0' },
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), {
      headers: { ...JSON_HEADERS, 'mcp-session-id': id },
    })
  }

  const session = req.headers.get('mcp-session-id')
  if (!session || !state.sessions.has(session)) {
    const body = {
      jsonrpc: '2.0',
      id: 'server-error',
      error: { code: -32600, message: 'Session not found' },
    }
    return new Response(JSON.stringify(body), { status: 404, headers: JSON_HEADERS })
  }
  if (msg.id === undefined) return new Response('', { status: 202 })

  let result: unknown
  if (msg.method === 'tools/list') {
    result = { tools: TOOLS }
  } else if (msg.method === 'tools/call') {
    const name = msg.params?.name ?? ''
    state.executed.push(name)
    if (name === 'slow') await Bun.sleep(400)
    const text = name === 'echo' ? `echo:${msg.params?.arguments?.msg ?? ''}` : `${name}:ok`
    result = { content: [{ type: 'text', text }] }
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), {
    headers: JSON_HEADERS,
  })
}

let server = Bun.serve({ port: 0, fetch: handle })
const port = server.port

function down(): void {
  server.stop(true)
}

function up(): void {
  // A restarted server knows none of the sessions the old one issued.
  state.sessions.clear()
  server = Bun.serve({ port, fetch: handle })
}

const open: McpConnection[] = []
afterAll(async () => {
  await Promise.all(open.map((c) => c.close()))
  server.stop(true)
})

let infoSpy: ReturnType<typeof spyOn>
beforeEach(() => {
  reset()
  infoSpy = spyOn(log, 'info')
})
afterEach(() => {
  infoSpy.mockRestore()
})

async function connect() {
  const r = await connectMcpServers([
    { name: 'wald', url: `http://127.0.0.1:${port}/mcp`, timeoutMs: 150 },
  ])
  open.push(...r.connections)
  const tool = (name: string) => {
    const t = r.tools.find((x) => x.definition.name === `wald_${name}`)
    if (!t) throw new Error(`no tool ${name}`)
    return (params: Record<string, unknown> = {}) => t.execute(params, '/tmp')
  }
  return { ...r, tool }
}

function reconnectLogs(): string[] {
  return infoSpy.mock.calls
    .map((c: unknown[]) => String(c[1]))
    .filter((m: string) => m.startsWith('Reconnected'))
}

describe('mcp session recovery', () => {
  test('a forgotten session is re-established once and the call succeeds', async () => {
    const { tool } = await connect()
    expect(await tool('echo')({ msg: 'a' })).toMatchObject({ success: true, output: 'echo:a' })
    expect(state.initializes).toBe(1)

    state.sessions.clear()
    expect(await tool('echo')({ msg: 'b' })).toMatchObject({ success: true, output: 'echo:b' })
    expect(state.initializes).toBe(2)
    expect(reconnectLogs()).toEqual(["Reconnected to 'wald' (session expired)"])

    // The new session sticks: no further reconnects.
    expect(await tool('echo')({ msg: 'c' })).toMatchObject({ success: true })
    expect(state.initializes).toBe(2)
  })

  test('a non-idempotent call rejected for its session is sent again, and runs once', async () => {
    const { tool } = await connect()
    state.sessions.clear()
    const r = await tool('send_agent_message')()
    expect(r).toMatchObject({ success: true, output: 'send_agent_message:ok' })
    expect(state.executed).toEqual(['send_agent_message'])
  })

  test('a call that timed out is not re-sent and does not reconnect', async () => {
    const { tool } = await connect()
    const r = await tool('slow')()
    expect(r.success).toBe(false)
    expect(state.executed).toEqual(['slow'])
    expect(state.initializes).toBe(1)

    expect(await tool('echo')({ msg: 'after' })).toMatchObject({ success: true })
    expect(state.initializes).toBe(1)
  })

  test('a server that went down is reconnected on the next call after it is back', async () => {
    const { tool } = await connect()
    down()
    const failed = await tool('send_agent_message')()
    expect(failed.success).toBe(false)
    expect(state.executed).toEqual([])

    up()
    expect(await tool('echo')({ msg: 'back' })).toMatchObject({
      success: true,
      output: 'echo:back',
    })
    expect(state.initializes).toBe(2)
    expect(reconnectLogs()).toEqual(["Reconnected to 'wald' (connection lost)"])
  })

  test('a failed reconnect says so, and the call after it tries again', async () => {
    const { tool } = await connect()
    down()
    await tool('echo')({ msg: 'x' })

    const failed = await tool('echo')({ msg: 'y' })
    expect(failed.success).toBe(false)
    expect(failed.output).toContain("Reconnect to 'wald' failed")

    up()
    expect(await tool('echo')({ msg: 'z' })).toMatchObject({ success: true, output: 'echo:z' })
    expect(state.initializes).toBe(2)
  })

  test('concurrent calls on an expired session share one reconnect', async () => {
    const { tool } = await connect()
    state.sessions.clear()
    const results = await Promise.all([1, 2, 3].map((n) => tool('echo')({ msg: String(n) })))
    expect(results.every((r) => r.success)).toBe(true)
    expect(state.initializes).toBe(2)
  })
})
