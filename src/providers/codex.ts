import { tmpdir } from 'node:os'
import {
  CODEX_CAPABILITIES,
  codexAppServerArgs,
  codexThreadSettings,
  codexTurnParams,
} from '../operator/codex-protocol'
import {
  type CodexConnection,
  type CodexEvents,
  connectCodex,
  object,
  type RpcObject,
} from '../tools/builtin/code-agent/codex-rpc'
import { VERSION } from '../version'
import { toPrompt } from './prompt-format'
import type { ChatRequest, ChatResponse, LLMProvider } from './types'

const TIMEOUT_MS = 60_000

export interface CodexProviderOptions {
  /** Injectable transport, never the operator's live connection or session. */
  connect?: typeof connectCodex
  timeoutMs?: number
}

/**
 * One text-only subscription turn. No session map, workspace prompt, dynamic tools or images.
 * Sampling/token caps are not app-server fields; the deadline bounds the whole request.
 */
export function createCodexProvider(
  model: string,
  options: CodexProviderOptions = {},
): LLMProvider {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  if (!model.trim()) throw new Error('Codex helper requires a model')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > TIMEOUT_MS) {
    throw new Error('Codex helper timeout must be between 0 and 60000ms')
  }
  return {
    name: 'codex:' + model,
    chat: (req) => chat(model, req, options.connect ?? connectCodex, timeoutMs),
  }
}

async function chat(
  model: string,
  req: ChatRequest,
  connect: typeof connectCodex,
  timeoutMs: number,
): Promise<ChatResponse> {
  req.signal?.throwIfAborted()
  const { system, prompt } = toPrompt(req.messages)
  let connection: CodexConnection | undefined
  let threadId: string | undefined
  let turnId: string | undefined
  let stopped = false
  let completed = false
  let content = ''
  let usage = { input_tokens: 0, output_tokens: 0 }
  let rejectFailure: (error: Error) => void = () => {}
  let resolveCompletion: () => void = () => {}
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject
  })
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  const fail = (error: Error): void => {
    if (stopped) return
    stopped = true
    rejectFailure(error)
  }
  const abort = (): void => fail(new Error('Codex helper aborted'))
  const timer = setTimeout(() => fail(new Error('Codex helper timed out')), timeoutMs)
  req.signal?.addEventListener('abort', abort, { once: true })

  const events: CodexEvents = {
    failure: fail,
    async request(id, method) {
      if (stopped) return
      try {
        connection?.reject(id, 'Codex helper has no capabilities: ' + method)
      } finally {
        fail(new Error('Codex helper received a forbidden server request: ' + method))
      }
    },
    notification(method, params) {
      if (stopped) return
      try {
        if (method === 'error') throw new Error('Codex helper reported an error')
        if (!threadId || params.threadId !== threadId) return
        if (method === 'turn/started') {
          const id = requiredId(object(params.turn).id)
          if (turnId && turnId !== id) throw new Error('Codex helper turn mismatch')
          turnId = id
          return
        }
        if (params.turnId !== undefined && params.turnId !== turnId) {
          throw new Error('Codex helper turn mismatch')
        }
        if (method === 'item/started' || method === 'item/completed') {
          const item = object(params.item)
          if (!['userMessage', 'agentMessage', 'reasoning'].includes(String(item.type))) {
            throw new Error('Codex helper received a non-text item')
          }
          if (method === 'item/completed' && item.type === 'agentMessage') {
            if (typeof item.text !== 'string') throw new Error('Malformed Codex helper text')
            if (item.phase === null || item.phase === undefined || item.phase === 'final_answer') {
              content = item.text
            } else if (item.phase !== 'commentary') {
              throw new Error('Malformed Codex helper message phase')
            }
          }
        }
        if (method === 'thread/tokenUsage/updated') {
          const last = object(object(params.tokenUsage).last)
          usage = {
            input_tokens: tokenCount(last.inputTokens),
            output_tokens: tokenCount(last.outputTokens),
          }
        }
        if (method === 'turn/completed') {
          const turn = object(params.turn)
          if (!turnId || requiredId(turn.id) !== turnId) {
            throw new Error('Codex helper turn mismatch')
          }
          if (turn.status !== 'completed' || turn.error != null) {
            throw new Error('Codex helper turn did not complete successfully')
          }
          if (!content.trim()) throw new Error('Codex helper returned no final text')
          completed = true
          resolveCompletion()
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }

  async function request(method: string, params: RpcObject): Promise<RpcObject> {
    if (stopped || !connection) throw new Error('Codex helper stopped')
    const result = await connection.request(method, params)
    if (stopped) throw new Error('Codex helper stopped')
    return result
  }

  async function run(): Promise<ChatResponse> {
    // Keep CODEX_HOME for subscription auth, but start outside the operator workspace.
    const cwd = tmpdir()
    connection = connect(cwd, events, undefined, [
      ...codexAppServerArgs(),
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'model_provider="openai"',
    ])
    await request('initialize', {
      clientInfo: { name: 'egirl-helper', title: null, version: VERSION },
      capabilities: CODEX_CAPABILITIES,
    })
    connection.notify('initialized', {})
    const account = await request('account/read', { refreshToken: false })
    if (object(account.account).type !== 'chatgpt') {
      throw new Error('Codex helper requires codex login with a ChatGPT subscription')
    }
    const read = await request('config/read', { cwd })
    if (!read.config || typeof read.config !== 'object' || Array.isArray(read.config)) {
      throw new Error('Codex helper received malformed config')
    }
    const servers = object(read.config).mcp_servers
    if (servers != null && (typeof servers !== 'object' || Array.isArray(servers))) {
      throw new Error('Codex helper received malformed MCP config')
    }
    const thread = await request('thread/start', {
      ...codexThreadSettings({
        cwd,
        model,
        instructions: system || 'Complete the supplied text request. You have no tools.',
        machineConfig: object(read.config),
      }),
      modelProvider: 'openai',
      developerInstructions: '',
      dynamicTools: [],
      environments: [],
      ephemeral: true,
    })
    threadId = requiredId(object(thread.thread).id)
    const started = await request(
      'turn/start',
      codexTurnParams({
        threadId,
        text: prompt,
        thinking: req.thinking?.level ?? 'low',
      }),
    )
    const id = requiredId(object(started.turn).id)
    if (turnId && turnId !== id) throw new Error('Codex helper turn mismatch')
    turnId = id
    await completion
    return { content, usage, model, finish_reason: 'stop' }
  }

  let response: ChatResponse
  try {
    response = await Promise.race([run(), failure])
  } finally {
    stopped = true
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', abort)
    if (connection) {
      if (!completed && threadId && turnId) {
        // Do not await acknowledgement: a wedged server must still be reaped.
        try {
          void connection.request('turn/interrupt', { threadId, turnId }).catch(() => {})
        } catch {
          // A dead transport still needs closing.
        }
      }
      await connection.close(true)
    }
  }
  req.onToken?.(response.content)
  return response
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Codex helper returned no id')
  return value
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Codex helper returned malformed token usage')
  }
  return value
}
