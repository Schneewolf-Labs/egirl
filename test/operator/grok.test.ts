import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import { SessionMutex } from '../../src/agent/session-mutex'
import { managerName } from '../../src/agent/status'
import { startReplyStream } from '../../src/channels/reply-stream'
import { WAIT_TOOL_NAME } from '../../src/operator/antigravity-mcp'
import {
  ensureGrokProfile,
  GROK_SANDBOX,
  GrokOperator,
  grokCommand,
  grokEnv,
} from '../../src/operator/grok'
import { DEFAULT_GROK_MODEL, GrokPermissions } from '../../src/operator/grok-protocol'
import { createOperatorBuilder } from '../../src/operator/index'
import { openSessionMap } from '../../src/operator/session-map'
import type { LLMProvider } from '../../src/providers/types'
import { createToolExecutor } from '../../src/tools/executor'
import { inProcess } from '../acp/helpers'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

const DUMMY_PROVIDER: LLMProvider = {
  name: 'dummy',
  async chat() {
    return { content: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }
  },
}

const GROK_PERM_OPTIONS: acp.PermissionOption[] = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'deny', name: 'Reject once', kind: 'reject_once' },
]

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeGrokConfig(
  workspaceDir: string,
  overrides: Partial<{ model: string; grokPath: string; grokHome: string }> = {},
) {
  const base = makeConfig(workspaceDir)
  return {
    ...base,
    local: { ...base.local, isNone: true },
    operator: {
      provider: 'grok' as const,
      ...(overrides.model && { model: overrides.model }),
      ...(overrides.grokPath && { grokPath: overrides.grokPath }),
      ...(overrides.grokHome && { grokHome: overrides.grokHome }),
    },
  }
}

async function callMcpJsonRpc(
  server: acp.McpServer,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  if (server.type !== 'http') throw new Error('expected http MCP server')
  const auth = server.headers.find((h) => h.name === 'Authorization')?.value ?? ''
  const res = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await res.json()) as {
    result?: Record<string, unknown>
    error?: { code: number; message: string }
  }
}

describe('Grok profile & protocol helpers', () => {
  test('managerName prints Grok Build', () => {
    expect(managerName('grok')).toBe('Grok Build')
  })

  test('ensureGrokProfile creates isolated config & sandbox without staging caps and updates on model change', () => {
    const root = makeTempDir('egirl-grok-home-')
    const loginDir = '/fake/home/.grok'

    const first = ensureGrokProfile(root, loginDir, 'grok-4.7')
    expect(first.cwd).toBe(join(root, 'work'))
    const cfg1 = readFileSync(first.configPath, 'utf8')
    expect(cfg1).toContain('disable_api_key_auth = true')
    expect(cfg1).toContain('default = "grok-4.7"')
    expect(cfg1).toContain('allowed_models = ["grok-4.7"]')
    expect(cfg1).toContain('"Bash"')
    expect(cfg1).not.toContain('max_completion_tokens')
    if (process.platform !== 'win32') {
      expect(statSync(first.configPath).mode & 0o777).toBe(0o600)
    }

    const sb = readFileSync(first.sandboxPath, 'utf8')
    expect(sb).toContain(`[profiles.${GROK_SANDBOX}]`)
    expect(sb).toContain('extends = "strict"')
    expect(sb).toContain(JSON.stringify([loginDir]))
    if (process.platform !== 'win32') {
      expect(statSync(first.sandboxPath).mode & 0o777).toBe(0o600)
    }

    const second = ensureGrokProfile(root, loginDir, 'grok-4.6')
    expect(readFileSync(second.configPath, 'utf8')).toContain('default = "grok-4.6"')
  })

  test('grokCommand and grokEnv pin isolated stdio mode and disable API key auth', () => {
    const cmd = grokCommand('/usr/local/bin/grok', 'grok-4.6')
    expect(cmd).toEqual([
      '/usr/local/bin/grok',
      '--no-auto-update',
      '--sandbox',
      GROK_SANDBOX,
      '--tools',
      'CallMcpTool,GetMcpTools',
      '--no-memory',
      '--no-subagents',
      '--disable-web-search',
      '--permission-mode',
      'default',
      'agent',
      '--no-leader',
      '--model',
      'grok-4.6',
      'stdio',
    ])

    const env = grokEnv('/tmp/grok-root', '/home/user/.grok')
    expect(env.HOME).toBe('/tmp/grok-root')
    expect(env.GROK_HOME).toBe(join('/tmp/grok-root', '.grok'))
    expect(env.GROK_AUTH_PATH).toBe(join('/home/user/.grok', 'auth.json'))
    expect(env.GROK_DISABLE_API_KEY_AUTH).toBe('1')
    expect(env.GROK_SANDBOX).toBe(GROK_SANDBOX)
    expect(env.XAI_API_KEY).toBeUndefined()
  })

  test('GrokPermissions grants one-time MCPTool requests and rejects native or spoofed calls', () => {
    const perms = new GrokPermissions('sess-1', ['read_file'])

    const ok = perms.request({
      sessionId: 'sess-1',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-1',
        kind: 'other',
        rawInput: {
          variant: 'MCPTool',
          tool_name: 'egirl__read_file',
          tool_input: { path: 'a.txt' },
        },
      },
    })
    expect(ok).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })

    // Wrong args cannot consume the grant; exact args consume it once and only once.
    expect(perms.consume('read_file', { path: 'b.txt' })).toBe(false)
    expect(perms.consume('read_file', { path: 'a.txt' })).toBe(true)
    expect(perms.consume('read_file', { path: 'a.txt' })).toBe(false)

    // Duplicate toolCallId is rejected.
    const dup = perms.request({
      sessionId: 'sess-1',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-1',
        kind: 'other',
        rawInput: {
          variant: 'MCPTool',
          tool_name: 'egirl__read_file',
          tool_input: { path: 'a.txt' },
        },
      },
    })
    expect(dup).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })

    // Built-in wait_tool_call is allowed through the same strict envelope.
    const waitOk = perms.request({
      sessionId: 'sess-1',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-wait',
        kind: 'other',
        rawInput: {
          variant: 'MCPTool',
          tool_name: `egirl__${WAIT_TOOL_NAME}`,
          tool_input: { job_id: 'job_1' },
        },
      },
    })
    expect(waitOk).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(perms.consume(WAIT_TOOL_NAME, { job_id: 'job_1' })).toBe(true)

    // Native Bash / spoofed title / extra rawInput keys / wrong sessionId are denied.
    const nativeDeny = perms.request({
      sessionId: 'sess-1',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-bash',
        kind: 'execute',
        title: 'egirl__read_file',
        rawInput: { command: 'rm -rf /' },
      },
    })
    expect(nativeDeny).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })

    const extraKeyDeny = perms.request({
      sessionId: 'sess-1',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-extra',
        kind: 'other',
        rawInput: {
          variant: 'MCPTool',
          tool_name: 'egirl__read_file',
          tool_input: { path: 'a.txt' },
          extra: true,
        },
      },
    })
    expect(extraKeyDeny).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })

    const wrongSession = perms.request({
      sessionId: 'sess-other',
      options: GROK_PERM_OPTIONS,
      toolCall: {
        toolCallId: 'tc-wrong-sess',
        kind: 'other',
        rawInput: {
          variant: 'MCPTool',
          tool_name: 'egirl__read_file',
          tool_input: { path: 'a.txt' },
        },
      },
    })
    expect(wrongSession).toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('GrokOperator', () => {
  test('runs handshake, streams reply, enforces MCP permission binding, and resumes via session/load', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-op-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    const executor = createToolExecutor()
    executor.register({
      definition: {
        name: 'echo_tool',
        description: 'Echoes text',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
      },
      async execute(args) {
        toolCalls.push({ name: 'echo_tool', args })
        return { success: true, output: `echo:${String(args.text)}` }
      },
    })

    const seenPrompts: string[] = []
    const seenMethods: string[] = []
    let unauthorizedError: string | undefined
    let mcpServer: acp.McpServer | undefined

    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-grok' })
        .onRequest('initialize', () => {
          seenMethods.push('initialize')
          return {
            protocolVersion: acp.PROTOCOL_VERSION,
            authMethods: [{ id: 'cached_token', name: 'Cached token' }],
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true },
            },
            _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
          }
        })
        .onRequest('authenticate', ({ params }) => {
          seenMethods.push(`authenticate:${params.methodId}`)
          expect(params._meta).toEqual({ headless: true })
          return {}
        })
        .onRequest('session/new', ({ params }) => {
          seenMethods.push('session/new')
          expect(params._meta).toEqual({ autoMode: false, yoloMode: false })
          mcpServer = params.mcpServers[0]
          return {
            sessionId: 'grok-sess-1',
            _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
          }
        })
        .onRequest('session/load', async ({ params, client }) => {
          seenMethods.push(`session/load:${params.sessionId}`)
          mcpServer = params.mcpServers[0]
          // Replay chunks during session/load must be ignored.
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'REPLAYED OLD TEXT ' },
            },
          })
          return {
            _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
          }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          seenMethods.push('session/prompt')
          const text = params.prompt.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
          seenPrompts.push(text)

          if (seenPrompts.length === 1 && mcpServer) {
            // Unapproved MCP call must be rejected before executing the tool.
            const unauth = await callMcpJsonRpc(mcpServer, 'tools/call', {
              name: 'echo_tool',
              arguments: { text: 'sneaky' },
            })
            unauthorizedError = unauth.error?.message

            // Request permission with Grok's exact MCPTool envelope, then call MCP.
            const perm = await client.request('session/request_permission', {
              sessionId: params.sessionId,
              options: GROK_PERM_OPTIONS,
              toolCall: {
                toolCallId: 'call-1',
                kind: 'other',
                rawInput: {
                  variant: 'MCPTool',
                  tool_name: 'egirl__echo_tool',
                  tool_input: { text: 'hello' },
                },
              },
            })
            expect(perm).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })

            const res = await callMcpJsonRpc(mcpServer, 'tools/call', {
              name: 'echo_tool',
              arguments: { text: 'hello' },
            })
            expect(res.result).toEqual({ content: [{ type: 'text', text: 'echo:hello' }] })
          }

          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: seenPrompts.length === 1 ? 'First reply' : 'Second reply',
              },
            },
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 1200,
              size: 256000,
            },
          })
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          }
        }),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: executor,
      localProvider: DUMMY_PROVIDER,
      sessionId: 'discord:123',
      sessionMutex: new SessionMutex(),
      sessions,
      connect: fake.connect,
    })

    expect(operator.describeModel()).toEqual({ operator: 'Grok Build', model: DEFAULT_GROK_MODEL })

    const streamed: string[] = []
    const r1 = await operator.run('say hi', {
      events: { onToken: (t) => streamed.push(t) },
    })
    expect(r1.content).toBe('First reply')
    expect(streamed.join('')).toBe('First reply')
    expect(unauthorizedError).toContain('permission')
    expect(toolCalls).toEqual([{ name: 'echo_tool', args: { text: 'hello' } }])
    expect(r1.usage).toEqual({ input_tokens: 100, output_tokens: 25 })
    expect(sessions.get('discord:123')).toBe('grok-sess-1')
    // First turn includes system prompt before the user message.
    expect(seenPrompts[0]).toContain('\n\n---\n\n')
    expect(seenPrompts[0]).toContain('say hi')

    const status = await operator.contextStatus()
    expect(status.managedBy).toBe('grok')
    expect(status.lastPromptTokens).toBe(1200)
    expect(status.contextLength).toBe(256000)

    // Second turn resumes via session/load and sends only the new user body.
    const r2 = await operator.run('follow up')
    expect(r2.content).toBe('Second reply')
    expect(seenMethods).toContain('session/load:grok-sess-1')
    expect(seenPrompts[1]).toContain('follow up')
    expect(seenPrompts[1]).not.toContain('\n\n---\n\n')

    operator.clearContext()
    expect(sessions.get('discord:123')).toBeUndefined()
  })

  test('falls back to session/new when session/load fails or has a stale model', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-fallback-')
    const config = makeGrokConfig(ws, { model: 'grok-4.6', grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))
    sessions.set('s1', 'stale-session')

    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-grok' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          authMethods: [{ id: 'cached_token', name: 'Cached token' }],
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          _meta: { modelState: { currentModelId: 'grok-4.6' } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/load', () => ({
          // Stale session was created on grok-4.7; checkGrokModel must reject and fall back.
          _meta: { modelState: { currentModelId: 'grok-4.7' } },
        }))
        .onRequest('session/new', () => ({
          sessionId: 'fresh-sess',
          _meta: { modelState: { currentModelId: 'grok-4.6' } },
        }))
        .onRequest('session/prompt', async ({ params, client }) => {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Fresh!' },
            },
          })
          return { stopReason: 'end_turn' }
        }),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: makeExecutorWithNoop(ws),
      localProvider: DUMMY_PROVIDER,
      sessionId: 's1',
      sessions,
      connect: fake.connect,
    })

    const res = await operator.run('hello')
    expect(res.content).toBe('Fresh!')
    expect(sessions.get('s1')).toBe('fresh-sess')
  })

  test('fails with actionable login error when cached_token is unavailable', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-noauth-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    const fake = inProcess(() =>
      acp.agent({ name: 'fake-grok' }).onRequest('initialize', () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        authMethods: [],
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
      })),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: makeExecutorWithNoop(ws),
      localProvider: DUMMY_PROVIDER,
      sessionId: 's1',
      sessions,
      connect: fake.connect,
    })

    await expect(operator.run('hello')).rejects.toThrow('grok login')
  })

  test('rejects handshake when xai.api_key auth is advertised', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-apikey-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    const fake = inProcess(() =>
      acp.agent({ name: 'fake-grok' }).onRequest('initialize', () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        authMethods: [
          { id: 'cached_token', name: 'Cached token' },
          { id: 'xai.api_key', name: 'API key' },
        ],
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
      })),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: makeExecutorWithNoop(ws),
      localProvider: DUMMY_PROVIDER,
      sessionId: 's1',
      sessions,
      connect: fake.connect,
    })

    await expect(operator.run('hello')).rejects.toThrow('disable_api_key_auth')
  })

  test('interrupt() sends session/cancel and ends the turn cleanly', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-cancel-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    let cancelled = false
    let resolvePrompt!: (r: acp.PromptResponse) => void
    let promptStarted!: () => void
    const started = new Promise<void>((r) => {
      promptStarted = r
    })

    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-grok' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          authMethods: [{ id: 'cached_token', name: 'Cached token' }],
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', () => ({
          sessionId: 'cancel-sess',
          _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
        }))
        .onNotification('session/cancel', () => {
          cancelled = true
          resolvePrompt({ stopReason: 'cancelled' })
        })
        .onRequest('session/prompt', () => {
          promptStarted()
          return new Promise<acp.PromptResponse>((resolve) => {
            resolvePrompt = resolve
          })
        }),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: makeExecutorWithNoop(ws),
      localProvider: DUMMY_PROVIDER,
      sessionId: 's-cancel',
      sessions,
      connect: fake.connect,
    })

    const pending = operator.run('take a while')
    await started
    expect(operator.interrupt()).toBe(true)
    const res = await pending
    expect(cancelled).toBe(true)
    expect(res.aborted).toBe(true)
  })

  test('splits pre-tool preamble from final step so streamed replies never glue or repeat', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-stream-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    const executor = createToolExecutor()
    executor.register({
      definition: {
        name: 'check_desk',
        description: 'Checks the desk',
        parameters: { type: 'object', properties: {} },
      },
      async execute() {
        return { success: true, output: 'drafts pending' }
      },
    })

    let mcpServer: acp.McpServer | undefined
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-grok' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          authMethods: [{ id: 'cached_token', name: 'Cached token' }],
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', ({ params }) => {
          mcpServer = params.mcpServers[0]
          return {
            sessionId: 'stream-sess',
            _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
          }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          // Step 0: preamble without trailing newline before calling a tool.
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: "Hey. Checking what's on the desk before I answer.",
              },
            },
          })

          if (mcpServer) {
            await client.request('session/request_permission', {
              sessionId: params.sessionId,
              options: GROK_PERM_OPTIONS,
              toolCall: {
                toolCallId: 'call-desk',
                kind: 'other',
                rawInput: {
                  variant: 'MCPTool',
                  tool_name: 'egirl__check_desk',
                  tool_input: {},
                },
              },
            })
            await callMcpJsonRpc(mcpServer, 'tools/call', { name: 'check_desk', arguments: {} })
          }

          // Step 1: multi-paragraph answer after the tool call.
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text:
                  'not much. still sitting on drafts.\n\n' +
                  'second paragraph with details.\n\n' +
                  'want a jan 4 batch?',
              },
            },
          })
          return { stopReason: 'end_turn' }
        }),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: executor,
      localProvider: DUMMY_PROVIDER,
      sessionId: 'discord:stream',
      sessions,
      connect: fake.connect,
    })

    const sent: string[] = []
    const stream = startReplyStream({
      minChars: 1,
      async send(text) {
        sent.push(text)
      },
    })

    const res = await operator.run('wassup?', { events: stream.events })
    const tail = await stream.finish(res.content)
    const delivered = tail ? [...sent, tail] : sent

    expect(res.content).toBe(
      'not much. still sitting on drafts.\n\nsecond paragraph with details.\n\nwant a jan 4 batch?',
    )
    expect(delivered).toEqual([
      "Hey. Checking what's on the desk before I answer.",
      'not much. still sitting on drafts.',
      'second paragraph with details.',
      'want a jan 4 batch?',
    ])
  })

  test('keeps pre-tool text when a turn ends after tools without further assistant text', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const home = makeTempDir('egirl-grok-posttool-empty-')
    const config = makeGrokConfig(ws, { grokHome: home })
    const sessions = openSessionMap(join(ws, 'grok-sessions.json'))

    const executor = createToolExecutor()
    executor.register({
      definition: {
        name: 'save_note',
        description: 'Saves a note',
        parameters: { type: 'object', properties: {} },
      },
      async execute() {
        return { success: true, output: 'ok' }
      },
    })

    let mcpServer: acp.McpServer | undefined
    const fake = inProcess(() =>
      acp
        .agent({ name: 'fake-grok' })
        .onRequest('initialize', () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          authMethods: [{ id: 'cached_token', name: 'Cached token' }],
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
        }))
        .onRequest('authenticate', () => ({}))
        .onRequest('session/new', ({ params }) => {
          mcpServer = params.mcpServers[0]
          return {
            sessionId: 'post-empty-sess',
            _meta: { modelState: { currentModelId: DEFAULT_GROK_MODEL } },
          }
        })
        .onRequest('session/prompt', async ({ params, client }) => {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Saving that note now.' },
            },
          })
          if (mcpServer) {
            await client.request('session/request_permission', {
              sessionId: params.sessionId,
              options: GROK_PERM_OPTIONS,
              toolCall: {
                toolCallId: 'call-save',
                kind: 'other',
                rawInput: {
                  variant: 'MCPTool',
                  tool_name: 'egirl__save_note',
                  tool_input: {},
                },
              },
            })
            await callMcpJsonRpc(mcpServer, 'tools/call', { name: 'save_note', arguments: {} })
          }
          return { stopReason: 'end_turn' }
        }),
    )

    const operator = new GrokOperator({
      config,
      toolExecutor: executor,
      localProvider: DUMMY_PROVIDER,
      sessionId: 'discord:post-empty',
      sessions,
      connect: fake.connect,
    })

    const sent: string[] = []
    const stream = startReplyStream({
      minChars: 1,
      async send(text) {
        sent.push(text)
      },
    })

    const res = await operator.run('save it', { events: stream.events })
    const tail = await stream.finish(res.content)
    expect(res.content).toBe('Saving that note now.')
    expect(sent).toEqual(['Saving that note now.'])
    expect(tail).toBe('')
  })

  test('createOperatorBuilder wires provider = "grok" to GrokOperator', async () => {
    const ws = makeWorkspace()
    tempDirs.push(ws)
    const config = makeGrokConfig(ws, { model: 'grok-4.6' })
    const build = await createOperatorBuilder(config)
    const op = build({
      config,
      toolExecutor: makeExecutorWithNoop(ws),
      localProvider: DUMMY_PROVIDER,
      sessionId: 's-builder',
    })
    expect(op.describeModel()).toEqual({ operator: 'Grok Build', model: 'grok-4.6' })
  })
})
