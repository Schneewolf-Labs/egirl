/**
 * A gated permission request, put to a human on a chat channel (Discord, XMPP, Telegram,
 * Matrix) at `[permission_supervisor.escalation] to`.
 *
 * Rides the report tool's machinery rather than a parallel one: the outbound send, then the
 * ReplyBroker for the blocking half, shared across processes through the workspace's asks.db.
 * The broker keys a reply on (channel, target), and the target is the room the message arrived
 * in, not its sender: every transport drops senders off its allow list before the broker sees
 * them, but in a shared room any allowed user can answer (docs/permissions.md).
 *
 * A channel with buttons (askChoice, Discord) gets the question as a person would ask it, with
 * Allow / Deny; a press or a typed answer rewrites that message with the outcome. Elsewhere it
 * is the one-line text ask and a short acknowledgement.
 *
 * Fail closed: only a clear yes allows. Anything else that comes back is a no.
 */

import { homedir } from 'node:os'
import type { ChoiceMessage, OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import type { BrokerAnswer, ReplyBroker } from '../report/broker'
import { parseReportTarget } from '../report/tool'
import { log } from '../util/logger'
import { permissionAskDetails } from './console-approver'
import { labeled } from './first-answer'
import type { PermissionApprover, PermissionRequest } from './supervisor'

const ALLOW_WORDS = new Set(['yes', 'y', 'allow', 'approve', 'ok'])
const DENY_WORDS = new Set(['no', 'n', 'deny', 'reject'])

/** A human's reply as an answer; `unclear` is treated as a deny by the caller. */
export function parsePermissionReply(reply: string): 'allow' | 'deny' | 'unclear' {
  const word = reply
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '')
  if (ALLOW_WORDS.has(word)) return 'allow'
  if (DENY_WORDS.has(word)) return 'deny'
  return 'unclear'
}

export function formatWait(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** One line saying what the code agent wants to do and why it was stopped. */
export function describeRequest(request: PermissionRequest, reason: string): string {
  const details = permissionAskDetails(request, reason)
  const what = details.command
    ? `run \`${clip(details.command, 300)}\``
    : `use ${details.tool ?? 'a tool'}: ${clip(details.reason, 300)}`
  return `${request.backend} code agent wants to ${what} in ${request.workingDir}. Reason: ${clip(reason, 300)}`
}

function tildify(path: string): string {
  const home = homedir()
  return home && (path === home || path.startsWith(`${home}/`))
    ? `~${path.slice(home.length)}`
    : path
}

/**
 * The question as she would put it, for a surface with buttons: "Can I run `npm publish` in
 * `~/Projects/egirl`? It's gated: <reason>." Deterministic, no model.
 */
export function friendlyAsk(request: PermissionRequest, reason: string): string {
  const details = permissionAskDetails(request, reason)
  const where = `\`${tildify(request.workingDir)}\``
  const tool = details.tool ?? 'a tool'
  const wants = clip(details.reason, 200)
  const question = details.command
    ? `Can I run \`${clip(details.command, 300)}\` in ${where}?`
    : `Can I use ${tool} in ${where}?${wants && wants !== tool ? ` (${wants})` : ''}`
  const why = clip(reason, 300).replace(/[.\s]+$/, '')
  return `${question} It's gated: ${why}.`
}

/** What a settled question says underneath it. */
function outcomeLine(
  answer: BrokerAnswer | undefined,
  isWithdrawn: boolean,
  onUnanswered: 'continue' | 'halt',
): string {
  if (!answer) {
    if (isWithdrawn) return 'Answered elsewhere'
    return `⌛ No answer — ${onUnanswered === 'halt' ? 'stopped' : 'denied and carried on'}`
  }
  const by = answer.from ? ` by ${answer.from}` : ''
  const parsed = parsePermissionReply(answer.text)
  if (parsed === 'allow') return `✅ Allowed${by}`
  if (parsed === 'deny') return `🚫 Denied${by}`
  return `🚫 Denied${by}: "${clip(answer.text, 60)}" isn't a clear yes`
}

export interface ChannelApproverDeps {
  /** How this instance names itself in the message. */
  selfName: string
  /** Channel name the broker keys on (discord, xmpp, telegram, matrix). */
  channelName: string
  target: string
  channel: OutboundChannel
  broker: ReplyBroker
  timeoutMs: number
  /** What an unanswered request comes to, for the settled question. Default `continue`. */
  onUnanswered?: 'continue' | 'halt'
}

export function channelApprover(deps: ChannelApproverDeps): PermissionApprover {
  const { channel, channelName, target, broker, timeoutMs } = deps
  const say = async (text: string): Promise<void> => {
    await channel
      .send(target, text)
      .catch((e) => log.warn('permissions', `Could not send to ${channelName}:${target}: ${e}`))
  }
  return labeled(`${channelName}:${target}`, async (request, reason, signal) => {
    if (signal?.aborted) return undefined
    // Our own handle too, so a failed send can withdraw the parked ask.
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // Park BEFORE sending so a fast reply cannot race past the broker. Named, so a button
      // press answers this ask and not whichever is oldest on the target.
      const askId = crypto.randomUUID()
      const pending = broker.awaitAnswer(channelName, target, timeoutMs, local.signal, askId)
      const question = friendlyAsk(request, reason)
      let posted: ChoiceMessage | undefined
      try {
        if (channel.askChoice) {
          posted = await channel.askChoice(target, {
            askId,
            text: `${question}\n-# expires in ${formatWait(timeoutMs)}`,
            choices: [
              { reply: 'yes', label: 'Allow', style: 'success' },
              { reply: 'no', label: 'Deny', style: 'danger' },
            ],
            ...(request.sessionId && { sessionId: request.sessionId }),
          })
        } else {
          await channel.send(
            target,
            `${deps.selfName}: ${describeRequest(request, reason)}. Reply yes to allow or no to deny (expires in ${formatWait(timeoutMs)}).`,
          )
        }
      } catch (e) {
        log.warn('permissions', `Could not ask ${channelName}:${target} for approval: ${e}`)
        local.abort()
        return undefined
      }
      const answer = await pending
      const result =
        answer === undefined
          ? undefined
          : parsePermissionReply(answer.text) === 'allow'
            ? 'allow'
            : 'deny'
      if (posted) {
        // The question itself becomes the record: what was asked, and how it ended.
        const outcome = outcomeLine(
          answer,
          signal?.aborted === true,
          deps.onUnanswered ?? 'continue',
        )
        await posted
          .settle(`${question}\n${outcome}`)
          .catch((e) => log.warn('permissions', `Could not update the ask on ${channelName}: ${e}`))
        return result
      }
      if (answer === undefined) {
        await say(signal?.aborted ? 'Answered elsewhere.' : 'Expired, treated as no answer.')
        return undefined
      }
      if (result === 'allow') {
        await say('Allowed.')
        return 'allow'
      }
      await say(
        parsePermissionReply(answer.text) === 'deny'
          ? 'Denied.'
          : `Didn't understand "${clip(answer.text, 60)}", taken as no. Denied.`,
      )
      return 'deny'
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  })
}

/**
 * The chat approver for this process, when `escalation.to` names a channel it has connected.
 * Undefined otherwise (unset, the console, which has its own approver, or a channel this
 * process cannot send on), with a warning for the last so the gap is visible.
 */
export function escalationChannelApprover(
  config: Pick<RuntimeConfig, 'permissionSupervisor' | 'source'>,
  outbound: Map<string, OutboundChannel>,
  broker: ReplyBroker,
): PermissionApprover | undefined {
  const { to, timeoutMs, onUnanswered } = config.permissionSupervisor.escalation
  if (!to) return undefined
  const parsed = parseReportTarget(to)
  if (!parsed || parsed.kind !== 'channel' || parsed.channel === 'console') return undefined
  const channel = outbound.get(parsed.channel)
  if (!channel) {
    log.warn(
      'permissions',
      `[permission_supervisor.escalation] to = "${to}": channel "${parsed.channel}" is not connected in this process, so gated requests are not sent there`,
    )
    return undefined
  }
  log.info('permissions', `Gated permission requests go to ${to}`)
  return channelApprover({
    selfName: config.source.instance ?? 'egirl',
    channelName: parsed.channel,
    target: parsed.target,
    channel,
    broker,
    timeoutMs,
    onUnanswered,
  })
}
