import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as acp from '@agentclientprotocol/sdk'
import {
  type AcpConnect,
  type AcpTransport,
  spawnAcpAgent,
} from '../tools/builtin/code-agent/acp-process'
import {
  ANTIGRAVITY_AUTH_METHOD,
  antigravityCommand,
  antigravityEnv,
  ensureAntigravityProfile,
  selectModel,
  signInUrl,
} from '../tools/builtin/code-agent/antigravity'
import { VERSION } from '../version'
import { toPrompt } from './prompt-format'
import type { ChatRequest, ChatResponse, LLMProvider } from './types'

const TIMEOUT_MS = 60_000
const REJECT_KINDS: acp.PermissionOptionKind[] = ['reject_once', 'reject_always']

export interface AntigravityProviderOptions {
  /** Path to the agy_acp_server binary. */
  binary: string
  /** Antigravity GEMINI_HOME directory holding the Google sign-in. */
  home: string
  /** Optional model override; when omitted, Antigravity uses the account default. */
  model?: string
  /** Injectable transport for tests. */
  connect?: AcpConnect
  timeoutMs?: number
}

/**
 * One text-only Antigravity turn for side work (memory extraction, permission supervisor,
 * compaction summaries). Starts outside the operator workspace in tmpdir(), rejects any
 * permission requests, and bounds the whole request by a timeout.
 */
export function createAntigravityProvider(options: AntigravityProviderOptions): LLMProvider {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const model = options.model?.trim() || undefined
  if (!options.binary.trim()) {
    throw new Error(
      'Antigravity helper requires antigravity_path in [operator] or [channels.code_agent]',
    )
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > TIMEOUT_MS) {
    throw new Error('Antigravity helper timeout must be between 0 and 60000ms')
  }
  return {
    name: model ? `antigravity:${model}` : 'antigravity',
    chat: (req) => chat(options.binary, options.home, model, req, options.connect, timeoutMs),
  }
}

function rejectOption(options: acp.PermissionOption[]): string | undefined {
  for (const kind of REJECT_KINDS) {
    const match = options.find((o) => o.kind === kind)
    if (match) return match.optionId
  }
  return undefined
}

async function chat(
  binary: string,
  home: string,
  model: string | undefined,
  req: ChatRequest,
  injectedConnect: AcpConnect | undefined,
  timeoutMs: number,
): Promise<ChatResponse> {
  req.signal?.throwIfAborted()
  if (!injectedConnect) {
    if (!existsSync(binary)) {
      throw new Error(`Antigravity helper failed to start: ${binary} does not exist`)
    }
    ensureAntigravityProfile(home)
  }

  const { system, prompt } = toPrompt(req.messages)
  const textPrompt = system
    ? `${system}\n\n${prompt}`
    : prompt || 'Complete the supplied text request. You have no tools.'

  const connect = injectedConnect ?? spawnAcpAgent
  let transport: AcpTransport | undefined
  let sessionId: string | undefined
  let cancelTurn: (() => void) | undefined
  let stopped = false
  let completed = false
  let content = ''
  let heard = ''
  let rejectFailure: (error: Error) => void = () => {}
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject
  })
  const fail = (error: Error): void => {
    if (stopped) return
    stopped = true
    rejectFailure(error)
  }
  const abort = (): void => fail(new Error('Antigravity helper aborted'))
  const timer = setTimeout(() => fail(new Error('Antigravity helper timed out')), timeoutMs)
  req.signal?.addEventListener('abort', abort, { once: true })

  async function run(): Promise<ChatResponse> {
    const cwd = tmpdir()
    transport = connect(antigravityCommand(binary), cwd, {
      env: antigravityEnv(binary, home, true),
      posixPipes: true,
      onText: (chunk) => {
        if (stopped) return
        heard = (heard + chunk).slice(-16_000)
        if (signInUrl(heard)) {
          fail(
            new Error(
              'Antigravity helper is not signed in. Run `egirl antigravity login` on this machine, then retry.',
            ),
          )
        }
      },
    })

    const app = acp
      .client({ name: 'egirl-helper' })
      .onNotification('session/update', ({ params }) => {
        if (stopped || params.sessionId !== sessionId) return
        const update = params.update
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          content += update.content.text
        }
      })
      .onRequest('session/request_permission', async ({ params }) => {
        const reject = rejectOption(params.options)
        return reject
          ? { outcome: { outcome: 'selected', optionId: reject } }
          : { outcome: { outcome: 'cancelled' } }
      })

    const response = await app.connectWith(transport.stream, async (cx) => {
      await cx.request('initialize', {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'egirl-helper', version: VERSION },
      })
      await cx.request('authenticate', { methodId: ANTIGRAVITY_AUTH_METHOD })
      const session = await cx.request('session/new', { cwd, mcpServers: [] })
      sessionId = session.sessionId
      if (model) await selectModel(cx, session, model)
      cancelTurn = () => {
        cx.notify('session/cancel', { sessionId: session.sessionId }).catch(() => {})
      }
      return cx.request('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: textPrompt }],
      })
    })

    if (response.stopReason !== 'end_turn') {
      throw new Error(`Antigravity helper stopped with ${response.stopReason}`)
    }
    if (!content.trim()) {
      throw new Error('Antigravity helper returned no text')
    }
    completed = true
    return {
      content,
      usage: { input_tokens: 0, output_tokens: 0 },
      model: model ?? 'antigravity',
      finish_reason: 'stop',
    }
  }

  let response: ChatResponse
  try {
    response = await Promise.race([run(), failure])
  } finally {
    stopped = true
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', abort)
    if (!completed) cancelTurn?.()
    if (transport) await transport.close(true)
  }
  req.onToken?.(response.content)
  return response
}
