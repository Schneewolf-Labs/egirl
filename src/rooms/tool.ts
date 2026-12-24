import { splitKeepingFences } from '../channels/chunk'
import { formatDiscordMarkdown } from '../channels/discord-markdown'
import type { DiscordRestOutbound } from '../channels/discord-rest'
import type { Room } from '../config/schema'
import type { Tool, ToolResult } from '../tools/types'
import type { HourlyLimit } from '../util/hourly-limit'
import { log } from '../util/logger'

/**
 * post_to_room: start a conversation in a shared Discord room (`[[rooms]]`): a review request in
 * #reviews, a thread for a handoff, a question to another agent where the human can watch.
 *
 * The destination is one of the configured rooms, or a thread under one (checked against
 * Discord, so a thread id cannot reach another channel). Only `[team] members` named in
 * `mention` are pinged; nothing quoted in the text pings anyone. Posts are rate limited per room
 * across the instance's processes, and nothing is posted while the instance is halted or this
 * process is draining.
 */

const MAX_MESSAGE_LENGTH = 2000
const THREAD_TYPES = new Set([10, 11, 12])
const SNOWFLAKE = /^\d{15,21}$/

export type RoomDiscord = Pick<DiscordRestOutbound, 'postMessage' | 'getChannel' | 'startThread'>

export interface RoomsToolDeps {
  rooms: Room[]
  /** Who may be mentioned: name -> Discord user id. */
  members: Record<string, string>
  discord: RoomDiscord
  /** Posts per room per rolling hour, shared with the instance's other processes. */
  limit: HourlyLimit
  halt?: { isHalted(): boolean; drain: { isDraining(): boolean } }
}

function refuse(output: string): ToolResult {
  return { success: false, output }
}

function formatMinutes(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 60_000))} min`
}

function jumpUrl(guildId: string | undefined, channelId: string, messageId?: string): string {
  if (!guildId) return ''
  return `https://discord.com/channels/${guildId}/${channelId}${messageId ? `/${messageId}` : ''}`
}

export function createRoomsTool(deps: RoomsToolDeps): Tool {
  const roomNames = deps.rooms.map((r) => r.name)
  const memberNames = Object.keys(deps.members)
  /** Each room's guild, for jump URLs; looked up once per process. */
  const guilds = new Map<string, string>()

  async function guildOf(channelId: string): Promise<string | undefined> {
    const known = guilds.get(channelId)
    if (known) return known
    try {
      const guildId = (await deps.discord.getChannel(channelId)).guildId
      if (guildId) guilds.set(channelId, guildId)
      return guildId
    } catch (e) {
      log.warn('rooms', `Could not look up the guild of channel ${channelId}: ${e}`)
      return undefined
    }
  }

  return {
    definition: {
      name: 'post_to_room',
      description:
        'Start a conversation in a shared team room on Discord: a handoff or a review request someone should see, a question to a specific agent that benefits from the human watching, the standup. ' +
        'Not for chatter, and not for replying in a conversation you are already in (just reply there). ' +
        '`mention` pings team members by name; nothing else in the text pings anyone. ' +
        '`new_thread_title` opens a thread from the post; `thread` posts into an existing thread in that room. ' +
        'Posts are limited per room per hour. Readers have not seen your conversation: make it self-contained.',
      parameters: {
        type: 'object',
        properties: {
          room: { type: 'string', enum: roomNames, description: 'The room to post in.' },
          message: { type: 'string', description: 'The message. Specific and self-contained.' },
          thread: {
            type: 'string',
            description: 'Post into this existing thread (its id) in the room instead.',
          },
          new_thread_title: {
            type: 'string',
            description: 'Open a thread from the post with this title.',
          },
          ...(memberNames.length > 0 && {
            mention: {
              type: 'array',
              items: { type: 'string', enum: memberNames },
              description: 'Team members to ping, by name.',
            },
          }),
        },
        required: ['room', 'message'],
      },
    },

    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const room = deps.rooms.find((r) => r.name === params.room)
      if (!room) {
        return refuse(
          `Unknown room ${JSON.stringify(params.room)}. Rooms: ${roomNames.join(', ')}.`,
        )
      }
      const message = params.message
      if (typeof message !== 'string' || !message.trim()) return refuse('message is required')
      const { thread, new_thread_title: title } = params
      if (thread !== undefined && (typeof thread !== 'string' || !SNOWFLAKE.test(thread))) {
        return refuse('thread must be a Discord thread id (digits only)')
      }
      if (title !== undefined && (typeof title !== 'string' || !title.trim())) {
        return refuse('new_thread_title must be a non-empty string')
      }
      if (thread !== undefined && title !== undefined) {
        return refuse('Give thread or new_thread_title, not both')
      }
      const rawMentions = params.mention ?? []
      if (!Array.isArray(rawMentions)) return refuse('mention must be a list of member names')
      const unknown = rawMentions.filter(
        (m) => typeof m !== 'string' || !Object.hasOwn(deps.members, m),
      )
      if (unknown.length > 0) {
        return refuse(
          `Unknown team member(s): ${unknown.map((m) => JSON.stringify(m)).join(', ')}. ` +
            (memberNames.length > 0
              ? `You can mention: ${memberNames.join(', ')}.`
              : 'No team members are configured to mention.'),
        )
      }
      const mentioned = [...new Set(rawMentions as string[])]
      const userIds = [...new Set(mentioned.map((m) => deps.members[m] as string))]

      if (deps.halt?.isHalted()) {
        return refuse('The instance is halted: nothing is posted while it is. End the run.')
      }
      if (deps.halt?.drain.isDraining()) {
        return refuse(
          'This process is restarting for an update: nothing new is posted meanwhile. Try again after the restart.',
        )
      }

      // A thread id is only a room if Discord says the thread's parent is that room's channel.
      let threadGuild: string | undefined
      if (typeof thread === 'string') {
        try {
          const info = await deps.discord.getChannel(thread)
          if (!THREAD_TYPES.has(info.type) || info.parentId !== room.channelId) {
            log.warn(
              'rooms',
              `post_to_room refused: ${thread} is not a thread in room ${room.name} (parent ${info.parentId ?? 'none'})`,
            )
            return refuse(`${thread} is not a thread in room "${room.name}". Nothing was posted.`)
          }
          threadGuild = info.guildId
        } catch (e) {
          return refuse(`Could not check thread ${thread}: ${e}. Nothing was posted.`)
        }
      }

      const slot = deps.limit.take(room.channelId, room.maxPerHour)
      if (!slot.ok) {
        log.warn(
          'rooms',
          `post_to_room refused: ${slot.sent} posts to room ${room.name} in the last hour (limit reached)`,
        )
        return refuse(
          `Not posted: the limit for room "${room.name}" is reached (${slot.sent} posts in the last hour; the next slot frees in ${formatMinutes(slot.retryInMs)}). Send one post that covers everything later.`,
        )
      }

      const prefix = userIds.map((id) => `<@${id}>`).join(' ')
      const formatted = formatDiscordMarkdown(message.trim())
      const body = prefix ? `${prefix} ${formatted}` : formatted
      const chunks = splitKeepingFences(body, MAX_MESSAGE_LENGTH)
      const channelId = typeof thread === 'string' ? thread : room.channelId
      const ids: string[] = []
      try {
        for (const [i, chunk] of chunks.entries()) {
          // Only the first chunk carries the mentions, and only it may ping.
          ids.push(await deps.discord.postMessage(channelId, chunk, i === 0 ? userIds : []))
        }
      } catch (e) {
        log.warn('rooms', `post_to_room to ${room.name} failed after ${ids.length} chunk(s): ${e}`)
        return refuse(
          `Failed to post in room "${room.name}"${ids.length > 0 ? ` after ${ids.length} of ${chunks.length} parts went out` : ''}: ${e}`,
        )
      }
      const messageId = ids[0] ?? ''
      const where = typeof thread === 'string' ? ` thread=${thread}` : ''
      log.info(
        'rooms',
        `post_to_room room=${room.name}${where} mentions=[${mentioned.join(',')}] length=${body.length} parts=${chunks.length}`,
      )

      const guildId = threadGuild ?? (await guildOf(room.channelId))
      const lines = [`Posted in room "${room.name}".`, `message_id: ${messageId}`]
      if (typeof thread === 'string') lines.push(`thread_id: ${thread}`)
      if (typeof title === 'string') {
        try {
          const threadId = await deps.discord.startThread(room.channelId, messageId, title.trim())
          log.info('rooms', `post_to_room room=${room.name} opened thread=${threadId}`)
          lines.push(`thread_id: ${threadId}`)
          const threadUrl = jumpUrl(guildId, threadId)
          if (threadUrl) lines.push(`thread_url: ${threadUrl}`)
        } catch (e) {
          log.warn('rooms', `post_to_room room=${room.name}: could not open a thread: ${e}`)
          lines.push(`The post went out, but opening the thread failed: ${e}`)
          return { success: false, output: lines.join('\n') }
        }
      }
      const url = jumpUrl(guildId, channelId, messageId)
      if (url) lines.push(`url: ${url}`)
      return { success: true, output: lines.join('\n') }
    },
  }
}
