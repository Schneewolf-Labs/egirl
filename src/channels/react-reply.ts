import { isValidReactionEmoji } from '../config/discord-reactions'
import type { Tool, ToolResult } from '../tools/types'
import { log } from '../util/logger'

/**
 * Answering with only a reaction, as a person does to "haha" or "ok". A surface that can react to
 * the message being answered (Surface.react) gets a `react` tool for the turn; a turn that reacted
 * and wrote nothing sends no message. A reply that is exactly one emoji becomes a reaction too,
 * for an operator that cannot see the tool (a Codex thread started before it existed).
 *
 * A message with a question mark is never answered by a reaction alone: the tool still reacts,
 * but the turn goes on to its text reply as before. An emoji that cannot be a reaction (not a
 * single emoji, or rejected by the transport) is sent as text with the reply instead. If the model
 * reacts to a question and writes nothing anyway, the spine sends UNANSWERED_QUESTION_NOTICE and
 * marks the turn failed rather than ending it silently.
 */

export const UNANSWERED_QUESTION_NOTICE = "(I reacted but didn't write a reply — ask again?)"

export const REACT_TOOL_NAME = 'react'

const DESCRIPTION = [
  'React to the message you are answering with one emoji, the way a person does in a chat.',
  'Use it when a reaction says everything: a short acknowledgement ("ok", "night", "done"), laughter, thanks.',
  'Then end your turn with no text and no message is sent; the reaction is the whole answer.',
  'Not for questions, requests, or anything that needs an answer: those need a written reply, and a message with a question mark always gets one, reaction or not.',
  'You can also react and still reply.',
].join(' ')

export interface ReactReply {
  /** Offered to the run as extraTools. */
  tools: Map<string, Tool>
  /**
   * The run is over. `reply` is the model's whole answer, `unsent` what is left of it to deliver
   * after streaming. Returns the text still to deliver (with any emoji that could not be a
   * reaction) and whether the turn ends with only a reaction.
   */
  settle(reply: string, unsent: string): Promise<Settled>
}

export interface Settled {
  /** Text still to deliver. */
  text: string
  /** Reacted, wrote nothing, and nothing was asked: the reaction is the answer. */
  isReactOnly: boolean
  /**
   * Reacted to a question and wrote nothing at all. The tool told the model to reply, but a hosted
   * operator can ignore that; the turn must not end silently.
   */
  isUnansweredQuestion: boolean
}

/** A question gets words, whatever else it gets. */
export function asksSomething(text: string): boolean {
  return text.includes('?')
}

export interface ReactReplyOptions {
  /**
   * Allow a reaction-only answer even when `said` contains `?`. Used in team rooms when a message
   * mentions several agents (or another agent already answered), so an agent who was CC'd can
   * acknowledge with 👀 instead of being forced to pile on.
   */
  allowQuestionReact?: boolean
}

/**
 * The react tool for one turn. `react` puts the emoji on the triggering message and may reject;
 * a rejection never fails the turn. `said` is what the person sent, for the question rule.
 */
export function startReactReply(
  react: (emoji: string) => Promise<void>,
  said: string,
  options: ReactReplyOptions = {},
): ReactReply {
  const isQuestion = !options.allowQuestionReact && asksSomething(said)
  let hasReacted = false
  const asText: string[] = []

  const place = async (emoji: string): Promise<boolean> => {
    try {
      await react(emoji)
      hasReacted = true
      return true
    } catch (error) {
      log.debug('react', `Reaction ${emoji} failed:`, error)
      return false
    }
  }

  const execute = async (params: Record<string, unknown>): Promise<ToolResult> => {
    const emoji = typeof params.emoji === 'string' ? params.emoji.trim() : ''
    if (!emoji) return { success: false, output: 'emoji is required: one emoji, e.g. 😂' }
    if (!isValidReactionEmoji(emoji) || !(await place(emoji))) {
      asText.push(emoji)
      return {
        success: true,
        output: `"${emoji}" could not be a reaction, so it will be sent as text with your reply.`,
      }
    }
    return {
      success: true,
      ...(!isQuestion && { canEndSilently: true }),
      output: isQuestion
        ? `Reacted ${emoji}. The message asks something, so still write a reply.`
        : `Reacted ${emoji}. If that says it all, end your turn with no text.`,
    }
  }

  const tool: Tool = {
    definition: {
      name: REACT_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          emoji: {
            type: 'string',
            description: 'One emoji: unicode (😂) or a custom one as <:name:id>.',
          },
        },
        required: ['emoji'],
      },
    },
    execute,
  }

  const settle = async (reply: string, unsent: string): Promise<Settled> => {
    let whole = reply.trim()
    let rest = unsent.trim()
    // A bare-emoji reply, none of it streamed yet, is a reaction written as text.
    if (
      !isQuestion &&
      rest &&
      rest === whole &&
      isValidReactionEmoji(rest) &&
      (await place(rest))
    ) {
      whole = ''
      rest = ''
    }
    const text = [rest, ...asText].filter(Boolean).join('\n\n')
    const isSilent = hasReacted && !whole && !text
    return {
      text,
      isReactOnly: isSilent && !isQuestion,
      isUnansweredQuestion: isSilent && isQuestion,
    }
  }

  return { tools: new Map([[REACT_TOOL_NAME, tool]]), settle }
}
