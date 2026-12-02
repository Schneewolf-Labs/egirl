import type { Tool, ToolResult } from '../tools/types'

/**
 * Taking a conversation to a thread, as a person does when a chat turns into real work. A surface
 * that can start a thread off the message being answered (Surface.thread) gets a `thread` tool for
 * the turn; once it is called, the rest of the turn's reply lands in the thread, not the channel.
 * Where the reply goes is the surface's business; this module is the tool the model sees.
 *
 * Starting a thread never fails the turn: when it cannot be done the reply carries on where it
 * was, and the tool result says so.
 */

export const THREAD_TOOL_NAME = 'thread'

/** What came of asking the surface for a thread. */
export type ThreadOutcome = { isMoved: true; name: string } | { isMoved: false; reason: string }

const DESCRIPTION = [
  'Move this conversation into a thread started from the message you are answering, so the channel stays conversational.',
  'Use it when the work gets long or noisy: logs, diffs, multi-step tasks, a long back-and-forth on one topic. Not for a quick answer.',
  'Everything you write after calling it this turn lands in the thread instead of the channel, and replies in the thread continue this conversation.',
  'Saying so first in a few words ("taking this to a thread") is fine.',
].join(' ')

/** The thread tool for one turn. `start` asks the surface for a thread and never throws. */
export function threadTool(start: (name: string) => Promise<ThreadOutcome>): Tool {
  const execute = async (params: Record<string, unknown>): Promise<ToolResult> => {
    const name = typeof params.name === 'string' ? params.name.trim() : ''
    if (!name) return { success: false, output: 'name is required: a short title for the thread' }
    const outcome = await start(name)
    if (!outcome.isMoved) {
      return {
        success: false,
        output: `No thread: ${outcome.reason}. Your reply stays in the channel; carry on there.`,
      }
    }
    return {
      success: true,
      output: `Started the thread "${outcome.name}". The rest of your reply this turn goes there, not the channel; follow-ups in the thread continue this conversation.`,
    }
  }

  return {
    definition: {
      name: THREAD_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'A short title for the thread, e.g. "fix flaky ACP test".',
          },
        },
        required: ['name'],
      },
    },
    execute,
  }
}
