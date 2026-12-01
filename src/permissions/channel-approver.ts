/**
 * A gated permission request, put to a human on a chat channel (Discord, XMPP, Telegram,
 * Matrix) at `[permission_supervisor.escalation] to`.
 *
 * Rides the report tool's machinery rather than a parallel one: the outbound send, then the
 * ReplyBroker for the blocking half, shared across processes through the workspace's asks.db.
 * The broker keys a reply on (channel, target), and the target is the room the message arrived
 * in, not its sender: in a shared channel or room any member the channel lets through can
 * answer. Point `to` at a DM or a private room (docs/permissions.md).
 *
 * Fail closed: only a clear yes allows. Anything else that comes back is a no.
 */

import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import type { ReplyBroker } from '../report/broker'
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

export interface ChannelApproverDeps {
  /** How this instance names itself in the message. */
  selfName: string
  /** Channel name the broker keys on (discord, xmpp, telegram, matrix). */
  channelName: string
  target: string
  channel: OutboundChannel
  broker: ReplyBroker
  timeoutMs: number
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
      // Park BEFORE sending so a fast reply cannot race past the broker.
      const pending = broker.awaitReply(channelName, target, timeoutMs, local.signal)
      try {
        await channel.send(
          target,
          `${deps.selfName}: ${describeRequest(request, reason)}. Reply yes to allow or no to deny (expires in ${formatWait(timeoutMs)}).`,
        )
      } catch (e) {
        log.warn('permissions', `Could not ask ${channelName}:${target} for approval: ${e}`)
        local.abort()
        return undefined
      }
      const reply = await pending
      if (reply === undefined) {
        await say(signal?.aborted ? 'Answered elsewhere.' : 'Expired, treated as no answer.')
        return undefined
      }
      const answer = parsePermissionReply(reply)
      if (answer === 'allow') {
        await say('Allowed.')
        return 'allow'
      }
      await say(
        answer === 'deny'
          ? 'Denied.'
          : `Didn't understand "${clip(reply, 60)}", taken as no. Denied.`,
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
  const { to, timeoutMs } = config.permissionSupervisor.escalation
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
  })
}
