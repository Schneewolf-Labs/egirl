import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AgentEventHandler, ModelActivity } from '../../src/agent/events'
import { formatTurnStamp } from '../../src/agent/turn-stamp'
import { withImages } from '../../src/channels/discord-images'
import { startReactReply } from '../../src/channels/react-reply'
import { CodexOperator } from '../../src/operator/codex'
import type { ConnectFn } from '../../src/operator/codex-turn'
import { CAP_GRACE } from '../../src/operator/run-cap'
import type { SessionMap } from '../../src/operator/session-map'
import type { LLMProvider, ToolCall } from '../../src/providers/types'
import type { CodexEvents, RpcObject } from '../../src/tools/builtin/code-agent/codex-rpc'
import type { Tool } from '../../src/tools/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

/**
 * Codex as the operator, against a fake `codex app-server`: it answers the JSON-RPC requests
 * the operator makes and, once a turn starts, plays a script of notifications and tool calls
 * back, as the real server does over stdio.
 */

const PNG = 'iVBORw0KGgoAAAANSUhEUg=='
const TURN = 'turn-1'

interface Script {
  /** Stream text, call tools, and so on, for the turn just started. */
  play(srv: FakeTurn): Promise<void>
  /** Make thread/resume fail with this message. */
  resumeError?: string | (() => string | undefined)
  /** Make the recovery fork fail with this message. */
  forkError?: string
  /** What config/read reports as the machine's effective Codex config. */
  machineConfig?: RpcObject
}

interface FakeTurn {
  threadId: string
  notify(method: string, params: RpcObject): void
  /** Ask egirl to run a tool, as Codex does, and wait for its answer. */
  callTool(tool: string, args?: RpcObject): Promise<RpcObject>
  say(text: string): void
  usage(input: number, output: number): void
  complete(status?: string, error?: string): void
}

function fakeAppServer(script: Script) {
  const sent: Array<{ method: string; params: RpcObject }> = []
  const closed: boolean[] = []
  const connect: ConnectFn = (_cwd: string, events: CodexEvents) => {
    let threadId = ''
    let nextId = 1000
    let done = false
    const pending = new Map<number | string, (value: RpcObject) => void>()
    const turn: FakeTurn = {
      get threadId() {
        return threadId
      },
      notify: (method, params) =>
        events.notification(method, { threadId, turnId: TURN, ...params }),
      async callTool(tool, args = {}) {
        const id = nextId++
        const answer = new Promise<RpcObject>((resolve) => pending.set(id, resolve))
        await events.request(id, 'item/tool/call', {
          threadId,
          turnId: TURN,
          callId: `call-${id}`,
          namespace: null,
          tool,
          arguments: args,
        })
        return answer
      },
      say(text) {
        turn.notify('item/agentMessage/delta', { itemId: 'm', delta: text })
        turn.notify('item/completed', {
          item: { type: 'agentMessage', id: 'm', text, phase: null },
        })
      },
      usage(input, output) {
        turn.notify('thread/tokenUsage/updated', {
          tokenUsage: {
            total: {},
            last: { inputTokens: input, outputTokens: output },
            modelContextWindow: 400_000,
          },
        })
      },
      complete(status = 'completed', error) {
        if (done) return
        done = true
        events.notification('turn/completed', {
          threadId,
          turn: { id: TURN, status, error: error ? { message: error } : null },
        })
      },
    }
    return {
      async request(method, params) {
        sent.push({ method, params })
        if (method === 'config/read') return { config: script.machineConfig ?? {} }
        if (method === 'thread/start') {
          threadId = 'thread-new'
          return { thread: { id: threadId } }
        }
        if (method === 'thread/resume') {
          const error =
            typeof script.resumeError === 'function' ? script.resumeError() : script.resumeError
          if (error) throw new Error(JSON.stringify({ code: -32600, message: error }))
          threadId = String(params.threadId)
          return { thread: { id: threadId } }
        }
        if (method === 'thread/fork') {
          if (script.forkError) throw new Error(JSON.stringify({ message: script.forkError }))
          threadId = 'thread-fork'
          return { thread: { id: threadId } }
        }
        if (method === 'turn/start') {
          setTimeout(() => {
            void script.play(turn).then(() => turn.complete())
          }, 0)
          return { turn: { id: TURN } }
        }
        if (method === 'turn/interrupt') {
          setTimeout(() => turn.complete('interrupted'), 0)
          return {}
        }
        return {}
      },
      notify: (method, params) => void sent.push({ method, params }),
      respond: (id, result) => pending.get(id)?.(result),
      reject: (id, message) => pending.get(id)?.({ error: message }),
      async close(force) {
        closed.push(force)
      },
    }
  }
  const of = (method: string) => sent.filter((s) => s.method === method).map((s) => s.params)
  return { connect, sent, of, closed }
}

afterEach(() => setSystemTime())

function memorySessions(): SessionMap & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  return {
    entries,
    get: (k) => entries.get(k),
    set: (k, v) => void entries.set(k, v),
    delete: (k) => void entries.delete(k),
  }
}

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

function codexOperator(
  connect: ConnectFn,
  overrides: Partial<ConstructorParameters<typeof CodexOperator>[0]> = {},
) {
  const workspace = makeWorkspace()
  writeFileSync(join(workspace, 'SOUL.md'), 'You are GPT, and Nina is your principal.')
  const sessions = memorySessions()
  const executor = makeExecutorWithNoop()
  executor.register({
    definition: {
      name: 'screenshot',
      description: 'take one',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => ({ success: true, output: `data:image/png;base64,${PNG}`, isImage: true }),
  })
  const op = new CodexOperator({
    config: makeConfig(workspace),
    toolExecutor: executor,
    sessionId: 'discord:channel:2',
    localProvider: silentProvider,
    sessions,
    connect,
    ...overrides,
  })
  return { op, sessions, workspace }
}

describe('CodexOperator', () => {
  test('starts a thread with the workspace prompt and only egirl tools, and serves a call', async () => {
    let toolAnswer: RpcObject = {}
    const server = fakeAppServer({
      async play(srv) {
        srv.notify('item/started', {
          item: { type: 'dynamicToolCall', id: 'dt1', tool: 'noop', arguments: { a: 1 } },
        })
        toolAnswer = await srv.callTool('noop', { a: 1 })
        srv.usage(900, 40)
        srv.say('hello from codex')
        srv.usage(1200, 20)
      },
    })
    const { op, sessions, workspace } = codexOperator(server.connect)
    const tokens: string[] = []
    const calls: ToolCall[] = []
    const events: AgentEventHandler = {
      onToken: (t) => void tokens.push(t),
      onToolCallStart: (c) => void calls.push(...c),
    }

    const res = await op.run('hey', { events })

    expect(res.content).toBe('hello from codex')
    expect(res.provider).toBe('codex')
    expect(res.usage).toEqual({ input_tokens: 2100, output_tokens: 60 })
    expect(tokens.join('')).toBe('hello from codex')
    expect(calls).toEqual([{ id: 'dt1', name: 'noop', arguments: { a: 1 } }])
    expect(toolAnswer).toEqual({ contentItems: [{ type: 'inputText', text: 'ok' }], success: true })

    expect(server.of('initialize')[0]?.capabilities).toMatchObject({ experimentalApi: true })
    const start = server.of('thread/start')[0] as RpcObject
    expect(start.baseInstructions).toContain('Nina is your principal')
    expect(start.cwd).toBe(workspace)
    expect(start.environments).toEqual([])
    expect(start.sandbox).toBe('read-only')
    expect(start.approvalPolicy).toBe('never')
    expect(start.config).toMatchObject({
      'features.shell_tool': false,
      'features.multi_agent': false,
      web_search: 'disabled',
    })
    const tools = start.dynamicTools as Array<{ name: string; type: string }>
    expect(tools.map((t) => t.name)).toEqual(['noop', 'screenshot'])
    expect(tools[0]?.type).toBe('function')
    const turnStart = server.of('turn/start')[0] as RpcObject
    expect(turnStart.environments).toEqual([])
    expect(turnStart.effort).toBeUndefined()

    expect(sessions.entries.get('discord:channel:2')).toBe('thread-new')
    expect(server.closed).toEqual([false])
    expect(op.getContext().messages).toEqual([
      { role: 'user', content: 'hey' },
      { role: 'assistant', content: 'hello from codex' },
    ])
    const status = await op.contextStatus()
    expect(status.contextLength).toBe(400_000)
    expect(status.totalUsed).toBe(1200)
    expect(status.managedBy).toBe('codex')
    expect(status.lastPromptTokens).toBe(1200)
  })

  test('the next turn resumes the thread, with the prompt resent and the tools left as started', async () => {
    const server = fakeAppServer({ play: async (srv) => srv.say('ok') })
    const { op } = codexOperator(server.connect)
    await op.run('one')
    await op.run('two')
    const resume = server.of('thread/resume')[0] as RpcObject
    expect(resume.threadId).toBe('thread-new')
    expect(resume.baseInstructions).toContain('Nina is your principal')
    expect(resume.dynamicTools).toBeUndefined()
    expect(server.of('thread/start')).toHaveLength(1)
  })

  test("the machine's own MCP servers are switched off on start and on resume", async () => {
    const server = fakeAppServer({
      machineConfig: { mcp_servers: { node_repl: { command: 'x' }, github: { url: 'y' } } },
      play: async (srv) => srv.say('ok'),
    })
    const { op, workspace } = codexOperator(server.connect)
    await op.run('one')
    await op.run('two')
    expect(server.of('config/read')[0]).toEqual({ cwd: workspace })
    for (const params of [server.of('thread/start')[0], server.of('thread/resume')[0]]) {
      expect(params?.config).toMatchObject({
        'mcp_servers.node_repl.enabled': false,
        'mcp_servers.github.enabled': false,
        'features.shell_tool': false,
      })
    }
  })

  test('resumes the same thread with workspace edits in baseInstructions', async () => {
    const server = fakeAppServer({ play: async (srv) => srv.say('ok') })
    const { op, sessions, workspace } = codexOperator(server.connect)
    await op.run('one')
    const context = op.getContext()
    const messages = context.messages
    const original = server.of('thread/start')[0]?.baseInstructions

    writeFileSync(join(workspace, 'SOUL.md'), 'Updated test persona.')
    writeFileSync(join(workspace, 'MEMORY.md'), 'Remember the revised test plan.')
    await op.run('two')

    const resume = server.of('thread/resume')[0] as RpcObject
    expect(resume.baseInstructions).toBe(context.systemPrompt)
    expect(resume.baseInstructions).toContain('Updated test persona.')
    expect(resume.baseInstructions).toContain('Remember the revised test plan.')
    expect(resume.baseInstructions).not.toBe(original)
    expect(resume.threadId).toBe('thread-new')
    expect(resume.dynamicTools).toBeUndefined()
    expect(server.of('thread/start')).toHaveLength(1)
    expect(sessions.entries.get('discord:channel:2')).toBe('thread-new')
    expect(op.getContext()).toBe(context)
    expect(context.messages).toBe(messages)
    expect(messages).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'two' },
      { role: 'assistant', content: 'ok' },
    ])
  })

  test('a thread with no rollout behind it is dropped and a new one started', async () => {
    const server = fakeAppServer({
      resumeError: 'no rollout found for thread id gone',
      play: async (srv) => srv.say('fresh start'),
    })
    const { op, sessions } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'gone')
    const res = await op.run('hi')
    expect(res.content).toBe('fresh start')
    expect(server.of('thread/start')).toHaveLength(1)
    expect(sessions.entries.get('discord:channel:2')).toBe('thread-new')
  })

  test('a transient writer conflict resumes the original thread without forking', async () => {
    let attempts = 0
    const server = fakeAppServer({
      resumeError: () =>
        ++attempts === 1 ? 'thread kept already has an active writer' : undefined,
      play: async (srv) => srv.say('continued'),
    })
    const { op, sessions } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'kept')

    expect((await op.run('hi')).content).toBe('continued')
    expect(server.of('thread/resume')).toHaveLength(2)
    expect(server.of('thread/fork')).toHaveLength(0)
    expect(server.of('thread/start')).toHaveLength(0)
    expect(server.of('turn/start')).toHaveLength(1)
    expect(sessions.get('discord:channel:2')).toBe('kept')
  })

  test('a persistent writer conflict forks the history and resumes that fork next turn', async () => {
    let attempts = 0
    let toolAnswer: RpcObject = {}
    const server = fakeAppServer({
      resumeError: () => (++attempts <= 3 ? 'thread kept already has an active writer' : undefined),
      machineConfig: { mcp_servers: { github: {} } },
      async play(srv) {
        toolAnswer = await srv.callTool('noop')
        srv.say('continued on fork')
      },
    })
    const { op, sessions, workspace } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'kept')

    expect((await op.run('hi')).content).toBe('continued on fork')
    expect(server.of('thread/resume')).toHaveLength(3)
    expect(server.of('thread/fork')).toEqual([
      { ...server.of('thread/resume')[0], ephemeral: false },
    ])
    expect(server.of('thread/fork')[0]).toMatchObject({
      threadId: 'kept',
      cwd: workspace,
      baseInstructions: op.getContext().systemPrompt,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      config: { 'mcp_servers.github.enabled': false, 'features.shell_tool': false },
    })
    expect(server.of('thread/start')).toHaveLength(0)
    expect(server.of('turn/start')).toHaveLength(1)
    expect(server.of('turn/start')[0]?.threadId).toBe('thread-fork')
    expect(toolAnswer).toEqual({ contentItems: [{ type: 'inputText', text: 'ok' }], success: true })
    expect(sessions.get('discord:channel:2')).toBe('thread-fork')

    await op.run('next')
    expect(server.of('thread/resume').at(-1)?.threadId).toBe('thread-fork')
    expect(server.of('thread/fork')).toHaveLength(1)
    expect(server.closed).toEqual([false, false])
  })

  test('a failed recovery fork keeps the original thread and never submits the turn', async () => {
    const server = fakeAppServer({
      resumeError: 'thread kept already has an active writer',
      forkError: 'unable to fork history',
      play: async () => {},
    })
    const { op, sessions } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'kept')

    await expect(op.run('hi')).rejects.toThrow('unable to fork history')
    expect(server.of('thread/resume')).toHaveLength(3)
    expect(server.of('thread/fork')).toHaveLength(1)
    expect(server.of('thread/start')).toHaveLength(0)
    expect(server.of('turn/start')).toHaveLength(0)
    expect(sessions.get('discord:channel:2')).toBe('kept')
    expect(server.closed).toEqual([true])
  })

  test('interrupt during writer retry cancels recovery without starting a turn', async () => {
    const controller = new AbortController()
    const server = fakeAppServer({
      resumeError: () => {
        setTimeout(() => controller.abort(), 10)
        return 'thread kept already has an active writer'
      },
      play: async () => {},
    })
    const { op, sessions } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'kept')

    expect((await op.run('hi', { signal: controller.signal })).aborted).toBe(true)
    // Wait past the first backoff to catch retries that escaped cancellation.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(server.of('thread/resume')).toHaveLength(1)
    expect(server.of('thread/fork')).toHaveLength(0)
    expect(server.of('turn/start')).toHaveLength(0)
    expect(sessions.get('discord:channel:2')).toBe('kept')
    expect(server.closed).toEqual([true])
  })

  test('any other resume failure fails the turn and keeps the thread id', async () => {
    const server = fakeAppServer({ resumeError: 'auth expired', play: async () => {} })
    const { op, sessions } = codexOperator(server.connect)
    sessions.set('discord:channel:2', 'kept')
    await expect(op.run('hi')).rejects.toThrow('auth expired')
    expect(sessions.entries.get('discord:channel:2')).toBe('kept')
    expect(server.of('thread/resume')).toHaveLength(1)
    expect(server.of('thread/fork')).toHaveLength(0)
    expect(server.of('thread/start')).toHaveLength(0)
  })

  test('a message injected mid-turn is steered into it', async () => {
    let op!: CodexOperator
    const server = fakeAppServer({
      async play(srv) {
        expect(op.inject('also check the tests')).toBe(true)
        srv.say('done')
      },
    })
    op = codexOperator(server.connect).op
    expect(op.inject('nothing running')).toBe(false)
    await op.run('work')
    const steer = server.of('turn/steer')[0] as RpcObject
    expect(steer.expectedTurnId).toBe(TURN)
    expect(steer.input).toEqual([{ type: 'text', text: 'also check the tests', text_elements: [] }])
  })

  test('interrupt stops the turn and the reply says so', async () => {
    let op!: CodexOperator
    const server = fakeAppServer({
      async play() {
        op.interrupt()
        await new Promise((r) => setTimeout(r, 20))
      },
    })
    op = codexOperator(server.connect).op
    const res = await op.run('long')
    expect(res.aborted).toBe(true)
    expect(server.of('turn/interrupt')).toHaveLength(1)
    expect(server.closed).toEqual([false])
  })

  test('end_task ends the run with its summary, not as a cancellation', async () => {
    const extraTools = new Map<string, Tool>([
      [
        'end_task',
        {
          definition: { name: 'end_task', description: 'stop', parameters: { type: 'object' } },
          execute: async () => ({ success: true, output: '', endRun: { content: 'All done.' } }),
        },
      ],
    ])
    const server = fakeAppServer({
      async play(srv) {
        await srv.callTool('end_task')
        await new Promise((r) => setTimeout(r, 20))
      },
    })
    const { op } = codexOperator(server.connect)
    const res = await op.run('task', { unbounded: true, extraTools })
    expect(res.content).toBe('All done.')
    expect(res.aborted).toBeUndefined()
    const tools = (server.of('thread/start')[0] as RpcObject).dynamicTools as Array<{
      name: string
    }>
    expect(tools.map((t) => t.name)).toContain('end_task')
  })

  test("the surface's react tool reaches a new thread as a dynamic tool and runs inline", async () => {
    const reacted: string[] = []
    const reactions = startReactReply(async (e) => {
      reacted.push(e)
    }, 'haha')
    const server = fakeAppServer({
      async play(srv) {
        await srv.callTool('react', { emoji: '😂' })
      },
    })
    const { op } = codexOperator(server.connect)
    await op.run('haha', { extraTools: reactions.tools })
    const tools = (server.of('thread/start')[0] as RpcObject).dynamicTools as Array<{
      name: string
    }>
    expect(tools.map((t) => t.name)).toContain('react')
    expect(reacted).toEqual(['😂'])
  })

  test('reasoning and the reply starting are reported as model activity', async () => {
    const server = fakeAppServer({
      async play(srv) {
        srv.notify('item/started', { item: { type: 'reasoning', id: 'r1' } })
        srv.notify('item/started', { item: { type: 'agentMessage', id: 'm' } })
        srv.say('hi')
      },
    })
    const { op } = codexOperator(server.connect)
    const activity: ModelActivity[] = []
    await op.run('x', { events: { onModelActivity: (a) => void activity.push(a) } })
    expect(activity).toEqual([{ kind: 'thinking' }, { kind: 'writing' }])
  })

  test('a failed turn fails the run', async () => {
    const server = fakeAppServer({
      play: async (srv) => srv.complete('failed', 'usage limit reached'),
    })
    const { op } = codexOperator(server.connect)
    await expect(op.run('x')).rejects.toThrow('usage limit reached')
  })

  test('an attached image goes in as a local file; an image tool result comes back inline', async () => {
    let answer: RpcObject = {}
    const server = fakeAppServer({
      async play(srv) {
        answer = await srv.callTool('screenshot')
        srv.say('a cat')
      },
    })
    const { op } = codexOperator(server.connect)
    await op.run('what is this', { images: [`data:image/png;base64,${PNG}`] })
    const input = (server.of('turn/start')[0] as RpcObject).input as RpcObject[]
    expect(input[0]?.type).toBe('text')
    expect(input[1]?.type).toBe('localImage')
    expect(String(input[1]?.path)).toMatch(/\.png$/)
    expect(answer.contentItems).toEqual([
      { type: 'inputImage', imageUrl: `data:image/png;base64,${PNG}` },
    ])
  })

  test('a fresh operator drops the stored thread; clearContext forgets it too', async () => {
    const server = fakeAppServer({ play: async (srv) => srv.say('ok') })
    const sessions = memorySessions()
    sessions.set('discord:channel:2', 'old')
    const { op } = codexOperator(server.connect, { sessions, isFresh: true })
    expect(sessions.entries.has('discord:channel:2')).toBe(false)
    await op.run('one')
    op.clearContext()
    expect(sessions.entries.has('discord:channel:2')).toBe(false)
  })
})

/** An image_gen result as app-server 0.172 reports it (`item/completed`), data shortened. */
function imageItem(id: string, overrides: RpcObject = {}): RpcObject {
  return {
    type: 'imageGeneration',
    id,
    status: 'completed',
    revisedPrompt: 'A kingfisher perched on a slender branch.',
    result: PNG,
    transparentBackground: false,
    failure: null,
    savedPath: `/home/u/.codex/generated_images/thread-new/${id}.png`,
    generationId: 'gen-1',
    ...overrides,
  }
}

describe('CodexOperator image generation', () => {
  const ID = 'exec-77734692-e2b6-4553-ae16-59f7e6e1363b'

  function imageOperator(server: ReturnType<typeof fakeAppServer>) {
    const workspace = makeWorkspace()
    const config = makeConfig(workspace)
    config.operator = { provider: 'codex', imageGeneration: true }
    return codexOperator(server.connect, { config })
  }

  test('a generated image is saved in the workspace and named in the reply', async () => {
    const server = fakeAppServer({
      async play(srv) {
        srv.notify('item/completed', { item: imageItem(ID) })
        srv.say('Here is your kingfisher.')
      },
    })
    const { op } = imageOperator(server)
    const res = await op.run('draw a kingfisher')

    const workspace = op.getContext().workspaceDir
    const saved = join(workspace, 'images', `${ID}.png`)
    expect(readFileSync(saved)).toEqual(Buffer.from(PNG, 'base64'))
    expect(res.content).toBe(`Here is your kingfisher.\n\n![generated image](${saved})`)
    expect(op.getContext().messages.at(-1)?.content).toBe(res.content)
    // The model is told where its images go.
    expect(server.of('thread/start')[0]?.baseInstructions).toContain('Generated images')

    // Discord attaches it, as any workspace image a reply names.
    const payload = await withImages(res.content, [], workspace)
    expect(payload.content).toBe('Here is your kingfisher.')
    expect(payload.files.map((f) => f.name)).toEqual([`${ID}.png`])
    expect(payload.files[0]?.attachment).toEqual(Buffer.from(PNG, 'base64'))
  })

  test('the next turn on the thread leads with where the images went', async () => {
    const server = fakeAppServer({
      async play(srv) {
        if (server.of('turn/start').length === 1) {
          srv.notify('item/completed', { item: imageItem(ID) })
        }
        srv.say('done')
      },
    })
    const { op } = imageOperator(server)
    await op.run('draw')
    await op.run('where is it?')
    await op.run('thanks')
    const texts = server
      .of('turn/start')
      .map((p) => (p.input as Array<{ text?: string }>)[0]?.text ?? '')
    const saved = join(op.getContext().workspaceDir, 'images', `${ID}.png`)
    expect(texts[0]).not.toContain('egirl saved')
    expect(texts[1]).toContain(`egirl saved the images you generated last turn to: ${saved}`)
    expect(texts[1]).toContain('where is it?')
    expect(texts[2]).not.toContain('egirl saved')
  })

  test('a reply that already shows the image is left alone; a failed one adds nothing', async () => {
    const server = fakeAppServer({
      async play(srv) {
        srv.notify('item/completed', { item: imageItem(ID) })
        srv.notify('item/completed', {
          item: imageItem('exec-bad', { status: 'failed', result: '', failure: { message: 'x' } }),
        })
        srv.say(`Look: ![kingfisher](images/${ID}.png)`)
      },
    })
    const { op } = imageOperator(server)
    const res = await op.run('draw')
    expect(res.content).toBe(`Look: ![kingfisher](images/${ID}.png)`)
    expect(existsSync(join(op.getContext().workspaceDir, 'images', 'exec-bad.png'))).toBe(false)
  })

  test('without the opt-in the model is not told about generated images', async () => {
    const server = fakeAppServer({ play: async (srv) => srv.say('ok') })
    const { op } = codexOperator(server.connect)
    await op.run('hi')
    expect(server.of('thread/start')[0]?.baseInstructions).not.toContain('Generated images')
  })
})

describe('CodexOperator turn timestamps', () => {
  function stampingOperator(connect: ConnectFn) {
    const config = makeConfig(makeWorkspace())
    config.conversation.turnTimestamps = true
    return codexOperator(connect, { config })
  }

  test('the turn and a steered message each carry when they arrived', async () => {
    let op!: CodexOperator
    const start = new Date(2026, 11, 4, 21, 0)
    const later = new Date(2026, 11, 4, 21, 17)
    const server = fakeAppServer({
      async play(srv) {
        setSystemTime(later)
        expect(op.inject('also check the tests')).toBe(true)
        srv.say('done')
      },
    })
    op = stampingOperator(server.connect).op
    setSystemTime(start)
    await op.run('work')

    const input = (server.of('turn/start')[0] as RpcObject).input as RpcObject[]
    expect(input[0]?.text).toBe(`${formatTurnStamp(start)} work`)
    const steer = server.of('turn/steer')[0] as RpcObject
    expect(steer.input).toEqual([
      { type: 'text', text: `${formatTurnStamp(later)} also check the tests`, text_elements: [] },
    ])
    expect(op.getContext().messages[0]).toEqual({
      role: 'user',
      content: `${formatTurnStamp(start)} work`,
    })
    const base = String((server.of('thread/start')[0] as RpcObject).baseInstructions)
    expect(base).toContain('Current date: 2026-12-04 (Friday)')
    expect(base).not.toContain('21:00')
  })
})

/** The text of a Codex tool answer, and whether it was a success. */
function answerText(answer: RpcObject): string {
  return ((answer.contentItems as Array<{ text?: string }>) ?? [])
    .map((c) => c.text ?? '')
    .join('\n')
}

describe('CodexOperator at its tool-call cap', () => {
  function workTool() {
    const counter = { ran: 0 }
    const extraTools = new Map<string, Tool>([
      [
        'work',
        {
          definition: { name: 'work', description: 'work', parameters: { type: 'object' } },
          execute: async () => {
            counter.ran++
            return { success: true, output: 'worked' }
          },
        },
      ],
    ])
    return { counter, extraTools }
  }

  test('calls past the cap are refused, and the reply Codex then writes stands', async () => {
    const answers: RpcObject[] = []
    const server = fakeAppServer({
      async play(srv) {
        srv.say('working on it')
        for (let i = 0; i < 3; i++) answers.push(await srv.callTool('work'))
        srv.say('Did two things; the third is left.')
      },
    })
    const { counter, extraTools } = workTool()
    const { op } = codexOperator(server.connect)
    const res = await op.run('loop', { maxTurns: 2, extraTools })
    expect(counter.ran).toBe(2)
    expect(answerText(answers[1] as RpcObject)).toContain(
      'that was the last tool call this run allows (2)',
    )
    expect(answers[2]?.success).toBe(false)
    expect(answerText(answers[2] as RpcObject)).toContain('Tool limit reached (2 tool calls)')
    expect(server.of('turn/interrupt')).toHaveLength(0)
    expect(res.content).toBe('Did two things; the third is left.')
    expect(res.turnLimitReached).toBe(true)
    expect(res.aborted).toBeUndefined()
  })

  test('a Codex that keeps calling past the cap is interrupted after the grace calls', async () => {
    let answered = 0
    const server = fakeAppServer({
      async play(srv) {
        // Calls arrive over a pipe, a tick apart; stop calling once the interrupt is in.
        for (let i = 0; i < 20; i++) {
          await srv.callTool('work')
          answered++
          await new Promise((r) => setTimeout(r, 1))
          if (server.of('turn/interrupt').length > 0) break
        }
      },
    })
    const { counter, extraTools } = workTool()
    const { op } = codexOperator(server.connect)
    const res = await op.run('loop', { maxTurns: 2, extraTools })
    expect(counter.ran).toBe(2)
    // Calls 3, 4, 5 are refused; call 6 is refused too, and the turn is interrupted.
    expect(answered).toBe(2 + CAP_GRACE + 1)
    expect(server.of('turn/interrupt')).toHaveLength(1)
    expect(res.content).toBe('(Stopped at the 2-tool-call limit before writing a reply.)')
    expect(res.turnLimitReached).toBe(true)
    expect(res.aborted).toBeUndefined()
  })

  test('the cap checklist counts calls: a parallel batch cannot skip past it', async () => {
    const answers: RpcObject[] = []
    const server = fakeAppServer({
      async play(srv) {
        // Two model turns of five parallel calls each: ten calls, two turns.
        for (let batch = 0; batch < 2; batch++) {
          answers.push(...(await Promise.all([0, 1, 2, 3, 4].map(() => srv.callTool('work')))))
        }
        srv.say('done')
      },
    })
    const { extraTools } = workTool()
    const { op } = codexOperator(server.connect)
    const res = await op.run('loop', { maxTurns: 10, extraTools })
    const warned = answers.map((a) => answerText(a).includes('tool calls left in this run'))
    expect(warned.filter(Boolean)).toHaveLength(1)
    // With ten calls and three of notice, the checklist rides on the seventh call's result.
    expect(warned.indexOf(true)).toBe(6)
    expect(answerText(answers[6] as RpcObject)).toContain('3 tool calls left in this run')
    expect(answerText(answers[9] as RpcObject)).toContain('the last tool call this run allows (10)')
    expect(res.content).toBe('done')
    expect(res.turnLimitReached).toBe(true)
  })

  test('a run under its cap is not marked as having hit it', async () => {
    const server = fakeAppServer({
      async play(srv) {
        await srv.callTool('work')
        srv.say('done')
      },
    })
    const { extraTools } = workTool()
    const { op } = codexOperator(server.connect)
    const res = await op.run('x', { maxTurns: 2, extraTools })
    expect(res.content).toBe('done')
    expect(res.turnLimitReached).toBeUndefined()
  })
})
