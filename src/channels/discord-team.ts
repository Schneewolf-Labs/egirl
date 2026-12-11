/**
 * Team rooms on Discord: a channel (and every thread under it) where several egirl instances,
 * each its own bot in its own process, talk to each other while their human watches. In a team
 * room another bot's message is read, not dropped, but she answers only an explicit @mention.
 * Everything here works from the channel's own history, not in-process state, since every bot
 * in the room is a separate process that may restart at any time.
 */
import type { Message } from 'discord.js'

/** Someone named by an `<@id>` mention in a message. */
export interface RoomMember {
  id: string
  name: string
  isBot: boolean
}

/** One message from a room's history, newest first when in a list. */
export interface RoomMessage {
  /** Discord message id, when available — used to locate the trigger and stitch its burst. */
  id?: string
  authorId: string
  authorName: string
  isBot: boolean
  content: string
  /** The users it mentions, so a bot named but not yet heard from is still in the roster. */
  mentions?: RoomMember[]
}

/** How many messages back a team turn looks, for the hop count and the transcript. */
export const ROOM_HISTORY_LIMIT = 50

/** How long to wait after a bot's chunk in a team room before running, reset on each new chunk. */
export const DEFAULT_TEAM_SETTLE_MS = 2_000
/** Cap on total burst settle time so a slow stream cannot delay a turn indefinitely. */
export const DEFAULT_TEAM_MAX_WAIT_MS = 15_000

/** At most this many lines of what was said since her last message go into a turn. */
const TRANSCRIPT_LIMIT = 30
/** Per-message cap for background transcript lines (matches Discord's single-message length). */
const LINE_LIMIT = 2_000
/** Higher cap for the triggering message/burst so multi-chunk bot replies stay intact. */
const TRIGGER_LIMIT = 12_000

/** Starts the one note posted when the hop limit stops the room; subtext, so it reads as meta. */
export const HOP_NOTE_PREFIX = '-# hop limit reached'

export function hopNote(maxBotHops: number): string {
  return `${HOP_NOTE_PREFIX} (${maxBotHops} bot turns in a row) — waiting for a human`
}

/**
 * Whether the text names this user with an explicit `<@id>` mention. In a team room only this
 * counts as addressing her: a reply to her message, @everyone or a role mention does not, or two
 * bots replying to each other would ping-pong until the hop limit.
 */
export function mentionsUser(content: string, userId: string): boolean {
  return content.includes(`<@${userId}>`) || content.includes(`<@!${userId}>`)
}

/** Meta lines (subtext notes, the hop note, live/stopped status lines) are not conversation. */
export function isTeamMeta(m: Pick<RoomMessage, 'content'>): boolean {
  return (
    m.content.startsWith('-# ') ||
    m.content.startsWith('working… ') ||
    m.content.startsWith('⏹️ Stopped by ')
  )
}

/**
 * Bot turns since the last message from a human who may talk to her, newest first. A turn is a
 * run of consecutive messages from one bot, so a reply streamed as several paragraphs is one hop,
 * not three. Meta lines (`-# ...`) are skipped so status or hop notes never split a run or add a
 * hop. A human off the allow-list does not reset the count: a stranger in the room cannot keep
 * the bots going.
 */
export function countBotHops(
  history: RoomMessage[],
  isHuman: (authorId: string) => boolean,
): number {
  let hops = 0
  let lastAuthor: string | undefined
  for (const m of history) {
    if (isTeamMeta(m)) continue
    if (!m.isBot) {
      if (isHuman(m.authorId)) break
      continue
    }
    if (m.authorId !== lastAuthor) hops++
    lastAuthor = m.authorId
  }
  return hops
}

/** Whether the hop note was already posted (by any bot) since the last human. */
export function hopNoteSince(
  history: RoomMessage[],
  isHuman: (authorId: string) => boolean,
): boolean {
  for (const m of history) {
    if (!m.isBot && isHuman(m.authorId)) return false
    if (m.isBot && m.content.startsWith(HOP_NOTE_PREFIX)) return true
  }
  return false
}

export interface PartitionedRoom {
  /** Messages older than `trigger`, newest first. */
  before: RoomMessage[]
  /** `trigger` stitched with any contiguous follow-up chunks from the same author. */
  trigger: RoomMessage
  /** Every message id absorbed into `trigger` (including `trigger.id` itself). */
  burstIds: string[]
  /** Messages posted after `trigger`'s burst by anyone else, oldest first. */
  after: RoomMessage[]
  /** Full newest-first timeline for hop counting and hop-note detection (no duplicate trigger). */
  timeline: RoomMessage[]
}

function mergeMentions(messages: RoomMessage[]): RoomMember[] | undefined {
  const seen = new Set<string>()
  const out: RoomMember[] = []
  for (const m of messages) {
    for (const member of m.mentions ?? []) {
      if (seen.has(member.id)) continue
      seen.add(member.id)
      out.push(member)
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Partition the latest channel tail (`recent`, newest first) around `trigger`.
 *
 * When a bot posts a multi-chunk reply (split over 2,000 chars or streamed paragraph by
 * paragraph), chunk 1 often carries the `<@id>` mention while chunks 2..N follow immediately
 * without repeating it. Locating `trigger.id` in the latest tail lets us stitch the author's
 * contiguous follow-up chunks into `trigger`, while also preserving anything another participant
 * said after the burst before our turn started.
 *
 * If `trigger.id` is absent from `recent` (e.g. a mock returning only messages before the
 * trigger, or a trigger older than `ROOM_HISTORY_LIMIT`), `recent` is treated as `before`.
 */
export function partitionRoomTimeline(
  trigger: RoomMessage,
  recent: RoomMessage[],
): PartitionedRoom {
  const idx = trigger.id ? recent.findIndex((m) => m.id === trigger.id) : -1
  if (idx === -1) {
    return {
      before: recent,
      trigger,
      burstIds: trigger.id ? [trigger.id] : [],
      after: [],
      timeline: [trigger, ...recent],
    }
  }

  const before = recent.slice(idx + 1)
  const newer = recent.slice(0, idx).reverse() // oldest first, right after trigger
  const burstTail: RoomMessage[] = []
  const burstIds: string[] = trigger.id ? [trigger.id] : []
  const after: RoomMessage[] = []
  let inBurst = true

  for (const m of newer) {
    if (isTeamMeta(m)) continue
    if (inBurst && m.authorId === trigger.authorId) {
      if (m.id) burstIds.push(m.id)
      if (m.content.trim()) burstTail.push(m)
      continue
    }
    inBurst = false
    if (m.content.trim()) after.push(m)
  }

  const parts = [trigger.content.trim(), ...burstTail.map((m) => m.content.trim())].filter(Boolean)
  const stitched: RoomMessage = {
    ...trigger,
    content: parts.join('\n\n'),
    mentions: mergeMentions([trigger, ...burstTail]),
  }

  return {
    before,
    trigger: stitched,
    burstIds,
    after,
    timeline: recent,
  }
}

/** Whether `trigger` mentions at least one other bot besides `selfId`. */
export function hasOtherMentionedAgents(trigger: RoomMessage, selfId: string): boolean {
  return (trigger.mentions ?? []).some((m) => m.isBot && m.id !== selfId)
}

/**
 * Who is in the room other than her, most recent first: everyone who spoke in the history and
 * everyone a message there mentioned. A human's "@Vera @Pico figure this out" puts Pico in Vera's
 * roster before Pico has said a word, so her first hand-off can reach him.
 */
function roster(
  history: RoomMessage[],
  selfId: string,
): { agents: RoomMember[]; humans: RoomMember[] } {
  const seen = new Set<string>([selfId])
  const agents: RoomMember[] = []
  const humans: RoomMember[] = []
  const add = (member: RoomMember) => {
    if (seen.has(member.id)) return
    seen.add(member.id)
    const list = member.isBot ? agents : humans
    list.push(member)
  }
  for (const m of history) {
    add({ id: m.authorId, name: m.authorName, isBot: m.isBot })
    for (const mentioned of m.mentions ?? []) add(mentioned)
  }
  return { agents, humans }
}

function formatLine(m: RoomMessage, limit: number): string {
  const text = m.content.length > limit ? `${m.content.slice(0, limit)}…` : m.content
  return `[${m.authorName}]: ${text}`
}

/**
 * The turn input for a message in a team room: who is in the room and how to address them, what
 * was said since her own last message (other bots' words attributed, so she never takes them for
 * her own), the message/burst she is answering, and anything said after it before her turn began.
 * `history` is newest first (older than `trigger`); `after` is oldest first (newer than `trigger`).
 */
export function teamTurnInput(
  trigger: RoomMessage,
  history: RoomMessage[],
  self: { id: string; name: string },
  after: RoomMessage[] = [],
): string {
  const { agents, humans } = roster([[...after].reverse(), [trigger], history].flat(), self.id)
  const mention = (m: RoomMember) => `${m.name} (<@${m.id}>)`
  const header = [
    `[Team room: you are ${self.name} (<@${self.id}>), in a shared room with other agents and a human.`,
    'To hand off to or ask another agent, @mention them with the <@id> form below; a plain name does not reach them.',
    'The <@id> mentions in the messages below are these same people.',
    "Don't mention anyone if you're done: that ends the exchange.",
    'If a message mentions several agents and another agent has the floor (or already answered), you can react (e.g. 👀) and end with no text instead of piling on.',
    agents.length > 0
      ? `Agents here: ${agents.map(mention).join(', ')}.`
      : 'No other agents have spoken here recently.',
    ...(humans.length > 0 ? [`Humans here: ${humans.map(mention).join(', ')}.`] : []),
    ']',
  ].join('\n')

  const ownLast = history.findIndex((m) => m.authorId === self.id)
  const since = (ownLast === -1 ? history : history.slice(0, ownLast))
    .filter((m) => !isTeamMeta(m) && m.content.trim())
    .slice(0, TRANSCRIPT_LIMIT)
    .reverse()
  const later = after.filter((m) => !isTeamMeta(m) && m.content.trim()).slice(-TRANSCRIPT_LIMIT)

  const parts = [header]
  if (since.length > 0) {
    parts.push(
      `[Said in the room since your last message:]\n${since.map((m) => formatLine(m, LINE_LIMIT)).join('\n')}`,
    )
  }
  parts.push(formatLine(trigger, TRIGGER_LIMIT))
  if (later.length > 0) {
    parts.push(
      `[Said after that before your turn started:]\n${later.map((m) => formatLine(m, LINE_LIMIT)).join('\n')}`,
    )
  }
  return parts.join('\n\n')
}

/** A discord.js message as a room message. */
export function roomMessage(message: Message): RoomMessage {
  return {
    id: message.id,
    authorId: message.author.id,
    authorName:
      message.member?.displayName ?? message.author.displayName ?? message.author.username,
    isBot: message.author.bot,
    content: message.content,
    mentions: [...message.mentions.users.values()].map((user) => ({
      id: user.id,
      name:
        message.mentions.members?.get(user.id)?.displayName ?? user.displayName ?? user.username,
      isBot: user.bot,
    })),
  }
}

/**
 * The room's latest messages, newest first. Fetching the latest tail (rather than `before: id`)
 * lets `partitionRoomTimeline` see the rest of a multi-chunk bot burst and anything posted while
 * a turn waited in the queue. System messages (a thread created, a pin) are left out.
 */
export async function roomHistory(
  message: Message,
  limit = ROOM_HISTORY_LIMIT,
): Promise<RoomMessage[]> {
  const channel = message.channel
  if (!('messages' in channel)) return []
  const fetched = await channel.messages.fetch({ limit })
  return [...fetched.values()]
    .filter((m) => !m.system)
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
    .map(roomMessage)
}
