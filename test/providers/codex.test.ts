import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { createCodexProvider } from '../../src/providers/codex'
import type { ChatRequest } from '../../src/providers/types'
import { type FakeCodexTurn, fakeCodex } from './codex-fixture'

const model = 'gpt-6.2-sol'
const request: ChatRequest = {
  messages: [
    { role: 'system', content: 'Return JSON.' },
    { role: 'user', content: 'Summarize.' },
  ],
}

describe('Codex helper', () => {
  test('subscription auth, fixed model, structured final text and fresh ephemeral threads', async () => {
    const server = fakeCodex({
      play(turn) {
        turn.text('commentary', 'commentary')
        turn.notify('item/agentMessage/delta', { delta: 'partial' })
        turn.notify('thread/tokenUsage/updated', {
          tokenUsage: { last: { inputTokens: 12, outputTokens: 3 } },
        })
        turn.text('{"ok":true}')
        turn.complete()
      },
    })
    const provider = createCodexProvider(model, server)
    const tokens: string[] = []
    expect(
      await provider.chat({
        ...request,
        onToken: (text) => tokens.push(text),
        tools: [{ name: 'shell', description: 'must not be exposed', parameters: {} }],
      }),
    ).toEqual({
      content: '{"ok":true}',
      usage: { input_tokens: 12, output_tokens: 3 },
      model,
      finish_reason: 'stop',
    })
    expect(tokens).toEqual(['{"ok":true}'])
    await provider.chat({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Only text' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,private' } },
          ],
        },
      ],
    })
    expect(server.connections).toHaveLength(2)
    expect(server.connections[0]?.cwd).toBe(tmpdir())
    expect(server.closed).toEqual([true, true])
    expect(server.sent.map((call) => call.method)).not.toContain('thread/resume')
    expect(server.sent.filter((call) => call.method === 'account/read')).toHaveLength(2)
    expect(server.sent.find((call) => call.method === 'thread/start')?.params).toMatchObject({
      model,
      modelProvider: 'openai',
      baseInstructions: 'Return JSON.',
      developerInstructions: '',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      dynamicTools: [],
      environments: [],
      ephemeral: true,
      config: { 'mcp_servers.private_mcp.enabled': false, 'features.shell_tool': false },
    })
    const turns = server.sent.filter((call) => call.method === 'turn/start')
    expect(turns[0]?.params).toMatchObject({
      threadId: 'thread-1',
      environments: [],
      effort: 'low',
    })
    expect(turns[1]?.params).toMatchObject({
      threadId: 'thread-2',
      input: [{ type: 'text', text: 'Only text', text_elements: [] }],
    })
    expect(server.connections[0]?.args).toEqual(
      expect.arrayContaining([
        'features.shell_tool=false',
        'features.multi_agent=false',
        'features.goals=false',
        'features.apps=false',
        'features.plugins=false',
        'features.remote_plugin=false',
        'features.tool_suggest=false',
        'features.hooks=false',
        'features.memories=false',
        'features.image_generation=false',
        'features.sleep_tool=false',
        'agents.enabled=false',
        'skills.include_instructions=false',
        'skills.bundled.enabled=false',
        'project_doc_max_bytes=0',
        'developer_instructions=""',
        'notify=[]',
        'tools.experimental_request_user_input.enabled=false',
        'web_search="disabled"',
        'forced_login_method="chatgpt"',
        'model_provider="openai"',
      ]),
    )
  })

  for (const [name, play] of [
    [
      'failed',
      (t) => {
        t.text('partial')
        t.complete('failed')
      },
    ],
    [
      'interrupted',
      (t) => {
        t.text('partial')
        t.complete('interrupted')
      },
    ],
    [
      'unknown status',
      (t) => {
        t.text('partial')
        t.complete('unknown')
      },
    ],
    [
      'empty',
      (t) => {
        t.text(' ')
        t.complete()
      },
    ],
    [
      'commentary only',
      (t) => {
        t.text('partial', 'commentary')
        t.complete()
      },
    ],
    [
      'delta only',
      (t) => {
        t.notify('item/agentMessage/delta', { delta: 'partial' })
        t.complete()
      },
    ],
    [
      'error then completion',
      (t) => {
        t.notify('error', { willRetry: false })
        t.text('ok')
        t.complete()
      },
    ],
    [
      'retry error',
      (t) => {
        t.notify('error', { willRetry: true })
        t.text('ok')
        t.complete()
      },
    ],
    [
      'bad text',
      (t) => {
        t.notify('item/completed', { item: { type: 'agentMessage', text: 42 } })
        t.complete()
      },
    ],
    [
      'bad usage',
      (t) => {
        t.notify('thread/tokenUsage/updated', {
          tokenUsage: { last: { inputTokens: '12', outputTokens: 3 } },
        })
        t.text('ok')
        t.complete()
      },
    ],
    [
      'wrong turn',
      (t) => {
        t.notify('turn/completed', { turn: { id: 'foreign', status: 'completed' } })
      },
    ],
    [
      'tool item',
      (t) => {
        t.notify('item/started', { item: { type: 'commandExecution' } })
      },
    ],
    ['transport failure', (t) => t.events.failure(new Error('disconnected'))],
  ] satisfies Array<[string, (turn: FakeCodexTurn) => void]>) {
    test('fails closed on ' + name, async () => {
      const server = fakeCodex({ play })
      const tokens: string[] = []
      await expect(
        createCodexProvider(model, server).chat({
          ...request,
          onToken: (text) => tokens.push(text),
        }),
      ).rejects.toThrow()
      expect(tokens).toEqual([])
      expect(server.closed).toEqual([true])
    })
  }

  for (const method of [
    'item/tool/call',
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/tool/requestUserInput',
    'unknown/request',
  ]) {
    test('rejects capability request ' + method, async () => {
      const server = fakeCodex({ play: (turn) => turn.events.request(7, method, {}) })
      await expect(createCodexProvider(model, server).chat(request)).rejects.toThrow('forbidden')
      expect(server.rejected).toEqual([7])
      expect(server.closed).toEqual([true])
    })
  }

  for (const [method, reply] of [
    ['account/read', { account: { type: 'apiKey' } }],
    ['account/read', { account: null }],
    ['config/read', {}],
    ['config/read', { config: { mcp_servers: [] } }],
    ['thread/start', { thread: { id: null } }],
    ['turn/start', { turn: { id: '' } }],
  ] as const) {
    test('rejects malformed or unsupported ' + method, async () => {
      const server = fakeCodex({ reply: (m) => (m === method ? reply : undefined) })
      await expect(createCodexProvider(model, server).chat(request)).rejects.toThrow()
      expect(server.closed).toEqual([true])
      if (method === 'account/read' || method === 'config/read') {
        expect(server.sent.some((call) => call.method === 'turn/start')).toBe(false)
      }
    })
  }

  test('RPC rejection and spawn failure propagate', async () => {
    const server = fakeCodex({ reply: () => Promise.reject(new Error('RPC rejected')) })
    await expect(createCodexProvider(model, server).chat(request)).rejects.toThrow('RPC rejected')
    expect(server.closed).toEqual([true])
    const provider = createCodexProvider(model, {
      connect: () => {
        throw new Error('spawn failed')
      },
    })
    await expect(provider.chat(request)).rejects.toThrow('spawn failed')
  })

  for (const stage of [
    'initialize',
    'account/read',
    'config/read',
    'thread/start',
    'turn/start',
    'completion',
  ]) {
    test('bounds a stalled ' + stage, async () => {
      const server = fakeCodex({
        reply: (method) => (method === stage ? new Promise(() => {}) : undefined),
        play: () => {},
      })
      await expect(
        createCodexProvider(model, { ...server, timeoutMs: 20 }).chat(request),
      ).rejects.toThrow('timed out')
      expect(server.closed).toEqual([true])
      if (stage === 'completion') {
        expect(server.sent.some((call) => call.method === 'turn/interrupt')).toBe(true)
      }
    })
  }

  test('pre-abort never spawns; active abort interrupts and closes', async () => {
    const controller = new AbortController()
    controller.abort()
    const unused = fakeCodex()
    await expect(
      createCodexProvider(model, unused).chat({
        ...request,
        signal: controller.signal,
      }),
    ).rejects.toThrow()
    expect(unused.connections).toEqual([])
    const active = new AbortController()
    const server = fakeCodex({ play: () => active.abort() })
    await expect(
      createCodexProvider(model, server).chat({
        ...request,
        signal: active.signal,
      }),
    ).rejects.toThrow('aborted')
    expect(server.sent.some((call) => call.method === 'turn/interrupt')).toBe(true)
    expect(server.closed).toEqual([true])
  })

  test('late initialization cannot start work after timeout', async () => {
    let release: (value: Record<string, unknown>) => void = () => {}
    const server = fakeCodex({
      reply: (method) =>
        method === 'initialize'
          ? new Promise((resolve) => {
              release = resolve
            })
          : undefined,
    })
    await expect(
      createCodexProvider(model, { ...server, timeoutMs: 20 }).chat(request),
    ).rejects.toThrow('timed out')
    release({})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(server.sent.map((call) => call.method)).toEqual(['initialize'])
    expect(server.closed).toEqual([true])
  })
})
