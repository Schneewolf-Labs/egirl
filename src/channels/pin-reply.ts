import type { Tool, ToolResult } from '../tools/types'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'

/**
 * Pinning what matters in a chat channel, so the channel's pins become a running "what did we
 * decide" list. A surface that can pin (Surface.pin) gets a `pin` tool for the turn.
 *
 * `pin("message")` pins the message being answered at once and says in the tool result whether it
 * worked. `pin("reply")` pins her own reply, which does not exist yet when the tool runs: the
 * intent is recorded and the reply's first message is pinned once it is delivered. A reply split
 * over several messages (chunked, or streamed a paragraph at a time) is pinned by its first one; a
 * reasoning or tool-call block shown ahead of it is sent as its own message and not pinned. A
 * turn that sent no reply (a reaction alone, stopped, failed) pins nothing. A pin that fails (no
 * permission, the channel's pin limit, a deleted message) never fails the turn, and nothing is
 * ever unpinned.
 */

export const PIN_TOOL_NAME = 'pin'

const DESCRIPTION = [
  'Pin a message in this chat so it can be found later: a decision, a link (a PR, a doc), a config change, an agreed plan.',
  'Not for routine replies: pins are a short list of what matters, and everyone in the channel sees them.',
  'target "reply" (default) pins the reply you are about to write, once it is sent, so write the thing worth keeping;',
  '"message" pins the message you are answering.',
].join(' ')

/** What a surface offers for pinning. Each call rejects with the reason it could not pin. */
export interface PinSink {
  /** Pin the message being answered. */
  trigger(): Promise<void>
  /** Pin the first message this turn posted at or after `mark` (a count() taken earlier). */
  posted(mark: number): Promise<void>
  /** How many messages this turn has posted so far. */
  count(): number
}

export interface PinReply {
  /** Offered to the run as extraTools. */
  tools: Map<string, Tool>
  /** Wrap the reply stream's sender, so each streamed message's position is known. */
  stream(send: (paragraph: string) => Promise<void>): (paragraph: string) => Promise<void>
  /**
   * pin("reply") was called this turn. The spine then delivers a leading reasoning/tool block as
   * a message of its own, so the reply's first message is the reply and not that block.
   */
  wantsReply(): boolean
  /** The rest of the reply is about to be delivered (or nothing is, see settle). */
  delivering(): void
  /**
   * The turn is over. `hasReply`: a reply was delivered (not a reaction alone, a stop or a
   * notice). `streamedAt`: the streamed send the reply began in (ReplyStream.replyStart());
   * undefined means it began in what was delivered after delivering(). Never throws.
   */
  settle(hasReply: boolean, streamedAt: number | undefined): Promise<void>
}

export function startPinReply(sink: PinSink): PinReply {
  let wantsReply = false
  let hasPinnedTrigger = false
  const streamMarks: number[] = []
  let deliveryMark: number | undefined

  const execute = async (params: Record<string, unknown>): Promise<ToolResult> => {
    const target = params.target === undefined ? 'reply' : params.target
    if (target === 'reply') {
      wantsReply = true
      return {
        success: true,
        output: 'Your reply will be pinned once it is sent. Write it so it reads well on its own.',
      }
    }
    if (target !== 'message') {
      return { success: false, output: 'target must be "reply" or "message"' }
    }
    if (hasPinnedTrigger) return { success: true, output: 'That message is already pinned.' }
    try {
      await sink.trigger()
      hasPinnedTrigger = true
      return { success: true, output: 'Pinned the message you are answering.' }
    } catch (error) {
      log.debug('pin', 'Could not pin the message:', error)
      return { success: false, output: `Could not pin the message: ${errorMessage(error)}` }
    }
  }

  const tool: Tool = {
    definition: {
      name: PIN_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['reply', 'message'],
            description:
              '"reply" (default): your reply to this message. "message": the message you are answering.',
          },
        },
      },
    },
    execute,
  }

  const stream = (send: (paragraph: string) => Promise<void>) => async (paragraph: string) => {
    streamMarks.push(sink.count())
    await send(paragraph)
  }

  const delivering = (): void => {
    deliveryMark = sink.count()
  }

  const settle = async (hasReply: boolean, streamedAt: number | undefined): Promise<void> => {
    if (!wantsReply) return
    if (!hasReply) {
      log.debug('pin', 'pin("reply") on a turn that sent no reply: nothing to pin')
      return
    }
    const mark = streamedAt !== undefined ? streamMarks[streamedAt] : deliveryMark
    if (mark === undefined) {
      log.debug('pin', 'pin("reply"): the reply was not found among the messages sent')
      return
    }
    try {
      await sink.posted(mark)
      log.debug('pin', 'Pinned the reply')
    } catch (error) {
      log.debug('pin', `Could not pin the reply: ${errorMessage(error)}`)
    }
  }

  return {
    tools: new Map([[PIN_TOOL_NAME, tool]]),
    stream,
    wantsReply: () => wantsReply,
    delivering,
    settle,
  }
}
