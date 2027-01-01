import type { Verbosity } from '../session/verbosity'
import { log } from '../util/logger'
import { type ButtonRow, buttonRow, stopButtonId } from './discord-buttons'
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
  /** Set when files from her workspace are attached: the largest one that goes up here. */
  uploadLimitBytes?: number
}

/** How to attach her own files, for a session where workspace attachments are on. */
function attachNote(limitBytes: number): string {
  const mb = (limitBytes / (1024 * 1024)).toFixed(1)
  return [
    `To show a visual or artifact you made in your workspace, put \`![description](path/in/workspace.png)\` in your reply and it is uploaded as an attachment — images (png, jpg, gif, webp), short videos (.mp4, .webm, .mov), and documents (.md, .txt, .pdf, .csv, .json, .html) all work, up to ${mb} MB each here.`,
    `For dense data, comparison matrices, charts, or long specs, put the detail in an attached chart/image or .md/.csv/.pdf file and keep the chat message to a short takeaway.`,
    `A bigger video won't attach, so don't give up on it: re-encode it to fit with ffmpeg, e.g. \`ffmpeg -i in.mp4 -c:v libx264 -b:v <kbps>k -c:a aac -b:a 96k -movflags +faststart out.mp4\`, picking the video bitrate from the duration (about ${mb} MB × 8000 ÷ seconds, minus the audio, minus 10% for safety), or cut it shorter or scale it down.`,
  ].join(' ')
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
    "Write like a person in a Discord chat: short and conversational (a few lines by default), no report headers, bolded standup summaries, or walls of text unless you're asked for a write-up. Several short paragraphs are fine; a long answer is split into separate messages at paragraph breaks.",
    "Do not write markdown pipe tables — Discord doesn't render them natively and wide tables turn into a mess. Use compact bullets for quick comparisons, or put dense tables/charts into an attached visual or .md artifact.",
    "Discord markdown works (bold, lists, headings up to ###, code blocks, web links); file:// links, horizontal rules, and LaTeX don't render natively. A message sent while you work reaches you mid-turn as an interjection.",
    ...(where.uploadLimitBytes ? [attachNote(where.uploadLimitBytes)] : []),
  ].join('\n')
}

/** A posted status message, as discord.js returns it. */
export interface StatusPost {
  edit(payload: string | { content: string; components: ButtonRow[] }): Promise<unknown>
  delete(): Promise<unknown>
}

/** The bits of a discord.js text channel the status line needs. */
export interface StatusChannel {
  send(payload: { content: string; components: ButtonRow[] }): Promise<StatusPost>
}

export interface DiscordStatus {
  sink: StatusSink
  /**
   * The turn was stopped: after any edit in flight, leave `text` on the message without its
   * button, and ignore the status line from then on (no more edits, no delete on reply).
   */
  halt(text: string): Promise<void>
}

/**
 * Post status lines as messages in the channel, with a Stop button when `stopId` is given; edits
 * and deletes go to that message, one at a time. A text-only edit keeps the button.
 */
export function discordStatusSink(channel: StatusChannel, stopId?: string): DiscordStatus {
  let isHalted = false
  let posting: Promise<StatusPost | undefined> | undefined
  let chain: Promise<unknown> = Promise.resolve()
  const queued = (op: () => Promise<unknown>): Promise<void> => {
    const next = chain.then(op)
    chain = next.catch(() => {})
    return next.then(() => {})
  }
  const components = stopId
    ? [buttonRow([{ id: stopButtonId(stopId), label: 'Stop', style: 'secondary', emoji: '⏹️' }])]
    : []
  const sink: StatusSink = {
    post: async (text) => {
      if (isHalted) return { edit: async () => {}, remove: async () => {} }
      const sent = channel.send({ content: text, components })
      posting = sent.catch(() => undefined)
      const message = await sent
      return {
        edit: (next) =>
          queued(async () => {
            if (!isHalted) await message.edit(next)
          }),
        remove: () =>
          queued(async () => {
            if (!isHalted) await message.delete()
          }),
      }
    },
  }
  const halt = async (text: string): Promise<void> => {
    if (isHalted) return
    isHalted = true
    const message = await posting
    if (!message) return
    await queued(() => message.edit({ content: text, components: [] })).catch((error) =>
      log.debug('discord', 'Stopped status not shown:', error),
    )
  }
  return { sink, halt }
}
