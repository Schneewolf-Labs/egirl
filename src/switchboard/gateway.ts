/**
 * Where inbound messages come from. In production that is the bot's discord.js gateway
 * connection, with the intents the Discord channel uses for guild messages (Guilds,
 * GuildMessages, MessageContent); tests hand the switchboard a fake that emits messages itself.
 */

import { log } from '../util/logger'
import { loadOptionalDep } from '../util/optional-dep'

export interface InboundMessage {
  channelId: string
  content: string
  authorId: string
  /** Display name, for logs and the relayed caller. */
  authorName: string
  isBot: boolean
  /** Set when a webhook posted it, our own included. */
  webhookId?: string
}

export interface Gateway {
  onMessage(handler: (message: InboundMessage) => void): void
  start(): Promise<void>
  stop(): Promise<void>
}

type DiscordJs = typeof import('discord.js')

export function createDiscordGateway(botToken: string): Gateway {
  const handlers: Array<(message: InboundMessage) => void> = []
  let client: import('discord.js').Client | undefined

  return {
    onMessage(handler) {
      handlers.push(handler)
    },

    async start() {
      const discord = await loadOptionalDep<DiscordJs>('discord.js', 'the switchboard')
      const c = new discord.Client({
        intents: [
          discord.GatewayIntentBits.Guilds,
          discord.GatewayIntentBits.GuildMessages,
          discord.GatewayIntentBits.MessageContent,
        ],
        // The bot itself never pings anyone; replies go out through webhooks with their own
        // allowed_mentions.
        allowedMentions: { parse: [] },
      })
      client = c
      c.once(discord.Events.ClientReady, (ready) => {
        log.info('switchboard', `Connected to Discord as ${ready.user.tag}`)
      })
      c.on(discord.Events.MessageCreate, (m) => {
        const message: InboundMessage = {
          channelId: m.channelId,
          content: m.content,
          authorId: m.author.id,
          authorName: m.member?.displayName ?? m.author.displayName ?? m.author.username,
          isBot: m.author.bot,
          ...(m.webhookId && { webhookId: m.webhookId }),
        }
        for (const handler of handlers) handler(message)
      })
      c.on(discord.Events.Error, (error) =>
        log.error('switchboard', 'Discord client error:', error),
      )
      await c.login(botToken)
    },

    async stop() {
      await client?.destroy()
      client = undefined
    },
  }
}
