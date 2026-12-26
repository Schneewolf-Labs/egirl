import { describe, expect, test } from 'bun:test'
import * as acp from '@agentclientprotocol/sdk'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionMutex } from '../../src/agent/session-mutex'
import { managerName } from '../../src/agent/status'
import {
  AntigravityOperator,
  isAntigravityImagePermission,
  saveAntigravityGeneratedImage,
} from '../../src/operator/antigravity'
import { startEgirlMcpHttpServer, WAIT_TOOL_NAME } from '../../src/operator/antigravity-mcp'
import { openSessionMap } from '../../src/operator/session-map'
import type { LLMProvider } from '../../src/providers/types'
import { execTool } from '../../src/tools/builtin/exec'
import { createToolExecutor } from '../../src/tools/executor'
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
      expect(tools.map((t) => t.name)).toEqual(['ping_tool', WAIT_TOOL_NAME])

      const called = await rpc('tools/call', { name: 'ping_tool', arguments: { msg: 'hi' } })
      expect(seen).toEqual([{ name: 'ping_tool', args: { msg: 'hi' } }])
      expect(called.result).toEqual({ content: [{ type: 'text', text: 'pong:hi' }] })
    } finally {
      await handle.close()
    }
  })

  test('slices long-running tool calls and returns the verbatim result via wait_tool_call', async () => {
    let resolveCall!: (value: {
      result: { success: boolean; output: string }
      note?: string
    }) => void
    const handle = startEgirlMcpHttpServer(
      [
        {
          name: 'code_agent',
          description: 'Slow tool',
          parameters: { type: 'object', properties: {} },
        },
      ],
      () =>
        new Promise((resolve) => {
          resolveCall = resolve
        }),
      { callSliceMs: 30 },
    )

    try {
      if (handle.server.type !== 'http') throw new Error('expected http mcp server')
      const { url, headers } = handle.server
      const auth = headers.find((h) => h.name === 'Authorization')?.value ?? ''
      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return (await res.json()) as {
          result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }
        }
      }

      // 1. Initial call exceeds slice → non-error handle with job_id
      const first = await rpc('tools/call', { name: 'code_agent', arguments: {} })
      expect(first.result?.isError).toBeUndefined()
      const firstText = first.result?.content?.[0]?.text ?? ''
      expect(firstText).toContain(WAIT_TOOL_NAME)
      const jobId = firstText.match(/job_id: "([^"]+)"/)?.[1]
      if (!jobId) throw new Error(`expected job_id in: ${firstText}`)

      // 2. Still running across a second slice → updated non-error handle
      const second = await rpc('tools/call', {
        name: WAIT_TOOL_NAME,
        arguments: { job_id: jobId },
      })
      expect(second.result?.isError).toBeUndefined()
      expect(second.result?.content?.[0]?.text).toContain(jobId)

      // 3. Unknown job_id while active → clear error naming active job
      const bogus = await rpc('tools/call', {
        name: WAIT_TOOL_NAME,
        arguments: { job_id: 'job_999' },
      })
      expect(bogus.result?.isError).toBe(true)
      expect(bogus.result?.content?.[0]?.text).toContain(jobId)

      // 4. Resolve mid-wait → exact original result + operator note returned verbatim
      setTimeout(() => {
        resolveCall({
          result: { success: true, output: 'PR ready + git evidence' },
          note: 'wrapup note',
        })
      }, 10)
      const final = await rpc('tools/call', {
        name: WAIT_TOOL_NAME,
        arguments: { job_id: jobId },
      })
      expect(final.result).toEqual({
        content: [
          { type: 'text', text: 'PR ready + git evidence' },
          { type: 'text', text: 'wrapup note' },
        ],
      })

      // 5. Re-waiting a completed job fails cleanly
      const again = await rpc('tools/call', {
        name: WAIT_TOOL_NAME,
        arguments: { job_id: jobId },
      })
      expect(again.result?.isError).toBe(true)
    } finally {
      await handle.close()
    }
  })

  test('returns cached result immediately when a parked job finishes before wait_tool_call', async () => {
    let resolveCall!: (value: { result: { success: boolean; output: string } }) => void
    const handle = startEgirlMcpHttpServer(
      [
        {
          name: 'slow_cmd',
          description: 'Slow cmd',
          parameters: { type: 'object', properties: {} },
        },
      ],
      () =>
        new Promise((resolve) => {
          resolveCall = resolve
        }),
      { callSliceMs: 25 },
    )

    try {
      if (handle.server.type !== 'http') throw new Error('expected http mcp server')
      const { url, headers } = handle.server
      const auth = headers.find((h) => h.name === 'Authorization')?.value ?? ''
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        })
        return (await res.json()) as {
          result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }
        }
      }

      const first = await rpc('slow_cmd', {})
      const jobId = first.result?.content?.[0]?.text?.match(/job_id: "([^"]+)"/)?.[1]
      if (!jobId) throw new Error('expected job_id')

      // Finish before wait_tool_call is called
      resolveCall({ result: { success: false, output: 'verify failed: 1 test' } })
      await new Promise((r) => setTimeout(r, 10))

      const done = await rpc(WAIT_TOOL_NAME, { job_id: jobId })
      expect(done.result).toEqual({
        content: [{ type: 'text', text: 'verify failed: 1 test' }],
        isError: true,
      })
    } finally {
      await handle.close()
    }
  })

  test('normalizes late rejections into isError results without unhandled rejections', async () => {
    let rejectCall!: (err: Error) => void
    const handle = startEgirlMcpHttpServer(
      [
        {
          name: 'boom',
          description: 'Rejects later',
          parameters: { type: 'object', properties: {} },
        },
      ],
      () =>
        new Promise((_, reject) => {
          rejectCall = reject
        }),
      { callSliceMs: 20 },
    )

    try {
      if (handle.server.type !== 'http') throw new Error('expected http mcp server')
      const { url, headers } = handle.server
      const auth = headers.find((h) => h.name === 'Authorization')?.value ?? ''
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        })
        return (await res.json()) as {
          result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }
        }
      }

      const first = await rpc('boom', {})
      const jobId = first.result?.content?.[0]?.text?.match(/job_id: "([^"]+)"/)?.[1]
      if (!jobId) throw new Error('expected job_id')

      rejectCall(new Error('subprocess crashed'))
      await new Promise((r) => setTimeout(r, 10))

      const res = await rpc(WAIT_TOOL_NAME, { job_id: jobId })
      expect(res.result).toEqual({
        content: [{ type: 'text', text: 'subprocess crashed' }],
        isError: true,
      })
    } finally {
      await handle.close()
    }
  })

  test('disables slicing when callSliceMs is 0', async () => {
    const handle = startEgirlMcpHttpServer(
      [{ name: 'slow_ok', description: 'Slow ok', parameters: { type: 'object', properties: {} } }],
      async () => {
        await new Promise((r) => setTimeout(r, 40))
        return { result: { success: true, output: 'done-directly' } }
      },
      { callSliceMs: 0 },
    )

    try {
      if (handle.server.type !== 'http') throw new Error('expected http mcp server')
      const { url, headers } = handle.server
      const auth = headers.find((h) => h.name === 'Authorization')?.value ?? ''
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'slow_ok', arguments: {} },
        }),
      })
      const data = (await res.json()) as { result?: unknown }
      expect(data.result).toEqual({ content: [{ type: 'text', text: 'done-directly' }] })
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
          decisions.waitBare = await ask('t1c', WAIT_TOOL_NAME)
          decisions.waitPrefixed = await ask('t1d', `egirl_${WAIT_TOOL_NAME}`)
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
        waitBare: 'once',
        waitPrefixed: 'once',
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

  test('continues a slow tool call across MCP slices via wait_tool_call', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    let mcpUrl = ''
    let mcpAuth = ''
    let resolveBuild!: (value: { success: boolean; output: string }) => void
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy-slow' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { mcpCapabilities: { http: true } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', ({ params }) => {
          const mcp = params.mcpServers[0]
          if (mcp?.type === 'http') {
            mcpUrl = mcp.url
            mcpAuth = mcp.headers.find((h) => h.name === 'Authorization')?.value ?? ''
          }
          return { sessionId: 's-slow' }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          const callMcp = async (name: string, args: Record<string, unknown>) => {
            const res = await fetch(mcpUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: mcpAuth },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            })
            const data = (await res.json()) as {
              result?: { content?: Array<{ text?: string }> }
            }
            return data.result?.content?.[0]?.text ?? ''
          }

          const first = await callMcp('slow_build', { target: 'all' })
          const jobId = first.match(/job_id: "([^"]+)"/)?.[1]
          if (!jobId) throw new Error(`expected job_id in: ${first}`)
          setTimeout(() => resolveBuild({ success: true, output: 'built:all' }), 5)
          const finalText = await callMcp(WAIT_TOOL_NAME, { job_id: jobId })

          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Finished: ${finalText}` },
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
        sessionId: 'sess-slow',
        sessions,
        connect: fake.connect,
        mcpCallSliceMs: 25,
      })

      const extraTools = new Map([
        [
          'slow_build',
          {
            definition: {
              name: 'slow_build',
              description: 'Slow build tool',
              parameters: { type: 'object', properties: { target: { type: 'string' } } },
            },
            execute() {
              return new Promise<{ success: boolean; output: string }>((resolve) => {
                resolveBuild = resolve
              })
            },
          },
        ],
      ])

      const res = await op.run('build it', { extraTools })
      expect(res.content).toBe('Finished: built:all')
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

  test('isAntigravityImagePermission matches built-in generate_image titles only', () => {
    const req = (title: string): acp.RequestPermissionRequest => ({
      sessionId: 's',
      toolCall: { toolCallId: 'tc-1', title },
      options: PERM_OPTIONS,
    })
    expect(isAntigravityImagePermission(req('Run generate_image?'))).toBe(true)
    expect(isAntigravityImagePermission(req('Running generate_image'))).toBe(true)
    expect(isAntigravityImagePermission(req('generate_image'))).toBe(true)
    expect(isAntigravityImagePermission(req('egirl_generate_image'))).toBe(false)
    expect(isAntigravityImagePermission(req('Run command?'))).toBe(false)
  })

  test('saveAntigravityGeneratedImage writes inline base64 and falls back to copying imagePath', () => {
    const ws = makeWorkspace()
    const extDir = mkdtempSync(join(tmpdir(), 'egirl-agy-imgsrc-'))
    try {
      // Inline base64 with mimeType
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
      const inlinePath = saveAntigravityGeneratedImage(
        {
          toolCallId: 'tc-inline',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'image',
                data: jpegBytes.toString('base64'),
                mimeType: 'image/jpeg',
              },
            },
          ],
          rawOutput: { imageName: 'orb_sketch' },
        },
        ws,
      )
      expect(inlinePath).toBe(join(ws, 'images', 'orb_sketch.jpg'))
      expect(inlinePath && readFileSync(inlinePath)).toEqual(jpegBytes)

      // File copy fallback when inline data is absent
      const srcFile = join(extDir, 'cat_12345.png')
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      writeFileSync(srcFile, pngBytes)
      const copiedPath = saveAntigravityGeneratedImage(
        {
          toolCallId: 'tc-copy',
          status: 'completed',
          rawOutput: { imageName: 'cat', imagePath: srcFile },
        },
        ws,
      )
      expect(copiedPath).toBe(join(ws, 'images', 'cat_12345.png'))
      expect(copiedPath && readFileSync(copiedPath)).toEqual(pngBytes)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(extDir, { recursive: true, force: true })
    }
  })

  test('rejects built-in generate_image when operator.imageGeneration is off', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    let chosenOption: string | undefined
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy-noimg' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { mcpCapabilities: { http: true } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', () => ({ sessionId: 's-noimg' }))
        .onRequest('session/prompt', async ({ params, client }) => {
          const perm = await client.request('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'img-1', title: 'Run generate_image?', kind: 'other' },
            options: PERM_OPTIONS,
          })
          if (perm.outcome.outcome === 'selected') chosenOption = perm.outcome.optionId
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'image tool denied' },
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
        sessionId: 'sess-noimg',
        sessions,
        connect: fake.connect,
      })
      const res = await op.run('draw a star')
      expect(chosenOption).toBe('no')
      expect(res.content).toBe('image tool denied')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('allows built-in generate_image when enabled, saves the image, attaches it, and carries the path into the next turn', async () => {
    const ws = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
    const config = makeConfig(ws)
    config.operator = {
      provider: 'antigravity',
      imageGeneration: true,
      antigravityPath: '/fake/agy_acp_server.par',
      antigravityHome: home,
    }

    const prompts: string[] = []
    let chosenOption: string | undefined
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
    let turnCount = 0

    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-agy-img' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', () => ({ sessionId: 's-img' }))
        .onRequest('session/load', () => ({}))
        .onRequest('session/prompt', async ({ params, client }) => {
          turnCount++
          const text = params.prompt
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('')
          prompts.push(text)

          if (turnCount === 1) {
            await client.notify('session/update', {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'img-1',
                title: 'Run generate_image?',
                kind: 'other',
                status: 'pending',
              },
            })
            const perm = await client.request('session/request_permission', {
              sessionId: params.sessionId,
              toolCall: { toolCallId: 'img-1', title: 'Run generate_image?', kind: 'other' },
              options: PERM_OPTIONS,
            })
            if (perm.outcome.outcome === 'selected') chosenOption = perm.outcome.optionId

            await client.notify('session/update', {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'img-1',
                title: 'Running generate_image',
                status: 'completed',
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'image',
                      data: jpegBytes.toString('base64'),
                      mimeType: 'image/jpeg',
                      uri: 'file:///tmp/brain/orbit_pin_999.jpg',
                    },
                  },
                ],
                rawOutput: {
                  imageName: 'orbit_pin',
                  imagePath: '/tmp/brain/orbit_pin_999.jpg',
                },
              },
            })
            await client.notify('session/update', {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Here is the pin.' },
              },
            })
          } else {
            await client.notify('session/update', {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Got it.' },
              },
            })
          }
          return { stopReason: 'end_turn' }
        }),
    )

    try {
      const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
      const op = new AntigravityOperator({
        config,
        toolExecutor: makeExecutorWithNoop(),
        localProvider: DUMMY_PROVIDER,
        sessionId: 'sess-img',
        sessions,
        connect: fake.connect,
      })

      const savedDest = join(ws, 'images', 'orbit_pin_999.jpg')
      const res1 = await op.run('draw an orbital pin')
      expect(chosenOption).toBe('once')
      expect(prompts[0]).toContain('## Generated images')
      expect(existsSync(savedDest)).toBe(true)
      expect(readFileSync(savedDest)).toEqual(jpegBytes)
      expect(res1.content).toBe(`Here is the pin.\n\n![generated image](${savedDest})`)

      // Next turn receives the saved path note so follow-up edits know where the file landed.
      await op.run('now make it cobalt')
      expect(prompts[1]).toContain(savedDest)
      expect(prompts[1]).toContain('now make it cobalt')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === 'win32')(
    'aborts and kills an orphaned execute_command and frees the mutex when the ACP harness crashes mid-call',
    async () => {
      const ws = makeWorkspace()
      const home = mkdtempSync(join(tmpdir(), 'egirl-agy-home-'))
      const pidFile = join(ws, 'child.pid')
      const config = makeConfig(ws)
      config.operator = {
        provider: 'antigravity',
        antigravityPath: '/fake/agy_acp_server.par',
        antigravityHome: home,
      }

      const executor = createToolExecutor()
      executor.register(execTool)
      const mutex = new SessionMutex()

      let mcpUrl = ''
      let mcpAuth = ''
      const fake = inProcess(() =>
        acp
          .agent({ name: 'fake-agy-crash' })
          .onRequest('initialize', () => ({
            protocolVersion: acp.PROTOCOL_VERSION,
            agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          }))
          .onRequest('authenticate', () => ({}))
          .onRequest('session/new', ({ params }) => {
            const srv = params.mcpServers[0]
            if (srv?.type === 'http') {
              mcpUrl = srv.url
              mcpAuth = srv.headers.find((h) => h.name === 'Authorization')?.value ?? ''
            }
            return { sessionId: 's-crash' }
          })
          .onRequest('session/prompt', async () => {
            // Start a long-running command that slices into a background MCP job, then crash.
            const res = await fetch(mcpUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: mcpAuth },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'execute_command',
                  arguments: {
                    command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
                    timeout: 30_000,
                  },
                },
              }),
            })
            const body = (await res.json()) as {
              result?: { content?: Array<{ text?: string }> }
            }
            expect(body.result?.content?.[0]?.text).toContain(WAIT_TOOL_NAME)
            throw new Error('Harness process exited unexpectedly (WS close code 1011).')
          }),
      )

      try {
        const sessions = openSessionMap(join(ws, 'antigravity-sessions.json'))
        const op = new AntigravityOperator({
          config,
          toolExecutor: executor,
          localProvider: DUMMY_PROVIDER,
          sessionId: 'sess-crash',
          sessionMutex: mutex,
          sessions,
          connect: fake.connect,
          mcpCallSliceMs: 150,
        })

        const t0 = Date.now()
        await expect(op.run('run heavy repro')).rejects.toThrow('Internal error')
        const elapsed = Date.now() - t0

        expect(elapsed).toBeLessThan(10_000)
        expect(mutex.isLocked()).toBe(false)
        expect(existsSync(pidFile)).toBe(true)
        const pid = Number(readFileSync(pidFile, 'utf-8').trim())
        expect(Number.isInteger(pid) && pid > 0).toBe(true)
        // The child process group must already be dead, not left running until its 30s timeout.
        expect(() => process.kill(pid, 0)).toThrow()
      } finally {
        rmSync(ws, { recursive: true, force: true })
        rmSync(home, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
