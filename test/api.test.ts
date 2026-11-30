import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../src/agent'
import { endRun, resetSessionEvents, startRun } from '../src/agent/session-events'
import { type APIConfig, type APIDeps, apiFeatures, startAPIServer } from '../src/api'
import { getBuild } from '../src/build'
import type { RuntimeConfig } from '../src/config'
import { VERSION } from '../src/version'

function stubAgent(sessionId: string): AgentLoop {
  const messages: Array<{ role: string; content: string }> = []
  return {
    async run(message: string) {
      messages.push({ role: 'user', content: message })
      messages.push({ role: 'assistant', content: `echo: ${message}` })
      return {
        content: `echo: ${message}`,
        provider: 'test',
        usage: { input_tokens: 1, output_tokens: 2 },
        turns: 1,
      }
    },
    getContext: () => ({
      sessionId,
      systemPrompt: 'test',
      messages,
      conversationSummary: undefined,
    }),
    resetSession() {
      messages.length = 0
    },
  } as unknown as AgentLoop
}

describe('API server', () => {
  const agents = new Map<string, AgentLoop>()
  let server: ReturnType<typeof startAPIServer>
  let base = ''

  const config: APIConfig = { host: '127.0.0.1', port: 0 }
  const deps: APIDeps = {
    agentFactory: (id) => stubAgent(id),
    agents,
  }

  beforeEach(() => {
    agents.clear()
    server = startAPIServer(config, deps)
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
  })

  test('GET / returns service info', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { service: string }
    expect(body.service).toBe('egirl')
  })

  test('GET / reports the commit beside an unchanged version', async () => {
    const res = await fetch(`${base}/`)
    const body = (await res.json()) as { version: string; commit?: string }
    expect(body.version).toBe(VERSION)
    const { commit } = await getBuild()
    if (commit) expect(body.commit).toBe(commit)
    else expect('commit' in body).toBe(false)
  })

  test('POST /chat echoes via stub agent', async () => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: string; session_id: string }
    expect(body.content).toBe('echo: hello')
    expect(body.session_id).toBe('api:default')
  })

  test('POST /chat without message returns 400', async () => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })

  test('POST /chat then GET /sessions returns messages', async () => {
    await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi', session_id: 's1' }),
    })
    const res = await fetch(`${base}/sessions/s1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message_count: number }
    expect(body.message_count).toBe(2)
  })

  test('DELETE /sessions/:id clears the session', async () => {
    await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi', session_id: 's2' }),
    })
    const del = await fetch(`${base}/sessions/s2`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    const res = await fetch(`${base}/sessions/s2`)
    expect(res.status).toBe(404)
  })

  test('GET /peer/identity announces the egirl-peer protocol', async () => {
    const res = await fetch(`${base}/peer/identity`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { service: string; protocol: string; name: string }
    expect(body.service).toBe('egirl')
    expect(body.protocol).toBe('egirl-peer/1')
    expect(body.name).toBe('egirl')
  })

  test('POST /peer/message runs the agent under a peer session', async () => {
    const res = await fetch(`${base}/peer/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'egirl-peer/1', from: 'luna', message: 'status?' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: string; session_id: string; from: string }
    expect(body.session_id).toBe('peer:luna')
    expect(body.from).toBe('egirl')
    // The inbound message is wrapped so the agent knows it's talking to another agent
    expect(body.content).toContain('[agent-to-agent]')
    expect(body.content).toContain('status?')
  })

  test('POST /peer/message answers busy immediately when a run is in flight', async () => {
    // A worker deep in a long unbounded run cannot answer a peer message without queuing behind
    // its current turn, which can take minutes -- so the supervisor's timeout fires and it gets
    // nothing. Instead the receiver checks the session bus, which knows every live run in the
    // process (here: a background task), and replies at once without touching the running work.
    startRun('task:grind', stubAgent('task:grind'), 'keep going')
    const busyServer = startAPIServer({ host: '127.0.0.1', port: 0 }, { ...deps, selfName: 'zero' })
    const busyBase = `http://127.0.0.1:${busyServer.port}`
    try {
      const res = await fetch(`${busyBase}/peer/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'emma', message: 'status?' }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { busy?: boolean; content: string; from: string }
      expect(body.busy).toBe(true)
      expect(body.from).toBe('zero')
      // It did NOT run the agent, so the message was never wrapped or processed.
      expect(body.content).not.toContain('[agent-to-agent]')

      // And once free, the same message runs the agent normally.
      endRun('task:grind', {
        t: 'run_end',
        v: {
          content: '',
          input_tokens: 0,
          output_tokens: 0,
          turns: 1,
          duration_ms: 0,
          aborted: false,
          awaiting: false,
        },
      })
      const res2 = await fetch(`${busyBase}/peer/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'emma', message: 'status?' }),
      })
      const body2 = (await res2.json()) as { busy?: boolean; content: string }
      expect(body2.busy).toBeUndefined()
      expect(body2.content).toContain('[agent-to-agent]')
    } finally {
      busyServer.stop(true)
    }
  })

  test('POST /peer/message persists the peer conversation session', async () => {
    await fetch(`${base}/peer/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'luna', message: 'first' }),
    })
    const res = await fetch(`${base}/sessions/peer:luna`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message_count: number }
    expect(body.message_count).toBe(2)
  })

  test('POST /peer/message without from or message returns 400', async () => {
    const res = await fetch(`${base}/peer/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    expect(res.status).toBe(400)
  })

  test('POST /peer/message rejects unknown protocols', async () => {
    const res = await fetch(`${base}/peer/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'other-proto/9', from: 'luna', message: 'hi' }),
    })
    expect(res.status).toBe(400)
  })

  test('GET / on unknown path returns 404', async () => {
    const res = await fetch(`${base}/does-not-exist`)
    expect(res.status).toBe(404)
  })

  test('memory endpoints return 503 when memory is not configured', async () => {
    const res = await fetch(`${base}/memory?q=hi`)
    expect(res.status).toBe(503)
  })

  test('tasks endpoints return 503 when tasks are not configured', async () => {
    const res = await fetch(`${base}/tasks`)
    expect(res.status).toBe(503)
  })
})

describe('API session interrupt', () => {
  const agents = new Map<string, AgentLoop>()
  let server: ReturnType<typeof startAPIServer>
  let base = ''

  let interrupted: string[]
  let injected: Array<{ session: string; message: string }>

  function interruptibleAgent(sessionId: string): AgentLoop {
    const stub = stubAgent(sessionId)
    return Object.assign(stub, {
      interrupt: () => {
        interrupted.push(sessionId)
        return true
      },
      inject: (message: string) => {
        injected.push({ session: sessionId, message })
        return true
      },
    }) as AgentLoop
  }

  beforeEach(() => {
    agents.clear()
    interrupted = []
    injected = []
    server = startAPIServer(
      { host: '127.0.0.1', port: 0 },
      { agentFactory: (id) => interruptibleAgent(id), agents },
    )
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
    resetSessionEvents()
  })

  async function interrupt(sessionId: string, body: Record<string, unknown>) {
    return fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  // A real AgentLoop registers itself on the session bus for the life of a run; the stubs
  // here do it by hand.
  test('abort reaches the loop running the session', async () => {
    startRun('s1', interruptibleAgent('s1'), 'go')
    const res = await interrupt('s1', { action: 'abort' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { delivered: boolean }
    expect(body.delivered).toBe(true)
    expect(interrupted).toContain('s1')
  })

  test('inject reaches the running loop with the message', async () => {
    startRun('s1', interruptibleAgent('s1'), 'go')
    const res = await interrupt('s1', { action: 'inject', message: 'stop and report' })
    expect(res.status).toBe(200)
    expect(injected).toEqual([{ session: 's1', message: 'stop and report' }])
  })

  test('a task session is reached the same way: whichever loop is running it', async () => {
    // Nothing in `agents` for it -- the task runner built this loop, not the API.
    startRun('task:abc123', interruptibleAgent('task:abc123'), 'grind')
    const abortRes = await interrupt('task:abc123', { action: 'abort' })
    expect(((await abortRes.json()) as { delivered: boolean }).delivered).toBe(true)
    expect(interrupted).toContain('task:abc123')

    await interrupt('task:abc123', { action: 'inject', message: 'note this' })
    expect(injected).toEqual([{ session: 'task:abc123', message: 'note this' }])
  })

  test('a cached but idle session delivers false', async () => {
    agents.set('s1', interruptibleAgent('s1'))
    const res = await interrupt('s1', { action: 'abort' })
    expect(((await res.json()) as { delivered: boolean }).delivered).toBe(false)
    expect(interrupted).toEqual([])
  })

  test('unknown session delivers false instead of erroring', async () => {
    const res = await interrupt('ghost', { action: 'abort' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { delivered: boolean }).delivered).toBe(false)
  })

  test('validates action and inject message', async () => {
    expect((await interrupt('s1', { action: 'explode' })).status).toBe(400)
    expect((await interrupt('s1', { action: 'inject' })).status).toBe(400)
  })
})

describe('API task lifecycle', () => {
  const agents = new Map<string, AgentLoop>()
  let server: ReturnType<typeof startAPIServer>
  let base = ''

  // In-memory stand-ins that record what the API asked of them.
  let tasks: Map<string, { id: string; status: string }>
  let updates: Array<{ id: string; changes: Record<string, unknown>; reason?: string }>
  let aborted: string[]
  let created: Array<Record<string, unknown>>
  let activated: string[]

  const taskStore = {
    get: (id: string) => tasks.get(id),
    update: (id: string, changes: Record<string, unknown>, reason?: string) => {
      updates.push({ id, changes, reason })
      const t = tasks.get(id)
      if (t && typeof changes.status === 'string') t.status = changes.status
    },
    delete: (id: string) => tasks.delete(id),
    create: (input: Record<string, unknown>) => {
      created.push(input)
      return { id: 'new1', status: 'active', ...input }
    },
  }
  const taskRunner = {
    abortTask: (id: string) => {
      aborted.push(id)
      return id === 'running1'
    },
    activateTask: (id: string) => {
      activated.push(id)
    },
  }

  beforeEach(() => {
    agents.clear()
    tasks = new Map([
      ['t1', { id: 't1', status: 'active' }],
      ['running1', { id: 'running1', status: 'active' }],
    ])
    updates = []
    created = []
    aborted = []
    activated = []
    server = startAPIServer(
      { host: '127.0.0.1', port: 0 },
      {
        agentFactory: (id) => stubAgent(id),
        agents,
        taskStore: taskStore as unknown as APIDeps['taskStore'],
        taskRunner: taskRunner as unknown as APIDeps['taskRunner'],
      },
    )
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
  })

  test('POST /tasks stores deliverables and returns them', async () => {
    const res = await fetch(`${base}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ name: 'r', prompt: 'p', deliverables: ['~/work/reviews/r.md'] }),
    })
    expect(res.status).toBe(200)
    expect(created[0]?.deliverables).toEqual(['~/work/reviews/r.md'])
    const body = (await res.json()) as { deliverables: string[] | null }
    expect(body.deliverables).toEqual(['~/work/reviews/r.md'])
  })

  test('POST /tasks rejects deliverables that are not a list of paths', async () => {
    for (const deliverables of ['r.md', [''], [3]]) {
      const res = await fetch(`${base}/tasks`, {
        method: 'POST',
        body: JSON.stringify({ name: 'r', prompt: 'p', deliverables }),
      })
      expect(res.status).toBe(400)
    }
    expect(created).toHaveLength(0)
  })

  test('POST /tasks/:id/pause pauses the task', async () => {
    const res = await fetch(`${base}/tasks/t1/pause`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tasks.get('t1')?.status).toBe('paused')
  })

  test('POST /tasks/:id/resume reactivates and clears failures', async () => {
    tasks.set('t1', { id: 't1', status: 'paused' })
    const res = await fetch(`${base}/tasks/t1/resume`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(tasks.get('t1')?.status).toBe('active')
    expect(updates[0]?.changes.consecutiveFailures).toBe(0)
    expect(activated).toContain('t1')
  })

  test('DELETE /tasks/:id removes the task', async () => {
    const res = await fetch(`${base}/tasks/t1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { aborted_running: boolean }
    expect(body.aborted_running).toBe(false)
    expect(tasks.has('t1')).toBe(false)
  })

  test('DELETE /tasks/:id aborts a running instance first', async () => {
    const res = await fetch(`${base}/tasks/running1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { aborted_running: boolean }
    expect(body.aborted_running).toBe(true)
    expect(aborted).toContain('running1')
    expect(tasks.has('running1')).toBe(false)
  })

  test('a chat reply on a parked task session resumes the task', async () => {
    tasks.set('t1', { id: 't1', status: 'awaiting' })
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'use the DX9 build', session_id: 'task:t1' }),
    })
    expect(res.status).toBe(200)
    expect(tasks.get('t1')?.status).toBe('active')
    const resume = updates.find((u) => u.changes.status === 'active')
    expect(resume?.changes.nextRunAt).toBeNumber()
    expect(resume?.reason).toContain('resuming')
  })

  test('a chat on an active task session does not touch the task', async () => {
    await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'just checking in', session_id: 'task:t1' }),
    })
    expect(updates).toHaveLength(0)
  })

  test('lifecycle routes 404 on unknown tasks', async () => {
    for (const [method, url] of [
      ['POST', `${base}/tasks/nope/pause`],
      ['POST', `${base}/tasks/nope/resume`],
      ['DELETE', `${base}/tasks/nope`],
    ] as const) {
      const res = await fetch(url, { method })
      expect(res.status).toBe(404)
    }
  })
})

describe('API bearer auth', () => {
  const agents = new Map<string, AgentLoop>()
  let server: ReturnType<typeof startAPIServer>
  let base = ''

  beforeEach(() => {
    agents.clear()
    server = startAPIServer(
      { host: '127.0.0.1', port: 0, bearerToken: 'secret' },
      { agentFactory: (id) => stubAgent(id), agents },
    )
    base = `http://127.0.0.1:${server.port}`
  })

  afterEach(() => {
    server.stop(true)
  })

  test('rejects request without auth', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(401)
  })

  test('rejects request with wrong token', async () => {
    const res = await fetch(`${base}/`, {
      headers: { authorization: 'Bearer wrong' },
    })
    expect(res.status).toBe(401)
  })

  test('accepts request with correct token', async () => {
    const res = await fetch(`${base}/`, {
      headers: { authorization: 'Bearer secret' },
    })
    expect(res.status).toBe(200)
  })
  test('a 401 under /v1 is in the OpenAI error shape its clients read', async () => {
    const res = await fetch(`${base}/v1/models`)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      error: { message: 'unauthorized', type: 'invalid_request_error' },
    })
  })
})

describe('GET /info api.features', () => {
  const base = { agentFactory: (id: string) => stubAgent(id), agents: new Map() }

  test('only the always-on features when nothing optional is wired', () => {
    expect(apiFeatures(base)).toEqual([
      'chat.stream',
      'sessions',
      'sessions.events',
      'sessions.events.follow',
      'sessions.events.resume',
      'peer',
      'pagination',
    ])
  })

  test('each optional feature appears once its dependencies are there', () => {
    const on = {} as never
    expect(
      apiFeatures({
        ...base,
        consoleInbox: on,
        replyBroker: on,
        taskStore: on,
        taskRunner: on,
        memory: on,
        statelessAgentFactory: on,
        push: on,
        pushStore: on,
      }),
    ).toEqual([
      'chat.stream',
      'sessions',
      'sessions.events',
      'sessions.events.follow',
      'sessions.events.resume',
      'asks',
      'tasks',
      'memory',
      'openai',
      'peer',
      'push',
      'pagination',
    ])
  })

  test('a task store without a runner is not tasks: creating one would 503', () => {
    expect(apiFeatures({ ...base, taskStore: {} as never })).not.toContain('tasks')
  })
})

describe('GET /info', () => {
  const info = async (config?: unknown): Promise<Record<string, unknown>> => {
    const deps = { agentFactory: (id: string) => stubAgent(id), agents: new Map(), config }
    const server = startAPIServer({ host: '127.0.0.1', port: 0 }, deps as APIDeps)
    try {
      return (await (await fetch(`http://127.0.0.1:${server.port}/info`)).json()) as Record<
        string,
        unknown
      >
    } finally {
      server.stop(true)
    }
  }
  // Just what /info reads; the rest of RuntimeConfig is irrelevant here.
  const cfg = (mcp?: unknown) => ({
    source: {},
    workspace: { path: '/w' },
    local: { model: 'm', endpoint: 'http://x' },
    tools: { exec: false },
    channels: {},
    thinking: { level: 'off' },
    peers: [],
    permissionSupervisor: { mode: 'off', defaultAction: 'deny' },
    ...(mcp ? { mcp } : {}),
  })

  test('names the MCP servers, never their commands, env or headers', async () => {
    // A client deciding whether an instance is safe to expose (Stage's "tools locked down")
    // cannot see MCP-provided tools in `tools`; the server names are the signal.
    const body = await info(
      cfg({
        servers: [
          { name: 'witchgrid', url: 'http://cp/mcp', headers: { authorization: 'Bearer s3cret' } },
          { name: 'wald', command: 'wald-mcp', env: { WALD_TOKEN: 's3cret' } },
        ],
      }),
    )
    expect(body.mcp).toEqual(['witchgrid', 'wald'])
    expect(JSON.stringify(body)).not.toContain('s3cret')
  })

  test('context_managed_by names a hosted operator, null when egirl manages the context', async () => {
    expect((await info({ ...cfg(), operator: { provider: 'claude' } })).context_managed_by).toBe(
      'claude',
    )
    expect((await info({ ...cfg(), operator: { provider: 'codex' } })).context_managed_by).toBe(
      'codex',
    )
    expect((await info({ ...cfg(), operator: { provider: 'local' } })).context_managed_by).toBe(
      null,
    )
    expect((await info(cfg())).context_managed_by).toBe(null)
  })

  test('an empty list without MCP servers or config', async () => {
    expect((await info(cfg())).mcp).toEqual([])
    expect((await info()).mcp).toEqual([])
  })
})

describe('API session cap', () => {
  const post = (base: string, message: string, session_id: string) =>
    fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, session_id }),
    })

  test('drops the least recently used idle session past max_sessions', async () => {
    const agents = new Map<string, AgentLoop>()
    const server = startAPIServer(
      { host: '127.0.0.1', port: 0, maxSessions: 2 },
      { agentFactory: (id) => stubAgent(id), agents },
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      await post(base, 'a', 'v:a')
      await post(base, 'b', 'v:b')
      await post(base, 'a again', 'v:a') // a is now the most recent
      await post(base, 'c', 'v:c')
      expect([...agents.keys()].sort()).toEqual(['v:a', 'v:c'])
    } finally {
      server.stop(true)
    }
  })

  test('never drops a session with a run in flight', async () => {
    resetSessionEvents()
    const agents = new Map<string, AgentLoop>()
    const server = startAPIServer(
      { host: '127.0.0.1', port: 0, maxSessions: 1 },
      { agentFactory: (id) => stubAgent(id), agents },
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      await post(base, 'a', 'v:a')
      startRun('v:a', stubAgent('v:a'), 'working')
      await post(base, 'b', 'v:b')
      expect([...agents.keys()].sort()).toEqual(['v:a', 'v:b'])
      endRun('v:a', { t: 'error', v: 'done' })
      await post(base, 'c', 'v:c')
      expect([...agents.keys()]).toEqual(['v:c'])
    } finally {
      server.stop(true)
      resetSessionEvents()
    }
  })
})

describe('API /learn', () => {
  const learn = async (skillManage: boolean): Promise<string> => {
    const config = {
      tools: { skillManage },
      skills: { dirs: ['/tmp/egirl-learn-skills'] },
    } as unknown as RuntimeConfig
    const server = startAPIServer(
      { host: '127.0.0.1', port: 0 },
      { agentFactory: (id) => stubAgent(id), agents: new Map(), config },
    )
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '/learn how to deploy' }),
      })
      return ((await res.json()) as { content: string }).content
    } finally {
      server.stop(true)
    }
  }

  test('rewrites into a skill-authoring turn when skill_manage is on', async () => {
    expect(await learn(true)).not.toBe('echo: /learn how to deploy')
  })

  test('passes through as plain text when skill_manage is off', async () => {
    expect(await learn(false)).toBe('echo: /learn how to deploy')
  })
})
