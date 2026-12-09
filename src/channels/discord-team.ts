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
  authorId: string
  authorName: string
  isBot: boolean
  content: string
  /** The users it mentions, so a bot named but not yet heard from is still in the roster. */
  mentions?: RoomMember[]
}

/** How many messages back a team turn looks, for the hop count and the transcript. */
export const ROOM_HISTORY_LIMIT = 50

/** At most this many lines of what was said since her last message go into a turn. */
const TRANSCRIPT_LIMIT = 30
const LINE_LIMIT = 1500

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

/** Meta lines (subtext notes, the hop note) are not conversation. */
function isMeta(m: RoomMessage): boolean {
  return m.content.startsWith('-# ')
}

/**
 * Bot turns since the last message from a human who may talk to her, newest first. A turn is a
 * run of consecutive messages from one bot, so a reply streamed as several paragraphs is one hop,
 * not three. A human off the allow-list does not reset the count: a stranger in the room cannot
 * keep the bots going.
 */
export function countBotHops(
  history: RoomMessage[],
  isHuman: (authorId: string) => boolean,
): number {
  let hops = 0
  let lastAuthor: string | undefined
  for (const m of history) {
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

function line(m: RoomMessage): string {
  const text = m.content.length > LINE_LIMIT ? `${m.content.slice(0, LINE_LIMIT)}…` : m.content
  return `[${m.authorName}]: ${text}`
}

/**
 * The turn input for a message in a team room: who is in the room and how to address them, what
 * was said since her own last message (other bots' words attributed, so she never takes them for
 * her own), then the message she is answering. `history` is newest first and does not include
 * `trigger`.
 */
export function teamTurnInput(
  trigger: RoomMessage,
  history: RoomMessage[],
  self: { id: string; name: string },
): string {
  const { agents, humans } = roster([trigger, ...history], self.id)
  const mention = (m: RoomMember) => `${m.name} (<@${m.id}>)`
  const header = [
    `[Team room: you are ${self.name} (<@${self.id}>), in a shared room with other agents and a human.`,
    'To hand off to or ask another agent, @mention them with the <@id> form below; a plain name does not reach them.',
    'The <@id> mentions in the messages below are these same people.',
    "Don't mention anyone if you're done: that ends the exchange.",
    agents.length > 0
      ? `Agents here: ${agents.map(mention).join(', ')}.`
      : 'No other agents have spoken here recently.',
    ...(humans.length > 0 ? [`Humans here: ${humans.map(mention).join(', ')}.`] : []),
    ']',
  ].join('\n')

  const ownLast = history.findIndex((m) => m.authorId === self.id)
  const since = (ownLast === -1 ? history : history.slice(0, ownLast))
    .filter((m) => !isMeta(m) && m.content.trim())
    .slice(0, TRANSCRIPT_LIMIT)
    .reverse()
  const parts = [header]
  if (since.length > 0) {
    parts.push(`[Said in the room since your last message:]\n${since.map(line).join('\n')}`)
  }
  parts.push(line(trigger))
  return parts.join('\n\n')
}

/** A discord.js message as a room message. */
export function roomMessage(message: Message): RoomMessage {
  return {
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
 * The room's messages before this one, newest first. System messages (a thread created, a pin)
 * are left out.
 */
export async function roomHistory(
  message: Message,
  limit = ROOM_HISTORY_LIMIT,
): Promise<RoomMessage[]> {
  const channel = message.channel
  if (!('messages' in channel)) return []
  const fetched = await channel.messages.fetch({ limit, before: message.id })
  return [...fetched.values()]
    .filter((m) => !m.system)
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
    .map(roomMessage)
}
