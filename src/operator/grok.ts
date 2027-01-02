import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import type { AgentContext } from '../agent/context'
import type { ContextStatus } from '../agent/status'
import type { AgentLoopOptions, AgentResponse } from '../agent/types'
import type { RuntimeConfig } from '../config'
import type { ThinkingConfig } from '../providers/types'
import {
  type AcpConnect,
  type AcpTransport,
  spawnAcpAgent,
} from '../tools/builtin/code-agent/acp-process'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { startEgirlMcpHttpServer } from './antigravity-mcp'
import {
  authenticateGrok,
  checkGrokModel,
  DEFAULT_GROK_MODEL,
  GrokPermissions,
  GrokProtocolError,
  initializeGrok,
  publicGrokStream,
} from './grok-protocol'
import { HostedSession, type HostedSessionDeps } from './hosted'
import { emptyOutcome, type HarnessOutcome, type HarnessTurn } from './hosted-types'
import { describeModel } from './model-info'
import type { SessionMap } from './session-map'
import type { ModelInfo, Operator } from './types'

/**
 * Grok Build as the operator: xAI's `grok` CLI driven over standard ACP stdio JSON-RPC on the
 * user's cached CLI login (`grok login`), with egirl's tools attached as an ephemeral loopback
 * MCP server and every native CLI tool denied.
 *
 * Same contract as CodexOperator and AntigravityOperator: HostedSession owns the workspace
 * persona, recall, extraction, conversation mirror, mutex, and tool executor; this file only
 * isolates the CLI profile and drives one ACP turn.
 */

export const GROK_SANDBOX = 'egirl'

/** Estimate for /context until ACP `usage_update` reports the real context window. */
const GROK_CONTEXT_TOKENS = 256_000

const STARTUP_TIMEOUT_MS = 30_000
const CANCEL_GRACE_MS = 250

const DENIED_NATIVE_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Delete',
  'Grep',
  'Task',
  'WebFetch',
  'WebSearch',
]

export interface GrokOperatorDeps extends HostedSessionDeps {
  sessions: SessionMap
  /** Start a new ACP session rather than resume the stored one (a clean task run). */
  isFresh?: boolean
  /** Spawns the `grok` ACP process; tests hand in a fake transport. */
  connect?: AcpConnect
  /** Override per-request MCP long-poll slice (ms); tests set this small. */
  mcpCallSliceMs?: number
  /** Override the directory containing the user's `auth.json` (defaults to `~/.grok`). */
  loginDir?: string
  /** Override startup handshake timeout (ms); tests set this small. */
  startupTimeoutMs?: number
}

/** Locate the `grok` CLI binary: explicit config, `~/.local/bin/grok`, then PATH. */
export function resolveGrokBinary(configured?: string): string {
  if (configured) return configured
  const exe = process.platform === 'win32' ? 'grok.exe' : 'grok'
  const localBin = join(homedir(), '.local', 'bin', exe)
  if (existsSync(localBin)) return localBin
  return Bun.which('grok') ?? localBin
}

/** Directory where `grok login` stores `auth.json`. */
export function resolveGrokLoginDir(): string {
  return join(homedir(), '.grok')
}

/** Isolated per-instance profile root for egirl's Grok config, sandbox policy, and ACP sessions. */
export function grokHome(config: Pick<RuntimeConfig, 'operator' | 'source'>): string {
  if (config.operator?.grokHome) return config.operator.grokHome
  const instance = (config.source.instance ?? 'default').replace(/[^\w.-]/g, '_')
  return join(homedir(), '.egirl', 'grok', instance)
}

export function grokCommand(binary: string, model: string): string[] {
  return [
    binary,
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
    model,
    'stdio',
  ]
}

/** Minimal child environment: never inherit API keys, proxies, or external IDE integrations. */
export function grokEnv(root: string, loginDir: string): Record<string, string> {
  const isWin = process.platform === 'win32'
  const env: Record<string, string> = {
    HOME: root,
    ...(isWin
      ? {
          USERPROFILE: root,
          ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
          ...(process.env.PATH && { PATH: process.env.PATH }),
        }
      : { PATH: '/usr/bin:/bin' }),
    GROK_HOME: join(root, '.grok'),
    GROK_AUTH_PATH: join(loginDir, 'auth.json'),
    GROK_DISABLE_API_KEY_AUTH: '1',
    GROK_DISABLE_AUTOUPDATER: '1',
    GROK_SANDBOX: GROK_SANDBOX,
    GROK_SANDBOX_AUTO_ALLOW_BASH: '0',
    GROK_MEMORY: '0',
    GROK_SUBAGENTS: '0',
    GROK_WEB_FETCH: '0',
    GROK_WRITE_FILE: '0',
    GROK_REMEMBER_TOOL_APPROVALS: '0',
    GROK_SHOW_THINKING_BLOCKS: '0',
    GROK_TELEMETRY_TRACE_UPLOAD: '0',
    RUST_LOG: 'off',
  }
  for (const source of ['CURSOR', 'CLAUDE']) {
    for (const feature of ['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS', 'SESSIONS']) {
      env[`GROK_${source}_${feature}_ENABLED`] = '0'
    }
  }
  env.GROK_CODEX_SESSIONS_ENABLED = '0'
  return env
}

export function grokConfigToml(model: string): string {
  const m = JSON.stringify(model)
  return `[auth]
disable_api_key_auth = true
[models]
default = ${m}
allowed_models = [${m}]
session_summary = ${m}
prompt_suggestion = ${m}
[permission]
ask = ["*"]
deny = ${JSON.stringify(DENIED_NATIVE_TOOLS)}
[auto_mode]
enabled = false
[session]
load_envrc = false
[features]
telemetry = false
remote_fetch = false
backend_tools = false
title_refresh = false
session_recap = false
session_search = false
plugin_refresh_on_open = false
image_gen = false
video_gen = false
cloud_agents = false
send_feedback_tool = false
[managed_mcps]
enabled = false
gateway_tools_enabled = false
[workflows]
enabled = false
[ui]
prompt_suggestions = false
[diagnostics]
crash_handler = false
error_reporting = false
[telemetry]
trace_upload = false
otel_enabled = false
`
}

export function grokSandboxToml(loginDir: string): string {
  // The CLI resolves read_only entries as directories, letting the sandbox read auth.json only.
  return `[profiles.${GROK_SANDBOX}]
extends = "strict"
read_only = ${JSON.stringify([loginDir])}
`
}

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path)) {
    try {
      if (readFileSync(path, 'utf8') === content) return
    } catch {
      // Rewrite below if unreadable or stale.
    }
  }
  writeFileSync(path, content, { mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(path, 0o600)
}

/**
 * Ensure the isolated Grok profile directory and config/sandbox files exist and match the
 * active model. The empty `work/` subdirectory is used as `cwd` so the CLI never discovers
 * workspace rules, hooks, or repo config outside egirl's MCP layer.
 */
export function ensureGrokProfile(
  root: string,
  loginDir: string,
  model: string,
): { cwd: string; configPath: string; sandboxPath: string } {
  const home = join(root, '.grok')
  const cwd = join(root, 'work')
  for (const dir of [root, home, cwd]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const configPath = join(home, 'config.toml')
  const sandboxPath = join(home, 'sandbox.toml')
  writeIfChanged(configPath, grokConfigToml(model))
  writeIfChanged(sandboxPath, grokSandboxToml(loginDir))
  return { cwd, configPath, sandboxPath }
}

export class GrokOperator implements Operator {
  private readonly session: HostedSession
  private readonly config: RuntimeConfig
  private readonly sessions: SessionMap
  private readonly connect: AcpConnect
  private readonly mcpCallSliceMs: number | undefined
  private readonly loginDir: string
  private readonly startupTimeoutMs: number
  private readonly model: string

  constructor(deps: GrokOperatorDeps) {
    this.config = deps.config
    this.sessions = deps.sessions
    this.connect = deps.connect ?? spawnAcpAgent
    this.mcpCallSliceMs = deps.mcpCallSliceMs
    this.loginDir = deps.loginDir ?? resolveGrokLoginDir()
    this.startupTimeoutMs = deps.startupTimeoutMs ?? STARTUP_TIMEOUT_MS
    this.model = deps.config.operator?.model?.trim() || DEFAULT_GROK_MODEL
    this.session = new HostedSession(deps, this, 'grok', GROK_CONTEXT_TOKENS, 'tool call')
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
    return { ...describeModel(this.config), model: this.model }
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

  private async drive(turn: HarnessTurn): Promise<HarnessOutcome> {
    const outcome = emptyOutcome()
    const { signal } = turn.controller
    if (signal.aborted) return outcome

    const binary = resolveGrokBinary(this.config.operator?.grokPath)
    const root = grokHome(this.config)
    let cwd = join(root, 'work')

    if (this.connect === spawnAcpAgent) {
      if (!existsSync(binary) && Bun.which(binary) === null) {
        outcome.error = `Grok Build operator failed to start: ${binary} not found (install grok CLI or set grok_path in [operator])`
        return outcome
      }
      try {
        cwd = ensureGrokProfile(root, this.loginDir, this.model).cwd
      } catch (err) {
        outcome.error = `Grok Build could not prepare isolated profile: ${errorMessage(err)}`
        return outcome
      }
    }

    let sessionId: string | undefined
    let permissions: GrokPermissions | undefined
    let transport: AcpTransport | undefined
    let connection: acp.ClientConnection | undefined
    let mcp: ReturnType<typeof startEgirlMcpHttpServer> | undefined
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    // Keep only the current step's text in `outcome.content` (matching CodexOperator and
    // ReplyStream's `onToolCallStart: endStep`), falling back to the last non-empty step
    // when a turn ends after tools without further assistant text.
    let stepContent = ''

    const stop = () => {
      permissions?.close()
      if (!connection) return
      if (!sessionId) {
        connection.close()
        return
      }
      if (cancelTimer) return
      // Closing synchronously can drop the outbound cancel. Bound the grace period
      // even when the peer never returns from session/prompt.
      cancelTimer = setTimeout(() => connection?.close(), CANCEL_GRACE_MS)
      void connection.agent.notify('session/cancel', { sessionId }).catch(() => connection?.close())
    }

    const app = acp
      .client({ name: 'egirl' })
      .onRequest(
        'session/request_permission',
        ({ params }) =>
          permissions?.request(params) ?? { outcome: { outcome: 'cancelled' as const } },
      )
      .onNotification('session/update', ({ params }) => {
        // `sessionId` is assigned only after session/load finishes, ignoring history replay.
        if (!sessionId || params.sessionId !== sessionId || signal.aborted || outcome.error) return
        const update = params.update
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          stepContent += update.content.text
          if (stepContent.trim()) outcome.content = stepContent
          outcome.sawAssistant = true
          turn.events.onToken?.(update.content.text)
        } else if (update.sessionUpdate === 'config_option_update') {
          try {
            checkGrokModel(update, this.model)
          } catch {
            outcome.error = `Grok Build switched away from model ${this.model} during the turn`
            stop()
          }
        } else if (update.sessionUpdate === 'usage_update') {
          outcome.contextTokens = update.used
          if (update.size > 0) outcome.contextWindow = update.size
        }
      })

    try {
      transport = this.connect(grokCommand(binary, this.model), cwd, {
        env: grokEnv(root, this.loginDir),
      })
    } catch (err) {
      if (!signal.aborted) {
        outcome.error = `Grok Build failed to start: ${errorMessage(err)}`
      }
      return outcome
    }

    try {
      connection = app.connect(publicGrokStream(transport.stream))
    } catch (err) {
      await transport.close(true).catch(() => {})
      outcome.error = `Grok Build connection failed: ${errorMessage(err)}`
      return outcome
    }

    const cx = connection.agent
    signal.addEventListener('abort', stop, { once: true })
    const startup = setTimeout(() => {
      outcome.error = 'Grok Build session setup timed out'
      stop()
    }, this.startupTimeoutMs)

    let stage = 'initialization'
    try {
      signal.throwIfAborted()
      const caps = await initializeGrok(cx, this.model)
      stage = 'cached_token authentication'
      signal.throwIfAborted()
      await authenticateGrok(cx, caps, this.model)
      signal.throwIfAborted()

      stage = 'loopback MCP setup'
      mcp = startEgirlMcpHttpServer(
        turn.tools,
        (name, args) => {
          stepContent = ''
          outcome.turns++
          turn.events.onToolCallStart?.([{ id: name, name, arguments: args }])
          return turn.callTool(name, args)
        },
        {
          authorize: (name, args) => permissions?.consume(name, args) === true,
          ...(this.mcpCallSliceMs !== undefined && { callSliceMs: this.mcpCallSliceMs }),
        },
      )

      const key = this.session.sessionId
      const stored = this.sessions.get(key)
      const setup: acp.NewSessionRequest = {
        cwd,
        _meta: { autoMode: false, yoloMode: false },
        mcpServers: [mcp.server],
      }

      let isNewSession = true
      if (stored && caps.load) {
        stage = 'session/load'
        try {
          const loaded = await cx.request('session/load', { ...setup, sessionId: stored })
          checkGrokModel(loaded, this.model)
          sessionId = stored
          isNewSession = false
        } catch (err) {
          if (signal.aborted) throw err
          log.warn(
            'operator',
            `Grok Build session ${stored} failed to load (${errorMessage(err)}); starting fresh`,
          )
          this.sessions.delete(key)
        }
      }

      if (isNewSession) {
        stage = 'session/new'
        const created = await cx.request('session/new', setup)
        checkGrokModel(created, this.model)
        sessionId = created.sessionId
      }

      signal.throwIfAborted()
      if (!sessionId) throw new GrokProtocolError('Missing Grok Build session ID')

      permissions = new GrokPermissions(
        sessionId,
        turn.tools.map((tool) => tool.name),
      )

      const promptText = isNewSession
        ? `${this.getContext().systemPrompt}\n\n---\n\n${turn.body}`
        : turn.body
      clearTimeout(startup)
      stage = 'session/prompt'
      const reply = await cx.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: promptText }],
      })

      if (signal.aborted || outcome.error) return outcome
      if (reply.stopReason === 'cancelled') {
        turn.controller.abort('grok_cancelled')
        return outcome
      }

      if (isNewSession) this.sessions.set(key, sessionId)
      if (outcome.turns === 0 && outcome.sawAssistant) outcome.turns = 1
      if (reply.stopReason === 'max_turn_requests') outcome.turnLimitReached = true
      if (reply.usage) {
        outcome.usage = {
          input_tokens: reply.usage.inputTokens,
          output_tokens: reply.usage.outputTokens,
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        outcome.error ??=
          err instanceof GrokProtocolError ? err.message : `Grok Build failed during ${stage}`
      }
    } finally {
      clearTimeout(startup)
      clearTimeout(cancelTimer)
      signal.removeEventListener('abort', stop)
      permissions?.close()
      connection.close()
      await Promise.all([
        mcp?.close().catch(() => {}),
        transport.close(signal.aborted || !!outcome.error).catch(() => {}),
      ])
    }

    return outcome
  }
}
