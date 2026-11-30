import type { Verbosity } from '../session/verbosity'
import type { StatusSink } from './status-line'

/**
 * What makes a Discord conversation feel like a conversation rather than a terminal session
 * piped into a chat box: the model is told it is in a chat, the reply is not prefixed with a
 * tool dump, and a running turn shows as one status line instead.
 */

/**
 * Discord's display default: no tool-call dump in front of the reply (the live status line says
 * what she is doing while she does it). /tools or /verbose still turn it on per conversation.
 * Other surfaces keep DEFAULT_VERBOSITY.
 */
export const DISCORD_VERBOSITY: Partial<Verbosity> = { tools: false }

/** Where a Discord conversation is, as the surface note describes it. */
export interface DiscordWhere {
  isDM: boolean
  /** The person who opened the conversation (display name). */
  userName: string
  /** Guild channel name, without the '#'. */
  channelName?: string
}

/**
 * A few lines for the system prompt of a Discord session: where she is and how to write there.
 * Fixed for the session (one operator per conversation), so it says nothing that changes per turn.
 */
export function discordSurfaceNote(where: DiscordWhere): string {
  const place = where.isDM
    ? `You're chatting with ${where.userName} in a Discord DM.`
    : `You're in the Discord channel ${where.channelName ? `#${where.channelName}` : 'with your principal'}, talking with ${where.userName} (others may chime in).`
  return [
    '## Where you are',
    '',
    place,
    "Write like a person in a chat: short and conversational, no report headers or bolded summaries unless you're asked for a write-up. Several short paragraphs are fine; a long answer is split into separate messages at paragraph breaks.",
    "Discord markdown works (bold, lists, code blocks, links); tables don't render. A message sent while you work reaches you mid-turn as an interjection.",
  ].join('\n')
}

/** The bits of a discord.js text channel the status line needs. */
export interface StatusChannel {
  send(text: string): Promise<{ edit(text: string): Promise<unknown>; delete(): Promise<unknown> }>
}

/** Post status lines as plain messages in the channel; edits and deletes go to that message. */
export function discordStatusSink(channel: StatusChannel): StatusSink {
  return {
    post: async (text) => {
      const message = await channel.send(text)
      return {
        edit: async (next) => {
          await message.edit(next)
        },
        remove: async () => {
          await message.delete()
        },
      }
    },
  }
}
