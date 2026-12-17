import { renderCardText, sendCardOrText } from '../channels/rich'
import type { RichCard } from '../channels/types'
import { releaseDuring } from '../tools/lock'
import type { ToolCallContext } from '../tools/types'
import type { ReplyBroker } from './broker'
import type { ReportChannel } from './tool'

/**
 * Putting a card to a human on a chat channel and, for an ask, waiting on their reply through
 * the ReplyBroker. Shared by `report` (a human supervisor) and `message_principal`, so the two
 * cannot drift on the parts that are easy to get wrong: park before sending, withdraw when the
 * send fails, let other sessions use the tools while a human thinks.
 */

/** What an agent is told when a human has not answered in time. */
export const PARK_ADVICE =
  'Save your state to durable notes and end the run — it will be parked as awaiting input, and the reply will seed the next run.'

export type HumanAskResult =
  | { kind: 'answer'; text: string }
  | { kind: 'timeout' }
  | { kind: 'send-failed'; error: unknown }

export interface HumanAsk {
  channel: ReportChannel
  /** Channel name the broker keys on (discord, xmpp, telegram, matrix, console). */
  channelName: string
  target: string
  card: RichCard
  broker: ReplyBroker
  timeoutMs: number
  ctx?: ToolCallContext
}

/** Send a card and wait for the reply. Never throws: a failed send comes back as a result. */
export async function askHuman(ask: HumanAsk): Promise<HumanAskResult> {
  const { channel, channelName, target, card, broker, timeoutMs, ctx } = ask
  // The broker keys a reply on the conversation it arrives in, which for a Discord DM is the DM
  // channel, not the user id the config names.
  let replyKey: string
  try {
    replyKey = channel.replyTarget ? await channel.replyTarget(target) : target
  } catch (error) {
    return { kind: 'send-failed', error }
  }
  // Park BEFORE sending so a fast reply cannot race past the broker; withdraw if nothing went out,
  // or the parked ask would swallow the human's next ordinary message.
  const withdraw = new AbortController()
  const reply = broker.awaitReply(channelName, replyKey, timeoutMs, withdraw.signal)
  try {
    if (channel.ask) await channel.ask(target, renderCardText(card), ctx?.sessionId)
    else await sendCardOrText(channel, target, card)
  } catch (error) {
    withdraw.abort()
    return { kind: 'send-failed', error }
  }
  // Up to the timeout waiting on a human: other sessions must not queue behind it.
  const answer = await releaseDuring(ctx?.lock, () => reply)
  return answer === undefined ? { kind: 'timeout' } : { kind: 'answer', text: answer }
}
