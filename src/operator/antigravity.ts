import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as acp from '@agentclientprotocol/sdk'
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
import { GENERATED_IMAGES_DIR, generatedImagesNote, withGeneratedImages } from './codex-images'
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

const ANTIGRAVITY_IMAGE_TITLE_RE = /^(?:(?:run|running)\s+)?generate_image\??$/i
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

const ANTIGRAVITY_IMAGE_GENERATION_NOTE = `## Generated images

Your built-in \`generate_image\` tool is enabled (backed by Gemini / Nano Banana via your Antigravity sign-in; pass \`ImagePaths\` for image edits). Images you make with \`generate_image\` are copied by egirl to \`${GENERATED_IMAGES_DIR}/\` in your workspace and attached to your reply automatically. Don't copy them yourself; refer to them by that path.`

function isAntigravityImageTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && ANTIGRAVITY_IMAGE_TITLE_RE.test(title.trim())
}

/** Whether a permission request is for Antigravity's built-in Gemini `generate_image` tool. */
export function isAntigravityImagePermission(request: acp.RequestPermissionRequest): boolean {
  return (
    isAntigravityImageTitle(request.toolCall.title) ||
    request.toolCall.name?.trim().toLowerCase() === 'generate_image'
  )
}

function rawOutputImage(raw: unknown): { imagePath?: string; imageName?: string } {
  if (!raw || typeof raw !== 'object') return {}
  const o = raw as Record<string, unknown>
  return {
    ...(typeof o.imagePath === 'string' && o.imagePath && { imagePath: o.imagePath }),
    ...(typeof o.imageName === 'string' && o.imageName && { imageName: o.imageName }),
  }
}

function extFromMimeOrBytes(mimeType?: string, bytes?: Buffer): string {
  const mime = mimeType?.toLowerCase()
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg'
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/gif') return '.gif'
  if (mime === 'image/png') return '.png'
  if (bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return '.jpg'
    if (
      bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
      bytes.subarray(8, 12).toString('latin1') === 'WEBP'
    )
      return '.webp'
    if (bytes.subarray(0, 3).toString('latin1') === 'GIF') return '.gif'
  }
  return '.png'
}

function fileUriPath(uri: string | null | undefined): string | undefined {
  if (!uri || !uri.startsWith('file://')) return undefined
  try {
    return fileURLToPath(uri)
  } catch {
    return undefined
  }
}

/**
 * Save an image produced by Antigravity's built-in `generate_image` tool into
 * `<workspace>/images/`, reading the inline ACP image block or copying the artifact file.
 */
export function saveAntigravityGeneratedImage(
  update: acp.ToolCallUpdate,
  workspaceDir: string,
): string | undefined {
  const raw = rawOutputImage(update.rawOutput)
  let inlineData: string | undefined
  let mimeType: string | undefined
  let uriPath: string | undefined

  for (const item of update.content ?? []) {
    if (item.type === 'content' && item.content.type === 'image') {
      if (item.content.data) inlineData = item.content.data
      if (item.content.mimeType) mimeType = item.content.mimeType
      if (!uriPath) uriPath = fileUriPath(item.content.uri)
      break
    }
  }

  const sourcePath = raw.imagePath ?? uriPath
  const bytes = inlineData ? Buffer.from(inlineData, 'base64') : undefined
  if ((!bytes || bytes.byteLength === 0) && (!sourcePath || !existsSync(sourcePath))) {
    log.warn('operator', `Antigravity image ${update.toolCallId} came with no data and no file`)
    return undefined
  }

  const stem = sourcePath ? basename(sourcePath) : (raw.imageName ?? update.toolCallId)
  const clean = stem.replace(/[^\w.-]/g, '_')
  const name = IMAGE_EXT_RE.test(clean) ? clean : `${clean}${extFromMimeOrBytes(mimeType, bytes)}`
  const dir = join(workspaceDir, GENERATED_IMAGES_DIR)
  const dest = join(dir, name)
  try {
    mkdirSync(dir, { recursive: true })
    if (bytes && bytes.byteLength > 0) {
      writeFileSync(dest, bytes)
    } else if (sourcePath) {
      copyFileSync(sourcePath, dest)
    }
  } catch (error) {
    log.warn('operator', `Antigravity image ${update.toolCallId} not saved: ${errorMessage(error)}`)
    return undefined
  }
  log.info('operator', `Antigravity generated an image: ${dest}`)
  return dest
}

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
  /** Where last turn's built-in generated images were saved, to lead the next turn. */
  private imageNote: string | undefined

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
    this.imageNote = undefined
    this.session.clear()
  }

  resetSession(): void {
    this.sessions.delete(this.session.sessionId)
    this.imageNote = undefined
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

      const imageGenEnabled = Boolean(this.config.operator?.imageGeneration)
      const egirlToolNames = new Set([
        ...turn.tools.map((t) => t.name.toLowerCase()),
        WAIT_TOOL_NAME,
      ])
      const imageToolCallIds = new Set<string>()
      const savedImageToolCalls = new Set<string>()
      const generatedImages: string[] = []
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
            if (imageGenEnabled && isAntigravityImageTitle(update.title)) {
              imageToolCallIds.add(update.toolCallId)
            }
          } else if (update.sessionUpdate === 'tool_call_update' && imageGenEnabled) {
            if (isAntigravityImageTitle(update.title)) imageToolCallIds.add(update.toolCallId)
            const raw = rawOutputImage(update.rawOutput)
            const hasImagePayload =
              Boolean(raw.imagePath) ||
              (update.content ?? []).some(
                (item) => item.type === 'content' && item.content.type === 'image',
              )
            const isImageResult =
              imageToolCallIds.has(update.toolCallId) || Boolean(raw.imagePath && raw.imageName)
            if (
              update.status === 'completed' &&
              isImageResult &&
              hasImagePayload &&
              !savedImageToolCalls.has(update.toolCallId)
            ) {
              const saved = saveAntigravityGeneratedImage(update, cwd)
              if (saved) {
                savedImageToolCalls.add(update.toolCallId)
                generatedImages.push(saved)
              }
            }
          }
        })
        .onRequest('session/request_permission', async ({ params }) => {
          if (turn.controller.signal.aborted) return { outcome: { outcome: 'cancelled' } }
          // Questions (`interaction_*`) and Antigravity's built-in tools are refused so the
          // operator acts only through egirl's own MCP tools and safety layer, except built-in
          // `generate_image` when `[operator] image_generation = true` (or keyless Gemini).
          const isEgirl = isEgirlMcpPermission(params, egirlToolNames)
          const isImage = !isEgirl && imageGenEnabled && isAntigravityImagePermission(params)
          const allow =
            !params.toolCall.toolCallId.startsWith('interaction_') && (isEgirl || isImage)
          if (allow && isImage) imageToolCallIds.add(params.toolCall.toolCallId)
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
          const prevNote = !isNewSession ? this.imageNote : undefined
          this.imageNote = undefined
          const body = prevNote ? `${prevNote}\n\n${turn.body}` : turn.body
          const baseSystem = this.session.getContext().systemPrompt
          const systemPrompt = imageGenEnabled
            ? `${baseSystem}\n\n${ANTIGRAVITY_IMAGE_GENERATION_NOTE}`
            : baseSystem
          const promptText = isNewSession ? `${systemPrompt}\n\n---\n\n${body}` : body
          await cx.request('session/prompt', {
            sessionId: acpSessionId as string,
            prompt: [{ type: 'text', text: promptText }],
          })
          if (outcome.turns === 0 && outcome.sawAssistant) outcome.turns = 1
        } finally {
          turn.controller.signal.removeEventListener('abort', onAbort)
        }
      })

      if (generatedImages.length > 0) {
        outcome.content = withGeneratedImages(outcome.content, generatedImages)
        this.imageNote = generatedImagesNote(generatedImages)
      }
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
