import * as acp from '@agentclientprotocol/sdk'
import { existsSync } from 'fs'
import type { AgentContext } from '../agent/context'
import type { ContextStatus } from '../agent/status'
import type { AgentLoopOptions, AgentResponse } from '../agent/types'
import type { RuntimeConfig } from '../config'
import type { ThinkingConfig } from '../providers/types'
import { type AcpConnect, spawnAcpAgent } from '../tools/builtin/code-agent/acp-process'
import {
  ANTIGRAVITY_AUTH_METHOD,
  antigravityCommand,
  antigravityEnv,
  antigravityHome,
  ensureAntigravityProfile,
  selectModel,
  signInUrl,
} from '../tools/builtin/code-agent/antigravity'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { VERSION } from '../version'
import { startEgirlMcpHttpServer, WAIT_TOOL_NAME } from './antigravity-mcp'
import { MCP_SERVER_NAME } from './claude-tools'
import { HostedSession, type HostedSessionDeps } from './hosted'
import { emptyOutcome, type HarnessOutcome, type HarnessTurn } from './hosted-types'
import { describeModel } from './model-info'
import type { SessionMap } from './session-map'
import type { ModelInfo, Operator } from './types'

/**
 * Antigravity as the operator: Google's official Antigravity ACP server (`agy_acp_server`) on
 * the user's own Google sign-in, driven over standard ACP JSON-RPC with egirl's tools attached
 * as an ephemeral loopback MCP server.
 *
 * Same contract as ClaudeOperator and CodexOperator: HostedSession owns the workspace persona,
 * recall, extraction, conversation mirror, mutex, and tool executor; this file only drives one
 * ACP turn. egirl never touches Google OAuth tokens (`egirl antigravity login` handles sign-in).
 */

export interface AntigravityOperatorDeps extends HostedSessionDeps {
  sessions: SessionMap
  /** Start a new ACP session rather than resume the stored one (a clean task run). */
  isFresh?: boolean
  /** Spawns agy_acp_server; tests hand in a fake transport. */
  connect?: AcpConnect
  /** Override per-request MCP long-poll slice (ms); tests set this small. */
  mcpCallSliceMs?: number
}

/** Gemini models offer ~1M context; used for /context until the server reports its own. */
const ANTIGRAVITY_CONTEXT_TOKENS = 1_000_000

const ALLOW_KINDS: acp.PermissionOptionKind[] = ['allow_once', 'allow_always']
const REJECT_KINDS: acp.PermissionOptionKind[] = ['reject_once', 'reject_always']

function pickOption(
  options: acp.PermissionOption[],
  kinds: acp.PermissionOptionKind[],
): string | undefined {
  for (const kind of kinds) {
    const match = options.find((o) => o.kind === kind)
    if (match) return match.optionId
  }
  return undefined
}

/** Whether a permission request is for one of egirl's own MCP tools (already gated by ToolExecutor). */
export function isEgirlMcpPermission(
  request: acp.RequestPermissionRequest,
  egirlToolNames?: ReadonlySet<string>,
): boolean {
  const title = (request.toolCall.title ?? '').toLowerCase()
  const id = request.toolCall.toolCallId.toLowerCase()
  if (
    title.startsWith(`${MCP_SERVER_NAME}_`) ||
    title.includes(`mcp__${MCP_SERVER_NAME}__`) ||
    title.includes(`mcp_${MCP_SERVER_NAME}_`) ||
    title.includes(`${MCP_SERVER_NAME}/`) ||
    title.includes(`${MCP_SERVER_NAME}:`) ||
    id.includes(`mcp__${MCP_SERVER_NAME}__`) ||
    id.includes(`mcp_${MCP_SERVER_NAME}_`) ||
    id.includes(`${MCP_SERVER_NAME}/`)
  ) {
    return true
  }
  // Some ACP servers set title to the bare MCP tool name (e.g. "read_file" or "Call read_file").
  if (egirlToolNames) {
    const trimmed = title.trim()
    if (egirlToolNames.has(trimmed)) return true
  }
  return false
}

export class AntigravityOperator implements Operator {
  private session: HostedSession
  private config: RuntimeConfig
  private sessions: SessionMap
  private connect: AcpConnect
  private mcpCallSliceMs: number | undefined

  constructor(deps: AntigravityOperatorDeps) {
    this.config = deps.config
    this.sessions = deps.sessions
    this.connect = deps.connect ?? spawnAcpAgent
    this.mcpCallSliceMs = deps.mcpCallSliceMs
    this.session = new HostedSession(deps, this, 'antigravity', ANTIGRAVITY_CONTEXT_TOKENS)
    if (deps.isFresh) this.sessions.delete(deps.sessionId)
  }

  run(message: string, options: AgentLoopOptions = {}): Promise<AgentResponse> {
    return this.session.run(message, options, (turn) => this.drive(turn))
  }

  interrupt(): boolean {
    return this.session.interrupt()
  }

  inject(_message: string): boolean {
    // ACP has no mid-turn steer RPC; the caller queues the message for the next turn.
    return false
  }

  isRunning(): boolean {
    return this.session.isRunning()
  }

  setThinking(level: ThinkingConfig['level'] | undefined): void {
    this.session.setThinking(level)
  }

  getThinking(): { level: ThinkingConfig['level']; source: 'session' | 'config' } {
    return this.session.getThinking()
  }

  getContext(): AgentContext {
    return this.session.getContext()
  }

  describeModel(): ModelInfo {
    return describeModel(this.config)
  }

  contextStatus(): Promise<ContextStatus> {
    return this.session.contextStatus()
  }

  clearContext(): void {
    this.sessions.delete(this.session.sessionId)
    this.session.clear()
  }

  resetSession(): void {
    this.sessions.delete(this.session.sessionId)
    this.session.reset()
  }

  private resolvePaths(): { binary?: string; home: string } {
    const op = this.config.operator
    const cc = this.config.channels.codeAgent
    return {
      binary: op?.antigravityPath ?? cc?.antigravityPath,
      home: antigravityHome({ antigravityHome: op?.antigravityHome ?? cc?.antigravityHome }),
    }
  }

  private async drive(turn: HarnessTurn): Promise<HarnessOutcome> {
    const outcome = emptyOutcome()
    const { binary, home } = this.resolvePaths()
    if (!binary) {
      outcome.error =
        'Antigravity operator failed to start: set antigravity_path in [operator] or [channels.code_agent]'
      return outcome
    }
    if (this.connect === spawnAcpAgent && !existsSync(binary)) {
      outcome.error = `Antigravity operator failed to start: ${binary} does not exist`
      return outcome
    }
    ensureAntigravityProfile(home)

    const cwd = this.session.getContext().workspaceDir
    const mcp = startEgirlMcpHttpServer(
      turn.tools,
      turn.callTool,
      this.mcpCallSliceMs !== undefined ? { callSliceMs: this.mcpCallSliceMs } : undefined,
    )
    let fatal: string | undefined
    let heard = ''
    let transport: ReturnType<AcpConnect> | undefined

    try {
      transport = this.connect(antigravityCommand(binary), cwd, {
        env: antigravityEnv(binary, home, true),
        posixPipes: true,
        onText: (chunk) => {
          if (fatal) return
          heard = (heard + chunk).slice(-16_000)
          if (signInUrl(heard)) {
            fatal =
              'Antigravity is not signed in (not authenticated, or its Google session expired). ' +
              'Run `egirl antigravity login` on this machine, then retry.'
            void transport?.close(true)
          }
        },
      })

      const egirlToolNames = new Set([
        ...turn.tools.map((t) => t.name.toLowerCase()),
        WAIT_TOOL_NAME,
      ])
      let acpSessionId: string | undefined
      const app = acp
        .client({ name: 'egirl' })
        .onNotification('session/update', ({ params }) => {
          if (params.sessionId !== acpSessionId) return
          const update = params.update
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            outcome.content += update.content.text
            outcome.sawAssistant = true
            turn.events.onToken?.(update.content.text)
          } else if (
            update.sessionUpdate === 'agent_thought_chunk' &&
            update.content.type === 'text'
          ) {
            outcome.thinking += update.content.text
            turn.events.onThinkingToken?.(update.content.text)
          } else if (update.sessionUpdate === 'tool_call') {
            outcome.turns++
          }
        })
        .onRequest('session/request_permission', async ({ params }) => {
          if (turn.controller.signal.aborted) return { outcome: { outcome: 'cancelled' } }
          // Questions (`interaction_*`) and Antigravity's built-in tools are refused so the
          // operator acts only through egirl's own MCP tools and safety layer.
          const allow =
            !params.toolCall.toolCallId.startsWith('interaction_') &&
            isEgirlMcpPermission(params, egirlToolNames)
          log.debug(
            'operator',
            `Antigravity permission ${allow ? 'allow' : 'reject'}: id=${params.toolCall.toolCallId} title=${params.toolCall.title ?? ''}`,
          )
          const optionId = pickOption(params.options, allow ? ALLOW_KINDS : REJECT_KINDS)
          return optionId
            ? { outcome: { outcome: 'selected', optionId } }
            : { outcome: { outcome: 'cancelled' } }
        })

      await app.connectWith(transport.stream, async (cx) => {
        const init = await cx.request('initialize', {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'egirl', version: VERSION },
        })
        await cx.request('authenticate', { methodId: ANTIGRAVITY_AUTH_METHOD })

        const egirlSessionId = this.session.sessionId
        const storedId = this.sessions.get(egirlSessionId)
        let isNewSession = true
        let sessionResp: acp.NewSessionResponse | undefined

        if (storedId && init.agentCapabilities?.loadSession) {
          try {
            await cx.request('session/load', {
              sessionId: storedId,
              cwd,
              mcpServers: [mcp.server],
            })
            acpSessionId = storedId
            isNewSession = false
          } catch (err) {
            log.warn(
              'operator',
              `Antigravity session ${storedId} failed to load (${errorMessage(err)}); starting fresh`,
            )
            this.sessions.delete(egirlSessionId)
          }
        }

        if (isNewSession) {
          sessionResp = await cx.request('session/new', { cwd, mcpServers: [mcp.server] })
          acpSessionId = sessionResp.sessionId
          this.sessions.set(egirlSessionId, acpSessionId)
          if (this.config.operator?.model) {
            await selectModel(cx, sessionResp, this.config.operator.model)
          }
        }

        const onAbort = (): void => {
          if (acpSessionId) {
            cx.notify('session/cancel', { sessionId: acpSessionId }).catch(() => {})
          }
        }
        turn.controller.signal.addEventListener('abort', onAbort, { once: true })

        try {
          const promptText = isNewSession
            ? `${this.session.getContext().systemPrompt}\n\n---\n\n${turn.body}`
            : turn.body
          await cx.request('session/prompt', {
            sessionId: acpSessionId as string,
            prompt: [{ type: 'text', text: promptText }],
          })
          if (outcome.turns === 0 && outcome.sawAssistant) outcome.turns = 1
        } finally {
          turn.controller.signal.removeEventListener('abort', onAbort)
        }
      })
    } catch (err) {
      if (!turn.controller.signal.aborted) {
        outcome.error = fatal ?? errorMessage(err)
      }
    } finally {
      await transport?.close(false).catch(() => {})
      await mcp.close().catch(() => {})
    }

    if (fatal && !outcome.error) outcome.error = fatal
    return outcome
  }
}
