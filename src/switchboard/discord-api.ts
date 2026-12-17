/**
 * The handful of Discord REST calls the switchboard makes, over an injectable fetch so tests run
 * against a fake Discord. Bot-authenticated calls carry the bot token; webhook executes carry
 * the webhook's own token in the URL. Neither ever appears in an error or a log line: errors
 * name the route with the token cut out.
 */

const DISCORD_API = 'https://discord.com/api/v10'
/** Text channel, in Discord's channel type numbering. */
const GUILD_TEXT = 0
/** Give up on a rate-limited call after this many waits. */
const MAX_RATE_LIMIT_RETRIES = 3

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export class DiscordHttpError extends Error {
  constructor(
    readonly status: number,
    /** Discord's JSON error code (10003 unknown channel, 10015 unknown webhook ...), when sent. */
    readonly code: number | undefined,
    route: string,
    detail: string,
  ) {
    super(`Discord ${status} on ${route}: ${detail.slice(0, 200)}`)
  }
}

export interface WebhookMessage {
  content: string
  username?: string
  avatar_url?: string
  allowed_mentions?: { parse: string[] }
}

export interface DiscordApi {
  createChannel(guildId: string, name: string, parentId: string): Promise<{ id: string }>
  /** Undefined when the channel is gone. */
  getChannel(channelId: string): Promise<{ id: string } | undefined>
  createWebhook(channelId: string, name: string): Promise<{ id: string; token: string }>
  /** Undefined when the webhook is gone. */
  getWebhook(webhookId: string): Promise<{ id: string; channelId: string } | undefined>
  triggerTyping(channelId: string): Promise<void>
  executeWebhook(id: string, token: string, message: WebhookMessage): Promise<{ id: string }>
  editWebhookMessage(id: string, token: string, messageId: string, content: string): Promise<void>
  deleteWebhookMessage(id: string, token: string, messageId: string): Promise<void>
}

export function createDiscordApi(
  botToken: string,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): DiscordApi {
  /** `route` is the path as logged; `path` may hold a webhook token. */
  async function call(
    method: string,
    path: string,
    route: string,
    opts: { body?: unknown; isBot?: boolean } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {}
    if (opts.isBot !== false) headers.Authorization = `Bot ${botToken}`
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(`${DISCORD_API}${path}`, {
        method,
        headers,
        ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
      })
      if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const data = (await res.json().catch(() => ({}))) as { retry_after?: number }
        await sleep(Math.ceil((data.retry_after ?? 1) * 1000))
        continue
      }
      if (res.ok) return res
      const text = await res.text().catch(() => '')
      let code: number | undefined
      try {
        code = (JSON.parse(text) as { code?: number }).code
      } catch {}
      throw new DiscordHttpError(res.status, code, `${method} ${route}`, text)
    }
  }

  const missing = (e: unknown): boolean => e instanceof DiscordHttpError && e.status === 404

  return {
    async createChannel(guildId, name, parentId) {
      const res = await call('POST', `/guilds/${guildId}/channels`, `/guilds/${guildId}/channels`, {
        body: { name, type: GUILD_TEXT, parent_id: parentId },
      })
      const data = (await res.json()) as { id: string }
      return { id: data.id }
    },

    async getChannel(channelId) {
      try {
        const res = await call('GET', `/channels/${channelId}`, `/channels/${channelId}`)
        const data = (await res.json()) as { id: string }
        return { id: data.id }
      } catch (e) {
        if (missing(e)) return undefined
        throw e
      }
    },

    async createWebhook(channelId, name) {
      const route = `/channels/${channelId}/webhooks`
      const res = await call('POST', route, route, { body: { name } })
      const data = (await res.json()) as { id: string; token?: string }
      if (!data.token) throw new Error(`Discord returned webhook ${data.id} without a token`)
      return { id: data.id, token: data.token }
    },

    async getWebhook(webhookId) {
      try {
        const res = await call('GET', `/webhooks/${webhookId}`, `/webhooks/${webhookId}`)
        const data = (await res.json()) as { id: string; channel_id: string }
        return { id: data.id, channelId: data.channel_id }
      } catch (e) {
        if (missing(e)) return undefined
        throw e
      }
    },

    async triggerTyping(channelId) {
      const route = `/channels/${channelId}/typing`
      await call('POST', route, route)
    },

    async executeWebhook(id, token, message) {
      const res = await call('POST', `/webhooks/${id}/${token}?wait=true`, `/webhooks/${id}/…`, {
        body: message,
        isBot: false,
      })
      const data = (await res.json()) as { id: string }
      return { id: data.id }
    },

    async editWebhookMessage(id, token, messageId, content) {
      await call(
        'PATCH',
        `/webhooks/${id}/${token}/messages/${messageId}`,
        `/webhooks/${id}/…/messages/${messageId}`,
        { body: { content, allowed_mentions: { parse: [] } }, isBot: false },
      )
    },

    async deleteWebhookMessage(id, token, messageId) {
      await call(
        'DELETE',
        `/webhooks/${id}/${token}/messages/${messageId}`,
        `/webhooks/${id}/…/messages/${messageId}`,
        { isBot: false },
      )
    },
  }
}
