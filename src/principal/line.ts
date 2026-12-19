import { sendCardOrText } from '../channels/rich'
import type { RichCard } from '../channels/types'
import type { ReportChannel, ReportTarget } from '../report/tool'
import { log } from '../util/logger'
import type { PrincipalRateLimit } from './rate-limit'

/**
 * The instance's line to its principal: the fixed `[principal]` address and its fallback, the
 * shared hourly limit, and the halt switch. message_principal sends through it, and so do
 * reminders (src/tasks/reminder.ts), so both reach the same person the same way and count
 * against the same limit.
 */

export interface PrincipalAddress {
  target: ReportTarget
  /** As configured, for messages and logs. */
  raw: string
}

export type PrincipalDelivery =
  | { kind: 'sent'; address: string }
  | { kind: 'halted' }
  | { kind: 'limited'; sent: number; retryInMs: number }
  | { kind: 'failed'; errors: string[] }

export interface PrincipalLine {
  selfName: string
  /** Whether any of the principal's addresses has a connected channel in this process. */
  isReachable(): boolean
  /** Take a slot of the hourly limit, then send the card to the first address that takes it. */
  deliver(card: RichCard): Promise<PrincipalDelivery>
}

/** Run `attempt` on each address in turn until one sends; the errors when none does. */
export async function firstThatSends<T>(
  addresses: PrincipalAddress[],
  outbound: Map<string, ReportChannel>,
  attempt: (channel: ReportChannel, address: PrincipalAddress) => Promise<T>,
): Promise<{ sent: T; address: PrincipalAddress } | { errors: string[] }> {
  const errors: string[] = []
  for (const address of addresses) {
    const channel = outbound.get(address.target.channel)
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

export interface PrincipalLineDeps {
  to: PrincipalAddress
  fallback?: PrincipalAddress
  selfName: string
  outbound: Map<string, ReportChannel>
  rateLimit: PrincipalRateLimit
  halt?: { isHalted(): boolean }
}

export function createPrincipalLine(deps: PrincipalLineDeps): PrincipalLine {
  const addresses = [deps.to, ...(deps.fallback ? [deps.fallback] : [])]
  return {
    selfName: deps.selfName,
    isReachable: () => addresses.some((a) => deps.outbound.has(a.target.channel)),
    async deliver(card) {
      if (deps.halt?.isHalted()) return { kind: 'halted' }
      const slot = deps.rateLimit.take()
      if (!slot.ok) return { kind: 'limited', sent: slot.sent, retryInMs: slot.retryInMs }
      const result = await firstThatSends(addresses, deps.outbound, (channel, address) =>
        sendCardOrText(channel, address.target.target, card),
      )
      if ('errors' in result) return { kind: 'failed', errors: result.errors }
      return { kind: 'sent', address: result.address.raw }
    },
  }
}
