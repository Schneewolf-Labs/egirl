import type { AgentEventHandler } from '../agent/events'
import type { ConfigDrift } from '../config/drift'
import { DRAINING_NOTICE } from '../halt/drain'
import { type HaltSwitch, haltedNotice } from '../halt/state'
import type { Operator } from '../operator/types'
import type { ReplyBroker } from '../report/broker'
import { type Caller, type CommandPermission, handleCommand } from '../session/commands'
import type { VerbosityStore } from '../session/verbosity'
import { DEFAULT_VERBOSITY } from '../session/verbosity'
import type { Skill } from '../skills/types'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { splitMessage } from './chunk'
import type { LiveTurns } from './live-turns'
import {
  buildThinkingBlock,
  buildToolCallPrefix,
  createNarration,
  type NarrationFormat,
} from './narration'
import { type PinSink, startPinReply } from './pin-reply'
import { startReactReply, UNANSWERED_QUESTION_NOTICE } from './react-reply'
import { startReplyStream } from './reply-stream'
import { type StatusSink, startStatusLine } from './status-line'
import { THREAD_TOOL_NAME, type ThreadOutcome, threadTool } from './thread-reply'

/**
 * The shared half of every chat channel: what happens between "a human said something" and
 * "she replied". A transport (Discord, XMPP, Telegram, Matrix) owns its connection, its
 * allow-lists and how to parse a message out of its wire format; everything after that is
 * the same turn on every surface and lives here -- slash commands, pending report asks, the
 * typing indicator, tool-call narration, running the agent, chunking the reply to the transport's
 * cap, and turning a crash into an error message instead of silence.
 *
 * This is plumbing, not a registry. Channels are still hardcoded and constructed by name in
 * serve.ts; a new transport implements Channel + OutboundChannel and describes its surface
 * to runTurn. Nothing here discovers, negotiates or routes.
 */

/**
 * Resolve an outbound target. Empty or "self" means the channel's default; without one there
 * is nowhere to send, which is logged rather than thrown -- a task report is best-effort.
 */
export function resolveTarget(
  channel: string,
  to: string,
  fallback: string | undefined,
  missing: string,
): string | undefined {
  if (to && to !== 'self') return to
  if (!fallback) {
    log.warn(channel, `send called without a target and ${missing}`)
    return undefined
  }
  return fallback
}

/** One conversation on one transport, as the spine needs to see it. */
export interface Surface {
  /** Channel name, for the broker key and logs ("xmpp", "telegram", ...). */
  channel: string
  /** Conversation identity on that channel: bare JID, chat ID, room ID, Discord channel ID. */
  target: string
  /** Hard cap on one outbound message for this transport. */
  maxLength: number
  /** How the tool-call narration is rendered on this surface. */
  format: NarrationFormat
  /** Send one already-chunked piece of text. */
  send(chunk: string): Promise<void>
  /** Typing indicator primitive; the spine handles cadence and cleanup. Cosmetic, may reject. */
  typing?: { refreshMs: number; set(on: boolean): Promise<void> }
  /**
   * Acknowledgement reactions on the triggering message — a cheap liveness cue that the message
   * was seen (`working`), handled (`done`), or failed (`failed`). Transport-agnostic: a surface
   * that cannot react (CLI, a chat without reactions) simply omits this. The spine drives the
   * phases; each call is cosmetic, may reject, and never fails a turn.
   */
  ack?: {
    working(): Promise<void>
    done(): Promise<void>
    failed(): Promise<void>
    /** The turn was answered with a reaction alone: take `working` down, put nothing up. */
    clear(): Promise<void>
  }
  /**
   * React to the triggering message with one emoji. Present: the turn offers the model a `react`
   * tool, and a turn that only reacted sends no text (react-reply.ts). May reject.
   */
  react?(emoji: string): Promise<void>
  /**
   * Start a thread off the triggering message and send the rest of the turn there. Present: the
   * turn offers the model a `thread` tool (thread-reply.ts). Never rejects: a failure is an outcome.
   */
  thread?(name: string): Promise<ThreadOutcome>
  /**
   * Pin messages in this conversation. Present: the turn offers the model a `pin` tool for the
   * message being answered or its own reply (pin-reply.ts). Each call may reject.
   */
  pin?: PinSink
  /**
   * A live status line for long turns (see status-line.ts): posted once the turn has run a few
   * seconds or used a tool, edited as she works, removed when the reply lands. Cosmetic.
   */
  status?: StatusSink
  /**
   * Deliver the turn's final reply itself, e.g. with long code blocks as files and a button for
   * the turn's tool calls (Discord). Absent: chunked through send(). Only the model's reply goes
   * here; command output and error messages always go through send().
   */
  reply?(text: string, turn: { toolLines: string[] }): Promise<void>
  /**
   * Send the reply a paragraph at a time while it is written (reply-stream.ts); what is left at
   * the end still goes through reply() or send(). Absent: the whole reply once the run ends. Off
   * when the conversation shows the tool-call or reasoning dump, which leads the reply.
   */
  stream?(paragraph: string): Promise<void>
}

/**
 * Run one inbound message through the agent and deliver the reply.
 *
 * A slash command is answered here and never reaches the model -- checked first, so it
 * cannot be swallowed as the answer to a pending ask. A pending report ask on this surface
 * consumes the message as its answer -- the human is replying to the agent's question, not
 * starting a new turn. Never throws: a failed turn is reported back on the same surface.
 */
export interface TurnScope {
  /** Skills that may declare commands; the channel passes what the agent was built with. */
  skills?: Skill[]
  /** Who is asking, for command permissions. Absent means the terminal, i.e. the owner. */
  caller?: Caller
  /** Who may run the session built-ins on this channel (see CommandScope). */
  builtinPermission?: CommandPermission
  /** Per-conversation display verbosity (tool-call lines, reasoning). Default when absent. */
  verbosity?: VerbosityStore
  /** Config files changed since startup, for /settings. */
  configDrift?: ConfigDrift
  /**
   * Register the run here so the transport can hand it messages that arrive mid-turn
   * (LiveTurns.interject) instead of queueing them. Absent: nothing can interject.
   */
  liveTurns?: LiveTurns
  /** Images attached to the message, as data: URLs (inbound-images.ts); passed to the run. */
  images?: string[]
  /**
   * Raw triggering message text for the question check in react-reply.ts, when `text` wraps it
   * in room context or transcript history. Defaults to `text`.
   */
  said?: string
  /** Team room multi-mention: allow reaction-only even if `said` asks a question. */
  allowQuestionReact?: boolean
  /**
   * The instance's halt switch (src/halt). While halted, commands still answer (/resume, /status)
   * but nothing reaches the model: an allowed caller is told it is halted, anyone else gets
   * silence.
   */
  halt?: HaltSwitch
}

export async function runTurn(
  agent: Operator,
  surface: Surface,
  text: string,
  broker?: ReplyBroker,
  scope: TurnScope = {},
): Promise<void> {
  const command = await handleCommand(text, {
    agent,
    skills: scope.skills,
    caller: scope.caller,
    builtinPermission: scope.builtinPermission,
    verbosity: scope.verbosity,
    configDrift: scope.configDrift,
    halt: scope.halt,
    surface: surface.channel,
  })
  if (command.handled && !command.turn) {
    await deliver(surface, command.message ?? 'ok').catch(() => {})
    return
  }
  const isPrincipal = !scope.caller || scope.caller.allowed || scope.caller.owner
  const halted = scope.halt?.state()
  if (halted?.halted) {
    log.info(surface.channel, `Halted: not running a turn for ${surface.target}`)
    if (isPrincipal) await deliver(surface, haltedNotice(halted)).catch(() => {})
    return
  }
  // What the person sent, before any expansion: whether it asks something (react-reply.ts).
  const said = scope.said ?? text
  // A custom command is the one that does reach the model: as the expanded turn.
  if (command.turn) text = command.turn
  else if (broker?.tryDeliver(surface.channel, surface.target, text)) return
  // Draining (src/halt/drain.ts): after the broker, so an answer to a running turn's ask still
  // reaches it and the turn can finish. A new turn is refused; chat cannot be replayed after the
  // restart, so the principal is told to send it again.
  if (scope.halt?.drain.isDraining()) {
    log.info(surface.channel, `Draining: not running a turn for ${surface.target}`)
    if (isPrincipal) await deliver(surface, DRAINING_NOTICE).catch(() => {})
    return
  }

  const verbosity = scope.verbosity?.get() ?? DEFAULT_VERBOSITY
  const stopTyping = keepTyping(surface)
  const status = surface.status ? startStatusLine(surface.status) : undefined
  const live = scope.liveTurns?.track(agent)
  await surface.ack?.working().catch(() => {})
  let stream: ReturnType<typeof startReplyStream> | undefined
  const reactions = surface.react
    ? startReactReply(surface.react, said, { allowQuestionReact: scope.allowQuestionReact })
    : undefined
  const pins = surface.pin ? startPinReply(surface.pin) : undefined
  const extraTools = new Map([...(reactions?.tools ?? []), ...(pins?.tools ?? [])])
  try {
    const { handler, state } = createNarration({ captureThinking: verbosity.thinking })
    const streamTo = verbosity.tools || verbosity.thinking ? undefined : surface.stream
    const sendStreamed = async (paragraph: string): Promise<void> => {
      await status?.lower()
      await streamTo?.(paragraph)
    }
    stream = streamTo
      ? startReplyStream({ send: pins?.stream(sendStreamed) ?? sendStreamed })
      : undefined
    const thread = surface.thread?.bind(surface)
    if (thread) {
      // What was streamed before the call is still the channel's: let it land there first.
      const start = async (name: string) => {
        await stream?.idle()
        return thread(name)
      }
      extraTools.set(THREAD_TOOL_NAME, threadTool(start))
    }
    const response = await agent.run(text, {
      events: mergeEvents([handler, status?.events, live?.events, stream?.events]),
      ...(command.isHarnessTurn && { isHarnessTurn: true }),
      ...(extraTools.size > 0 && { extraTools }),
      ...(scope.images?.length && { images: scope.images }),
    })
    live?.end()
    const reasoning = verbosity.thinking ? buildThinkingBlock(state.thinking, surface.format) : ''
    const tools = verbosity.tools ? buildToolCallPrefix(state, surface.format) : ''
    let content = stream ? await stream.finish(response.content) : response.content
    let isReactOnly = false
    let isUnansweredQuestion = false
    if (reactions && !response.aborted) {
      const settled = await reactions.settle(response.content, content)
      content = settled.text
      isReactOnly = settled.isReactOnly
      isUnansweredQuestion = settled.isUnansweredQuestion
    }
    const prefix = reasoning + tools
    // pin("reply") pins the reply's first message, so a reasoning/tool block that leads it goes
    // out as its own message first; otherwise the pin would land on that block. Only when a reply
    // pin was asked for: every other turn keeps the block and the reply in one message.
    const isPrefixApart =
      prefix !== '' &&
      content.trim() !== '' &&
      !isReactOnly &&
      !isUnansweredQuestion &&
      !response.aborted &&
      pins?.wantsReply() === true
    if (isPrefixApart) {
      if (surface.reply) await surface.reply(prefix, { toolLines: [] })
      else await deliver(surface, prefix)
    }
    const body = isPrefixApart ? content : prefix + content
    pins?.delivering()
    if (isReactOnly) {
      log.debug(surface.channel, 'Answered with a reaction alone')
    } else if (isUnansweredQuestion) {
      // A question answered by a reaction alone: say so rather than end the turn silently.
      log.warn(surface.channel, 'Reacted to a question without writing a reply')
      await deliver(surface, prefix + UNANSWERED_QUESTION_NOTICE)
    } else if (response.aborted && !response.content.trim()) {
      // Stopped by the human with nothing written: the stop itself was the answer.
      log.debug(surface.channel, 'Turn stopped before a reply')
    } else if (stream && !content.trim()) {
      log.debug(surface.channel, 'Reply already streamed in full')
    } else if (surface.reply) {
      await surface.reply(body, { toolLines: [...state.lines] })
    } else {
      await deliver(surface, body)
    }
    const hasReply = !isReactOnly && !isUnansweredQuestion && !response.aborted
    await pins?.settle(hasReply, stream?.replyStart())
    log.debug(surface.channel, `Responded via ${response.provider}`)
    // A reaction-only answer is its own acknowledgement; ✅ next to it would read as noise.
    if (isReactOnly) await surface.ack?.clear().catch(() => {})
    else if (isUnansweredQuestion) await surface.ack?.failed().catch(() => {})
    else await surface.ack?.done().catch(() => {})
  } catch (error) {
    const message = errorMessage(error)
    log.error(surface.channel, 'Error processing message:', error)
    await stream?.idle()
    await deliver(surface, `Error: ${message}`).catch(() => {})
    await surface.ack?.failed().catch(() => {})
  } finally {
    live?.end()
    await status?.finish()
    await stopTyping()
  }
}

/** The notification hooks a chat turn listens on; all return nothing, so fanning out is safe. */
const FANNED_HOOKS = [
  'onThinking',
  'onThinkingToken',
  'onPromptProgress',
  'onModelActivity',
  'onToolCallStart',
  'onToolCallComplete',
  'onToken',
  'onResponseComplete',
  'onModelTurn',
] as const

/** One handler that calls each of `handlers` in turn. Only hooks some handler defines are set. */
export function mergeEvents(handlers: Array<AgentEventHandler | undefined>): AgentEventHandler {
  const present = handlers.filter((h): h is AgentEventHandler => h !== undefined)
  const merged: Record<string, (...args: unknown[]) => void> = {}
  for (const hook of FANNED_HOOKS) {
    const fns = present
      .map((h) => h[hook] as ((...args: unknown[]) => void) | undefined)
      .filter((fn): fn is (...args: unknown[]) => void => fn !== undefined)
    if (fns.length === 0) continue
    merged[hook] = (...args) => {
      for (const fn of fns) fn(...args)
    }
  }
  return merged as AgentEventHandler
}

/** Send text to a surface in transport-sized pieces. */
export async function deliver(
  surface: Pick<Surface, 'send' | 'maxLength'>,
  text: string,
): Promise<void> {
  const body = text.trim() || '(empty response)'
  for (const chunk of splitMessage(body, surface.maxLength)) {
    await surface.send(chunk)
  }
}

/**
 * Show "is typing…" until the returned function is called. Clients expire the indicator on
 * their own schedule (Telegram ~5s, Discord ~10s, XMPP ~30s), so it is refreshed on the
 * surface's cadence. A missing indicator is never worth failing a turn over.
 */
function keepTyping(surface: Surface): () => Promise<void> {
  const typing = surface.typing
  if (!typing) return async () => {}
  const set = (on: boolean) => typing.set(on).catch(() => {})
  void set(true)
  const timer = setInterval(() => void set(true), typing.refreshMs)
  return async () => {
    clearInterval(timer)
    await set(false)
  }
}
