import { describe, expect, test } from 'bun:test'
import * as acp from '@agentclientprotocol/sdk'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { managerName } from '../../src/agent/status'
import { AntigravityOperator } from '../../src/operator/antigravity'
import { startEgirlMcpHttpServer } from '../../src/operator/antigravity-mcp'
import { openSessionMap } from '../../src/operator/session-map'
import type { LLMProvider } from '../../src/providers/types'
import { inProcess } from '../acp/helpers'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

const DUMMY_PROVIDER: LLMProvider = {
  name: 'dummy',
  async chat() {
    return { content: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }
  },
}

const PERM_OPTIONS: acp.PermissionOption[] = [
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
]

describe('startEgirlMcpHttpServer', () => {
  test('requires bearer token and serves initialize, tools/list, and tools/call', async () => {
    const seen: Array<{ name: string; args: Record<string, unknown> }> = []
    const handle = startEgirlMcpHttpServer(
      [
        {
          name: 'ping_tool',
          description: 'Echoes a value',
          parameters: { type: 'object', properties: { msg: { type: 'string' } } },
        },
      ],
      async (name, args) => {
        seen.push({ name, args })
        return { result: { success: true, output: `pong:${String(args.msg)}` } }
      },
    )

    try {
      expect(handle.server.type).toBe('http')
      if (handle.server.type !== 'http') throw new Error('expected http mcp server')
      const { url, headers } = handle.server
      const auth = headers.find((h) => h.name === 'Authorization')?.value ?? ''

      // Missing auth → 401
      const unauth = await fetch(url, { method: 'POST', body: '{}' })
      expect(unauth.status).toBe(401)

      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return (await res.json()) as { result?: Record<string, unknown>; error?: unknown }
      }

      const init = await rpc('initialize', {})
      expect(init.result?.serverInfo).toEqual({ name: 'egirl', version: '1' })

      const listed = await rpc('tools/list')
      const tools = listed.result?.tools as Array<{ name: string }>
      expect(tools.map((t) => t.name)).toEqual(['ping_tool'])

      const called = await rpc('tools/call', { name: 'ping_tool', arguments: { msg: 'hi' } })
      expect(seen).toEqual([{ name: 'ping_tool', args: { msg: 'hi' } }])
      expect(called.result).toEqual({ content: [{ type: 'text', text: 'pong:hi' }] })
    } finally {
      await handle.close()
    }
  })
})

describe('AntigravityOperator', () => {
  test('authenticates, selects model, serves egirl tools via MCP, and streams reply', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      model: 'gemini-3-pro',
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    const observed = {
      authMethod: '' as string,
      selectedModel: '' as string,
      promptText: '' as string,
      mcpToolResult: '' as string,
    }

    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        }))
        .onRequest('authenticate', ({ params }) => {
          observed.authMethod = params.methodId
          return {}
        })
        .onRequest('session/new', async ({ params }) => {
          const mcp = params.mcpServers[0]
          if (mcp?.type === 'http') {
            const auth = mcp.headers.find((h) => h.name === 'Authorization')?.value ?? ''
            const res = await fetch(mcp.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: auth },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 7,
                method: 'tools/call',
                params: { name: 'noop', arguments: { value: 'from-acp' } },
              }),
            })
            const data = (await res.json()) as {
              result?: { content?: Array<{ text?: string }> }
            }
            observed.mcpToolResult = data.result?.content?.[0]?.text ?? ''
          }
          return {
            sessionId: 'agy-s1',
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'gemini-3-flash',
                options: [
                  { value: 'gemini-3-flash', name: 'Flash' },
                  { value: 'gemini-3-pro', name: 'Pro' },
                ],
              },
            ],
          }
        })
        .onRequest('session/set_config_option', ({ params }) => {
          if (params.configId === 'model') observed.selectedModel = params.value
          return { configOptions: [] }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          const first = params.prompt[0]
          observed.promptText = first?.type === 'text' ? first.text : ''
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'checking tool result' },
            },
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Reply: ${observed.mcpToolResult}` },
            },
          })
          return { stopReason: 'end_turn' }
        }),
    )

    try {
      const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
      const op = new AntigravityOperator({
        config,
        toolExecutor: makeExecutorWithNoop(),
        localProvider: DUMMY_PROVIDER,
        sessionId: 'sess-1',
        sessions,
        connect: fake.connect,
      })

      const tokens: string[] = []
      const thoughts: string[] = []
      const res = await op.run('Hello Vera', {
        events: {
          onToken: (t) => tokens.push(t),
          onThinkingToken: (t) => thoughts.push(t),
        },
      })

      expect(res.content).toContain('Reply:')
      expect(tokens.join('')).toBe(res.content)
      expect(thoughts.join('')).toBe('checking tool result')
      expect(observed.authMethod).toBe('oauth-personal')
      expect(observed.selectedModel).toBe('gemini-3-pro')
      expect(observed.promptText).toContain('Hello Vera')
      expect(sessions.get('sess-1')).toBe('agy-s1')
      expect((await op.contextStatus()).managedBy).toBe('antigravity')
      expect(managerName('antigravity')).toBe('Antigravity')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('gates permissions: allows egirl MCP tools, rejects built-ins and interaction questions', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    const decisions: Record<string, string> = {}
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy-perm' })
        .onRequest('initialize', () => ({ protocolVersion: acp.PROTOCOL_VERSION }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', () => ({ sessionId: 's-perm' }))
        .onRequest('session/prompt', async ({ params, client }) => {
          const ask = async (toolCallId: string, title: string) => {
            const r = await client.request('session/request_permission', {
              sessionId: params.sessionId,
              toolCall: { toolCallId, title, kind: 'execute' },
              options: PERM_OPTIONS,
            })
            return r.outcome.outcome === 'selected' ? r.outcome.optionId : 'cancelled'
          }
          decisions.mcp = await ask('t1', 'mcp__egirl__read_file')
          decisions.mcpUnderscore = await ask('t1b', 'egirl_read_file')
          decisions.builtin = await ask('t2', 'run_shell_command')
          decisions.question = await ask('interaction_1', 'Which branch?')
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          })
          return { stopReason: 'end_turn' }
        }),
    )

    try {
      const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
      const op = new AntigravityOperator({
        config,
        toolExecutor: makeExecutorWithNoop(),
        localProvider: DUMMY_PROVIDER,
        sessionId: 'sess-perm',
        sessions,
        connect: fake.connect,
      })
      const res = await op.run('test permissions')
      expect(res.content).toBe('ok')
      expect(decisions).toEqual({
        mcp: 'once',
        mcpUnderscore: 'once',
        builtin: 'no',
        question: 'no',
      })
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('resumes via session/load and falls back to session/new when stored session is stale', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    let loadAttempts = 0
    let newSessions = 0
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy-resume' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/load', () => {
          loadAttempts++
          throw new Error('session not found')
        })
        .onRequest('session/new', () => {
          newSessions++
          return { sessionId: `fresh-${newSessions}` }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'recovered' },
            },
          })
          return { stopReason: 'end_turn' }
        }),
    )

    try {
      const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
      sessions.set('sess-stale', 'old-gone-id')
      const op = new AntigravityOperator({
        config,
        toolExecutor: makeExecutorWithNoop(),
        localProvider: DUMMY_PROVIDER,
        sessionId: 'sess-stale',
        sessions,
        connect: fake.connect,
      })
      const res = await op.run('hello again')
      expect(res.content).toBe('recovered')
      expect(loadAttempts).toBe(1)
      expect(newSessions).toBe(1)
      expect(sessions.get('sess-stale')).toBe('fresh-1')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('returns clear error when antigravity_path is missing', async () => {
    const ws = makeWorkspace()
    const config = makeConfig(ws)
    config.operator = { provider: 'antigravity' }

    try {
      const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
      const op = new AntigravityOperator({
        config,
        toolExecutor: makeExecutorWithNoop(),
        localProvider: DUMMY_PROVIDER,
        sessionId: 'sess-missing',
        sessions,
      })
      await expect(op.run('hi')).rejects.toThrow('antigravity_path')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
