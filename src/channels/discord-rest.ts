/**
 * Send-only Discord, over Discord's REST API with the bot token: no gateway login, so it runs
 * beside `egirl serve` (which holds the bot's gateway connection) without taking it over.
 *
 * Used by `egirl cli` and `egirl api` to put a gated permission request to the Discord channel
 * at `[permission_supervisor.escalation] to`. The reply is heard by serve, whose gateway sees the
 * channel, and reaches the waiting process through the workspace's shared asks.db ReplyBroker,
 * exactly as Matrix works for the CLI. If serve is not running nobody hears the reply, and the
 * request times out as unanswered.
 *
 * The target is a Discord channel id (a DM channel's id included): replies are keyed on the
 * channel the message arrived in, so a user id would never be matched.
 */

import type { RuntimeConfig } from '../config'
import { parseReportTarget } from '../report/tool'
import { deliver, resolveTarget } from './spine'
import type { OutboundChannel } from './types'

const DISCORD_API = 'https://discord.com/api/v10'
const MAX_MESSAGE_LENGTH = 2000

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export class DiscordRestOutbound implements OutboundChannel {
  readonly name = 'discord'

  constructor(
    private token: string,
    private fetchFn: FetchFn = (url, init) => fetch(url, init),
  ) {}

  /** Throws when Discord refuses: a caller waiting on a reply needs to know nothing was sent. */
  async send(to: string, body: string): Promise<void> {
    const channelId = resolveTarget('discord', to, undefined, 'no default channel')
    if (!channelId) throw new Error('no Discord channel to send to')
    await deliver(
      { maxLength: MAX_MESSAGE_LENGTH, send: (chunk) => this.post(channelId, chunk) },
      body,
    )
  }

  private async post(channelId: string, content: string): Promise<void> {
    const res = await this.fetchFn(
      `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
        // Nobody is pinged by what a request quotes.
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      },
    )
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Discord ${res.status}: ${detail.slice(0, 200)}`)
    }
  }
}

export function createDiscordRestOutbound(token: string, fetchFn?: FetchFn): DiscordRestOutbound {
  return new DiscordRestOutbound(token, fetchFn)
}

/**
 * The send-only Discord a process without the gateway (`egirl cli`, `egirl api`) needs for gated
 * requests: when `escalation.to` is a discord target and a bot token is configured. Undefined
 * otherwise, and then escalationChannelApprover warns that discord is not connected here.
 */
export function discordEscalationOutbound(
  config: Pick<RuntimeConfig, 'permissionSupervisor' | 'channels'>,
  fetchFn?: FetchFn,
): DiscordRestOutbound | undefined {
  const { to } = config.permissionSupervisor.escalation
  const token = config.channels.discord?.token
  if (!to || !token) return undefined
  const parsed = parseReportTarget(to)
  if (parsed?.kind !== 'channel' || parsed.channel !== 'discord') return undefined
  return createDiscordRestOutbound(token, fetchFn)
}
