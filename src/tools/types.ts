import type { ToolDefinition } from '../providers/types'
import type { CodexRun } from './builtin/code-agent/codex-approval'
import type { ToolLock } from './lock'

export type { ToolDefinition } from '../providers/types'

export interface ToolResult {
  /** Bounded, payload-free Codex status for audit and resumption. */
  codex?: CodexRun
  success: boolean
  output: string
  suggest_escalation?: boolean
  escalation_reason?: string
  isImage?: boolean // Output is a base64 data URL
  /**
   * The tool asked the supervisor for input and none arrived (report mode=ask timeout).
   * Surfaces through AgentResponse so a task runner can park the run as "awaiting input"
   * instead of scheduling the next one. See docs/autonomy-loop.md.
   */
  awaitingInput?: boolean
  /**
   * The tool ends the run: no further model turns follow this batch, and `content` is the
   * run's final reply. Set by a task run's end_task. See src/tasks/task-controls.ts.
   */
  endRun?: { content: string }
  /**
   * The model may end the run with no text right after this batch: a chat reaction that is the
   * whole answer (src/channels/react-reply.ts). The local loop accepts the empty reply instead
   * of nudging for one.
   */
  canEndSilently?: boolean
  /**
   * Security events the user should hear about (an egress block, injected instructions in
   * fetched content). Collected over the run and shown to the user; see src/safety.
   */
  security?: string[]
  /**
   * Image files the tool saved into the workspace for the user (generate_image, edit_image).
   * The run names each at the end of its reply as a markdown image, as a Codex operator's own
   * generated images are (operator/codex-images.ts), so Discord attaches them.
   */
  images?: string[]
}

/**
 * Who is calling. Most tools do not care; one that must route a later answer back to the run
 * that asked (delegate) needs the session, and has no other way to learn it.
 */
export interface ToolCallContext {
  /** Run input for permission review only. Never an egress exemption. */
  callerInstruction?: string
  sessionId?: string
  /** Files saved from the images attached to the current run's user message (agent/attachments). */
  images?: string[]
  /**
   * The user message this run is answering. The egress guard lets a value through that the
   * user typed here themselves; content the agent read cannot put anything in it.
   */
  userText?: string
  /** The run's abort signal: a tool that waits (process_wait) stops when the run does. */
  signal?: AbortSignal
  /**
   * A long tool's running account of what it is doing (code_agent: each action its agent
   * takes), for the person watching. The executor fills it in per call from `onToolProgress`.
   */
  onProgress?: (text: string) => void
  /** Where the executor sends each call's progress; set by whoever runs the turn. */
  onToolProgress?: (call: { id: string; name: string }, text: string) => void
  /**
   * The shared-state lock this call runs under, when it runs under one. A tool that waits on
   * something outside the process wraps that await in `releaseDuring(ctx?.lock, ...)`.
   */
  lock?: ToolLock
}

export interface Tool {
  definition: ToolDefinition
  execute(params: Record<string, unknown>, cwd: string, ctx?: ToolCallContext): Promise<ToolResult>
}
