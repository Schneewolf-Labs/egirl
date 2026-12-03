import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { ButtonRow } from './discord-buttons'
import type { ReplyPayload } from './discord-reply'
import type { ThreadOutcome } from './thread-reply'

/**
 * Discord threads for one turn (the `thread` tool, thread-reply.ts): start a public thread off the
 * message being answered and, from then on, send the rest of the turn there. A thread she started
 * belongs to the conversation of its parent channel: follow-ups there continue the parent's
 * session, and an answer typed there reaches an ask parked on the parent.
 */

/** Discord's channel type numbers (discord.js ChannelType); discord.js is loaded only at start. */
const GUILD_TEXT = 0
const GUILD_ANNOUNCEMENT = 5
const THREAD_TYPES = new Set([10, 11, 12]) // announcement, public, private thread

/** Discord's cap on a thread name. */
export const THREAD_NAME_MAX = 100

/** What a turn posts: a reply piece, or a status line with its Stop button. */
export type ThreadPayload = string | ReplyPayload | { content: string; components: ButtonRow[] }

/** Where the rest of a moved turn goes: the bits of a discord.js thread channel it uses. */
export interface ThreadChannelLike {
  id: string
  name?: string
  /** Who started the thread; only one she started continues her conversation (ownThreadParent). */
  ownerId?: string | null
  send(payload: ThreadPayload): Promise<{
    edit(payload: string | { content: string; components: ButtonRow[] }): Promise<unknown>
    delete(): Promise<unknown>
    pin(reason?: string): Promise<unknown>
  }>
  sendTyping(): Promise<unknown>
}

/** The slice of a discord.js Message a thread is started from. */
export interface ThreadableMessage {
  guild: unknown
  channel: { id: string; type: number }
  thread?: ThreadChannelLike | null
  startThread?(options: { name: string; reason?: string }): Promise<ThreadChannelLike>
}

/** The slice of a discord.js channel that says whether it is a thread she started, and off what. */
export interface MaybeThread {
  type: number
  ownerId?: string | null
  parentId?: string | null
}

/** One line, trimmed, at most THREAD_NAME_MAX characters. */
export function threadName(name: string): string {
  const flat = name.replace(/\s+/g, ' ').trim()
  return flat.length > THREAD_NAME_MAX ? `${flat.slice(0, THREAD_NAME_MAX - 1)}…` : flat
}

/** A guild text or announcement channel message: not a DM, not a message already in a thread. */
export function canStartThread(message: ThreadableMessage): boolean {
  const type = message.channel.type
  return (
    Boolean(message.guild) &&
    (type === GUILD_TEXT || type === GUILD_ANNOUNCEMENT) &&
    typeof message.startThread === 'function'
  )
}

/** The parent channel id when `channel` is a thread started by `botId`, else undefined. */
export function ownThreadParent(
  channel: MaybeThread,
  botId: string | undefined,
): string | undefined {
  if (!botId || !THREAD_TYPES.has(channel.type)) return undefined
  if (channel.ownerId !== botId || !channel.parentId) return undefined
  return channel.parentId
}

/** Why a thread could not be started, for the model. Codes: Discord's JSON error codes. */
function describeFailure(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 50013) {
    // Missing Permissions: the bot can see the channel but may not do this here.
    return 'missing permission to start a thread here (Discord 50013 Missing Permissions; it needs Create Public Threads in this channel)'
  }
  if (code === 50001) {
    // Missing Access: the bot cannot reach the channel or message at all.
    return 'no access to this channel or message (Discord 50001 Missing Access)'
  }
  return `starting the thread failed (${errorMessage(error)})`
}

export interface TurnThread {
  /** Surface.thread: start the thread (once; later calls return the same one). Never throws. */
  start(name: string): Promise<ThreadOutcome>
  /** The thread the turn moved to, or undefined while it is still in the channel. */
  moved(): ThreadChannelLike | undefined
}

/** Refusal when the message already has a thread that `botId` did not start. */
const NOT_HERS =
  'this message already has a thread someone else started, and follow-ups there would not continue this conversation'

/**
 * Thread state for one turn answering `message`. `onStart` runs once the turn has moved. `botId`
 * is her own user id: a thread already off the message is only reused when she started it.
 */
export function turnThread(
  message: ThreadableMessage,
  botId: string | undefined,
  onStart: (thread: ThreadChannelLike) => void,
): TurnThread {
  let thread: ThreadChannelLike | undefined
  let movedName = ''

  const start = async (name: string): Promise<ThreadOutcome> => {
    if (thread) return { isMoved: true, name: movedName }
    const title = threadName(name)
    // Someone else's thread is its own session (resolveSessionKey): moving there would strand
    // the conversation, so refuse and keep the reply in the channel.
    if (message.thread && (!botId || message.thread.ownerId !== botId)) {
      return { isMoved: false, reason: NOT_HERS }
    }
    try {
      // A thread she already started off this message is the place to go; Discord allows one.
      const started =
        message.thread ?? (await message.startThread?.({ name: title, reason: 'moved the work' }))
      if (!started) return { isMoved: false, reason: 'threads are not available here' }
      thread = started
      movedName = started.name || title
      onStart(started)
      log.info('discord', `Turn in ${message.channel.id} moved to thread ${started.id}`)
      return { isMoved: true, name: movedName }
    } catch (error) {
      log.warn('discord', `Could not start a thread in ${message.channel.id}:`, error)
      return { isMoved: false, reason: describeFailure(error) }
    }
  }

  return { start, moved: () => thread }
}
