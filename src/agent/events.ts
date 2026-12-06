import type {
  ChatMessage,
  ChatResponse,
  PromptProgress,
  ThinkingConfig,
  ToolCall,
  ToolDefinition,
} from '../providers/types'
import type { ToolResult } from '../tools/types'
import { publish } from './session-events'
import type { BudgetLevel, BudgetStatus } from './token-budget'

/**
 * One round trip to the model, as the provider saw it: the fitted message array, the tool
 * definitions, the thinking config, and the raw response. This is the unit a training example
 * is cut from, so it is captured here rather than reconstructed from persisted history (which
 * drops ephemeral recovery turns and never records what fitting trimmed).
 */
export interface ModelTurn {
  messages: ChatMessage[]
  tools: ToolDefinition[]
  thinking?: ThinkingConfig
  response: ChatResponse
}

/**
 * The caller's handler, with the streaming events also published on the session bus. Only the
 * narration hooks are wrapped: the others (validation, before/after tool hooks) change the
 * loop's behaviour, and tool-runner picks its execution path by whether they are defined.
 * Tool completion is published by tool-runner itself, which holds the call and its result.
 */
export function publishingEvents(
  sessionId: string,
  caller: AgentEventHandler | undefined,
): AgentEventHandler {
  return {
    ...caller,
    onThinkingToken(token) {
      publish(sessionId, { t: 'reasoning', v: token })
      caller?.onThinkingToken?.(token)
    },
    onToken(token) {
      publish(sessionId, { t: 'token', v: token })
      caller?.onToken?.(token)
    },
    onModelActivity(activity) {
      if (activity.kind === 'tool_input') {
        const { name, chars, path } = activity
        publish(sessionId, { t: 'tool_input', v: { name, chars, ...(path && { path }) } })
      }
      caller?.onModelActivity?.(activity)
    },
    onToolCallStart(calls) {
      publish(sessionId, {
        t: 'tool',
        v: calls.map((c) => ({ name: c.name, args: JSON.stringify(c.arguments ?? {}) })),
      })
      caller?.onToolCallStart?.(calls)
    },
  }
}

/**
 * Result of post-response validation.
 * Return { valid: true } to accept the response,
 * or { valid: false, feedback } to reject and retry.
 */
export interface ValidationResult {
  valid: boolean
  /** Feedback injected as a user message when retrying */
  feedback?: string
}

/**
 * What the model is producing right now: `thinking` (reasoning that may only arrive in full at
 * the block's end), `tool_input` (the arguments of a tool call, `chars` of them so far, and its
 * `path` argument once that has streamed in full), `writing` (the reply).
 */
export type ModelActivity =
  | { kind: 'thinking' }
  | { kind: 'tool_input'; name: string; chars: number; path?: string }
  | { kind: 'writing' }

/**
 * Event handler for agent loop transparency.
 *
 * Channels implement this to display tool calls and stream
 * response tokens as they arrive.
 */
export interface AgentEventHandler {
  /** Called when the model emits thinking text alongside tool calls */
  onThinking?(text: string): void
  /**
   * Called for each streamed token of the model's reasoning, before any answer exists.
   *
   * Distinct from `onThinking`, which fires once with the completed block after generation
   * finishes. On a reasoning model most of a turn is spent here — measured 96% of output
   * tokens on one Qwen3.8 turn — so without this the interface has nothing to show for
   * minutes at a stretch and looks hung.
   */
  onThinkingToken?(token: string): void
  /**
   * Called when the run is held up before its first model call. `compacting`: the previous
   * turn's dropped messages are still being summarized, which on a big trim is minutes of
   * aux-model work that otherwise looks exactly like a model that is not answering. `waiting`
   * follows when that is over and the model call is next.
   */
  onPhase?(phase: 'compacting' | 'waiting'): void
  /** Called as the server works through the prompt, before the first token (prefill). */
  onPromptProgress?(progress: PromptProgress): void
  /**
   * The model is producing this right now: a thinking block whose text arrives all at once at
   * its end, or a long tool call being written, is otherwise silence. Claude reports all three
   * kinds and Codex its reasoning; the local loop reports only `tool_input` (throttled, from
   * the provider), since its tokens already say the rest.
   */
  onModelActivity?(activity: ModelActivity): void
  /** Called when tool calls are about to be executed */
  onToolCallStart?(calls: ToolCall[]): void
  /** A running tool says what it is doing now (code_agent: each action its agent takes). */
  onToolProgress?(callId: string, name: string, text: string): void
  /** Called after each tool finishes executing */
  onToolCallComplete?(callId: string, name: string, result: ToolResult): void
  /** Called for each streamed token of the response */
  onToken?(token: string): void
  /** Called when the full response is complete */
  onResponseComplete?(): void
  /** Called after every model round trip with exactly what was sent and what came back */
  onModelTurn?(turn: ModelTurn): void
  /** Called when an error occurs during agent processing */
  onError?(error: Error): void
  /** Called before a single tool is executed. Return false to skip execution */
  onBeforeToolExec?(call: ToolCall): boolean | Promise<boolean>
  /** Called after a single tool finishes executing */
  onAfterToolExec?(call: ToolCall, result: ToolResult): void
  /** Called when token budget utilization crosses a threshold (high or critical) */
  onTokenBudgetWarning?(level: BudgetLevel, status: BudgetStatus): void
  /**
   * Post-response validation hook. Called after the model produces a final text
   * response (no tool calls). Return { valid: false, feedback } to reject the
   * response and retry with the feedback injected as a user message.
   * Only retried once to prevent infinite loops.
   */
  onPostResponseValidation?(response: string): ValidationResult | Promise<ValidationResult>
}
