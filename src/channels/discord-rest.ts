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
 * Also `egirl api`'s Discord for everything else that sends there (report, message_principal,
 * task notices), and message_principal's Discord in serve too: unlike the gateway's send, a
 * refusal here throws, so the caller can fall back, and nobody is pinged by what it posts.
 *
 * The target is a Discord channel id (a DM channel's id included), or `dm:<user id>` for a DM to
 * that user: the DM channel is opened (or found; Discord returns the same one) over REST, and
 * `replyTarget` names it, because replies are keyed on the channel a message arrived in. The
 * allow-list keyword `dm` (a task stored with it as its target) is a DM to the first owner.
 */

import type { RuntimeConfig } from '../config'
import { parseReportTarget } from '../report/tool'
import { log } from '../util/logger'
import { splitKeepingFences } from './chunk'
import { formatDiscordMarkdown } from './discord-markdown'
import { DM_TARGET, DM_TARGET_NO_OWNER } from './discord-target'
import { resolveTarget } from './spine'
import type { OutboundChannel } from './types'

const DISCORD_API = 'https://discord.com/api/v10'
const MAX_MESSAGE_LENGTH = 2000

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export class DiscordRestOutbound implements OutboundChannel {
  readonly name = 'discord'

  constructor(
    private token: string,
    private fetchFn: FetchFn = (url, init) => fetch(url, init),
    /**
     * A user id to ping on a channel target (message_principal's `[principal] mention`): the
     * message leads with `<@id>`, and that user is the only mention Discord honors. Never on a
     * `dm:` target, where the message reaches them anyway.
     */
    private mention?: string,
    /** `owner_users[0]`: where a message addressed to the keyword `dm` goes. */
    private owner?: string,
  ) {}

  /** DM channel id per user id; Discord hands back the same channel every time. */
  private dmChannels = new Map<string, string>()

  /** Throws when Discord refuses: a caller waiting on a reply needs to know nothing was sent. */
  async send(to: string, body: string): Promise<void> {
    const resolved = resolveTarget('discord', to, undefined, 'no default channel')
    if (!resolved) throw new Error('no Discord channel to send to')
    if (resolved === DM_TARGET && !this.owner) {
      log.warn('discord', DM_TARGET_NO_OWNER)
      return
    }
    const target = resolved === DM_TARGET ? `dm:${this.owner}` : resolved
    const channelId = await this.replyTarget(target)
    const ping = this.mention && !target.startsWith('dm:') ? this.mention : undefined
    const formatted = formatDiscordMarkdown(body)
    const content = (ping ? `<@${ping}> ${formatted}` : formatted).trim() || '(empty response)'
    for (const chunk of splitKeepingFences(content, MAX_MESSAGE_LENGTH)) {
      await this.post(channelId, chunk, ping)
    }
  }

  /** The channel a target's messages go to and its replies arrive in. */
  async replyTarget(to: string): Promise<string> {
    const userId = /^dm:(\d+)$/.exec(to)?.[1]
    if (!userId) return to
    const known = this.dmChannels.get(userId)
    if (known) return known
    const res = await this.fetchFn(`${DISCORD_API}/users/@me/channels`, {
      method: 'POST',
      headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: userId }),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Discord ${res.status} opening a DM with ${userId}: ${detail.slice(0, 200)}`)
    }
    const id = ((await res.json()) as { id?: unknown }).id
    if (typeof id !== 'string') throw new Error(`Discord opened no DM channel with ${userId}`)
    this.dmChannels.set(userId, id)
    return id
  }

  private async post(channelId: string, content: string, ping?: string): Promise<void> {
    await this.postMessage(channelId, content, ping ? [ping] : [])
  }

  /**
   * Post one message (at most 2000 characters) and return its id. Nobody is pinged by what it
   * quotes: no @everyone, @here, role or user mention, save the users in `allowedUsers`.
   */
  async postMessage(
    channelId: string,
    content: string,
    allowedUsers: readonly string[] = [],
  ): Promise<string> {
    const allowedMentions =
      allowedUsers.length > 0 ? { parse: [], users: [...allowedUsers] } : { parse: [] }
    const message = await this.call('POST', `/channels/${encodeURIComponent(channelId)}/messages`, {
      content,
      allowed_mentions: allowedMentions,
    })
    return typeof message.id === 'string' ? message.id : ''
  }

  /** A channel's (or thread's) kind, parent and guild: what a post_to_room thread is checked by. */
  async getChannel(channelId: string): Promise<DiscordChannelInfo> {
    const channel = await this.call('GET', `/channels/${encodeURIComponent(channelId)}`)
    return {
      id: typeof channel.id === 'string' ? channel.id : channelId,
      type: typeof channel.type === 'number' ? channel.type : -1,
      ...(typeof channel.parent_id === 'string' && { parentId: channel.parent_id }),
      ...(typeof channel.guild_id === 'string' && { guildId: channel.guild_id }),
    }
  }

  /** Start a thread from a message; returns the thread's id. */
  async startThread(channelId: string, messageId: string, name: string): Promise<string> {
    const thread = await this.call(
      'POST',
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`,
      { name: name.slice(0, 100) },
    )
    if (typeof thread.id !== 'string') throw new Error('Discord started no thread')
    return thread.id
  }

  /** One REST call with the bot token; throws on a refusal, naming the status. */
  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(`${DISCORD_API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${this.token}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Discord ${res.status}: ${detail.slice(0, 200)}`)
    }
    const json = (await res.json().catch(() => ({}))) as unknown
    return typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {}
  }
}

/** What getChannel reads of a Discord channel. */
export interface DiscordChannelInfo {
  id: string
  /** Discord's channel type; 10, 11 and 12 are threads. */
  type: number
  parentId?: string
  guildId?: string
}

export function createDiscordRestOutbound(
  token: string,
  fetchFn?: FetchFn,
  mention?: string,
  owner?: string,
): DiscordRestOutbound {
  return new DiscordRestOutbound(token, fetchFn, mention, owner)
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

/** Send-only Discord whenever a bot token is configured: `egirl api`'s Discord outbound. */
export function discordRestOutbound(
  config: Pick<RuntimeConfig, 'channels'>,
  fetchFn?: FetchFn,
): DiscordRestOutbound | undefined {
  const discord = config.channels.discord
  return discord?.token
    ? createDiscordRestOutbound(discord.token, fetchFn, undefined, discord.ownerUsers?.[0])
    : undefined
}

/**
 * message_principal's Discord, in serve and api alike: send-only over REST, pinging
 * `[principal] mention` on a channel target. Its own instance, so nothing else that sends to
 * Discord (report, task notices, gated requests) pings anyone.
 */
export function principalDiscordOutbound(
  config: Pick<RuntimeConfig, 'channels' | 'principal'>,
  fetchFn?: FetchFn,
): DiscordRestOutbound | undefined {
  const discord = config.channels.discord
  return discord?.token
    ? createDiscordRestOutbound(
        discord.token,
        fetchFn,
        config.principal?.mention,
        discord.ownerUsers?.[0],
      )
    : undefined
}
