import type {
  CodexEvents,
  connectCodex,
  RpcObject,
} from '../../src/tools/builtin/code-agent/codex-rpc'

export interface FakeCodexTurn {
  notify(method: string, params: RpcObject): void
  text(text: string, phase?: string | null): void
  complete(status?: string): void
  events: CodexEvents
}

export function fakeCodex(
  options: {
    play?: (turn: FakeCodexTurn) => void | Promise<void>
    reply?: (method: string, params: RpcObject) => RpcObject | Promise<RpcObject> | undefined
  } = {},
) {
  const sent: Array<{ method: string; params: RpcObject }> = []
  const connections: Array<{ cwd: string; args: string[] | undefined }> = []
  const closed: boolean[] = []
  const rejected: Array<string | number> = []
  const connect: typeof connectCodex = (cwd, events, _binary, args) => {
    connections.push({ cwd, args })
    const threadId = 'thread-' + connections.length
    const turnId = 'turn-1'
    const turn: FakeCodexTurn = {
      events,
      notify: (method, params) => events.notification(method, { threadId, turnId, ...params }),
      text(text, phase = 'final_answer') {
        turn.notify('item/completed', {
          item: { id: 'message', type: 'agentMessage', text, phase },
        })
      },
      complete(status = 'completed') {
        turn.notify('turn/completed', { turn: { id: turnId, status, error: null } })
      },
    }
    return {
      async request(method, params) {
        sent.push({ method, params })
        const reply = options.reply?.(method, params)
        if (reply !== undefined) return reply
        if (method === 'account/read') return { account: { type: 'chatgpt' } }
        if (method === 'config/read') return { config: { mcp_servers: { private_mcp: {} } } }
        if (method === 'thread/start') return { thread: { id: threadId } }
        if (method === 'turn/start') {
          turn.notify('turn/started', { turn: { id: turnId } })
          void Promise.resolve()
            .then(() => {
              if (options.play) return options.play(turn)
              turn.text('done')
              turn.complete()
            })
            .catch(events.failure)
          return { turn: { id: turnId } }
        }
        return {}
      },
      notify: (method, params) => void sent.push({ method, params }),
      respond: () => {
        throw new Error('Helper must never approve a server request')
      },
      reject: (id) => void rejected.push(id),
      async close(force) {
        closed.push(force)
        events.failure(new Error('closed'))
      },
    }
  }
  return { connect, sent, connections, closed, rejected }
}
