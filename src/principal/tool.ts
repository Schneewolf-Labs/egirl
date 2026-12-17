import { sendCardOrText } from '../channels/rich'
import type { RichCard } from '../channels/types'
import type { ReplyBroker } from '../report/broker'
import { askHuman, PARK_ADVICE } from '../report/human-channel'
import type { ReportChannel, ReportTarget } from '../report/tool'
import type { Tool, ToolCallContext, ToolResult } from '../tools/types'
import { log } from '../util/logger'
import type { PrincipalRateLimit } from './rate-limit'

/**
 * message_principal: the agent's line to the human it works for, on the chat address in
 * `[principal]`, from any context (a chat turn, a scheduled task, a mailbox job, an API run).
 *
 * The destination is config, never a parameter: whatever the agent has read, it can only reach
 * its own principal. Each message is a card naming the agent and where it came from, sends are
 * rate limited per instance across processes, and a halted instance sends nothing. An ask rides
 * report's machinery (src/report/human-channel.ts): the ReplyBroker waits for the reply, and an
 * unanswered ask parks the run as awaiting input.
 */

export interface PrincipalAddress {
  target: ReportTarget
  /** As configured, for messages and logs. */
  raw: string
}

export interface PrincipalToolDeps {
  to: PrincipalAddress
  /** Tried when sending to `to` fails (throws, or its channel is not connected here). */
  fallback?: PrincipalAddress
  selfName: string
  /** Outbound channels by name. */
  outbound: Map<string, ReportChannel>
  /** Reply broker for mode=ask. Absent = ask unsupported in this process. */
  broker?: ReplyBroker
  askTimeoutMs: number
  rateLimit: PrincipalRateLimit
  halt?: { isHalted(): boolean }
  /** Where a call came from, for the card: a task, a mailbox thread, a session. */
  describeSource: (sessionId?: string) => string
}

function formatMinutes(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 60_000))} min`
}

export function createPrincipalTool(deps: PrincipalToolDeps): Tool {
  const { selfName } = deps
  const addresses = [deps.to, ...(deps.fallback ? [deps.fallback] : [])]

  /** Run `attempt` on each address in turn until one sends; the errors when none does. */
  async function firstThatSends<T>(
    attempt: (channel: ReportChannel, address: PrincipalAddress) => Promise<T>,
  ): Promise<{ sent: T; address: PrincipalAddress } | { errors: string[] }> {
    const errors: string[] = []
    for (const address of addresses) {
      const channel = deps.outbound.get(address.target.channel)
      if (!channel) {
        errors.push(`${address.raw}: channel "${address.target.channel}" is not connected here`)
        continue
      }
      try {
        return { sent: await attempt(channel, address), address }
      } catch (e) {
        errors.push(`${address.raw}: ${e}`)
        log.warn('principal', `Could not message the principal at ${address.raw}: ${e}`)
      }
    }
    return { errors }
  }

  return {
    definition: {
      name: 'message_principal',
      description:
        'Message your principal (the person you work for) directly on chat, from any context: something they need to know or decide now, or when they asked you to message them. ' +
        'Not for routine progress, which belongs in a report, a notify or a task result. ' +
        'The destination is fixed; you cannot choose it. ' +
        '"notify" (default) sends and returns; "ask" sends a question and WAITS for their reply. ' +
        `Messages are limited per hour. They do not see your conversation: make it self-contained.`,
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The message. Specific and self-contained.' },
          mode: {
            type: 'string',
            enum: ['notify', 'ask'],
            description: '"notify" (default): one-way. "ask": block until they reply.',
          },
        },
        required: ['message'],
      },
    },

    async execute(
      params: Record<string, unknown>,
      _cwd?: string,
      ctx?: ToolCallContext,
    ): Promise<ToolResult> {
      const mode = (params.mode as string | undefined) ?? 'notify'
      const message = params.message as string | undefined
      if (mode !== 'notify' && mode !== 'ask') {
        return { success: false, output: 'mode must be "notify" or "ask"' }
      }
      if (typeof message !== 'string' || !message.trim()) {
        return { success: false, output: 'message is required' }
      }
      if (deps.halt?.isHalted()) {
        return {
          success: false,
          output: 'The instance is halted: nothing is sent while it is. End the run.',
        }
      }
      if (mode === 'ask' && !deps.broker) {
        return {
          success: false,
          output:
            'mode=ask is not available in this process (no reply broker). Use mode=notify and end the run; the reply can arrive as a normal message.',
        }
      }
      const slot = deps.rateLimit.take()
      if (!slot.ok) {
        log.warn(
          'principal',
          `message_principal refused: ${slot.sent} messages to the principal in the last hour (limit reached); nothing sent`,
        )
        return {
          success: false,
          output: `Not sent: the limit of messages to your principal per hour is reached (${slot.sent} in the last hour; the next slot frees in ${formatMinutes(slot.retryInMs)}). Put it in a report or your task result instead, or send one message that covers everything later.`,
        }
      }

      const source = deps.describeSource(ctx?.sessionId)
      const card: RichCard = {
        title: mode === 'ask' ? `Question from ${selfName}` : `Message from ${selfName}`,
        text: message,
        status: mode === 'ask' ? 'warn' : 'info',
        footer: mode === 'ask' ? `from ${source} · awaiting your reply` : `from ${source}`,
      }

      if (mode === 'notify') {
        const result = await firstThatSends(async (channel, address) => {
          await sendCardOrText(channel, address.target.target, card)
        })
        if ('errors' in result) {
          return {
            success: false,
            output: `Failed to message your principal: ${result.errors.join('; ')}`,
          }
        }
        log.info('principal', `Messaged the principal at ${result.address.raw} (${source})`)
        return { success: true, output: `Message sent to your principal (${result.address.raw}).` }
      }

      const broker = deps.broker
      if (!broker) return { success: false, output: 'unreachable: no broker' }
      const timeoutMs = deps.askTimeoutMs
      const result = await firstThatSends(async (channel, address) => {
        const asked = await askHuman({
          channel,
          channelName: address.target.channel,
          target: address.target.target,
          card,
          broker,
          timeoutMs,
          ...(ctx && { ctx }),
        })
        // Only a send that failed moves on to the fallback; a question that went out stands.
        if (asked.kind === 'send-failed') throw asked.error
        return asked
      })
      if ('errors' in result) {
        return {
          success: false,
          output: `Failed to message your principal: ${result.errors.join('; ')}`,
        }
      }
      if (result.sent.kind === 'timeout') {
        return {
          success: false,
          output: `No reply from your principal (${result.address.raw}) within ${formatMinutes(timeoutMs)}. ${PARK_ADVICE}`,
          awaitingInput: true,
        }
      }
      return {
        success: true,
        output: `Your principal replied:\n\n${result.sent.text}`,
      }
    },
  }
}
