/**
 * The switchboard's turn: a Discord message in an agent's channel becomes a /chat turn on that
 * agent's API, and the reply comes back through the channel's webhook under the agent's name.
 *
 * Bots and webhooks (our own posts included) are never forwarded, and neither is anyone off
 * the allow list: they are ignored silently, as the Discord channel ignores them. The session
 * is one per channel, `switchboard:<channel id>`, so a channel is one conversation.
 */

import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { runAgentTurn } from './agent-client'
import type { SwitchboardAgent, SwitchboardConfig } from './config'
import type { DiscordApi, FetchFn } from './discord-api'
import type { InboundMessage } from './gateway'
import { type Persona, startLiveReply } from './live-reply'
import type { AgentRoute } from './store'

/** Discord's typing indicator lasts about ten seconds; refresh a little before it lapses. */
const TYPING_REFRESH_MS = 8000

export interface SwitchboardDeps {
  config: Pick<SwitchboardConfig, 'allowedUsers' | 'ownerUsers'>
  /** Each provisioned agent with its route and the token for its API. */
  agents: Array<{ agent: SwitchboardAgent; route: AgentRoute; apiToken: string }>
  api: DiscordApi
  /** For the agents' APIs. */
  fetchFn?: FetchFn
  editIntervalMs?: number
  typingRefreshMs?: number
}

export function sessionIdFor(channelId: string): string {
  return `switchboard:${channelId}`
}

export function personaOf(agent: SwitchboardAgent): Persona {
  return {
    username: agent.displayName ?? agent.name,
    ...(agent.avatarUrl && { avatarUrl: agent.avatarUrl }),
  }
}

export function createSwitchboard(deps: SwitchboardDeps): {
  handleMessage(message: InboundMessage): Promise<void>
} {
  const byChannel = new Map(deps.agents.map((a) => [a.route.channelId, a]))
  const allowed = new Set(deps.config.allowedUsers)
  const owners = new Set(deps.config.ownerUsers)

  async function handleMessage(message: InboundMessage): Promise<void> {
    const entry = byChannel.get(message.channelId)
    if (!entry) return
    if (message.isBot || message.webhookId) return
    if (!allowed.has(message.authorId)) {
      log.debug('switchboard', `Ignoring message from non-allowed user ${message.authorId}`)
      return
    }
    const text = message.content.trim()
    if (!text) return

    const { agent, route, apiToken } = entry
    log.info('switchboard', `${message.authorName} → ${agent.name}: ${text.slice(0, 100)}`)
    const webhook = { id: route.webhookId, token: route.webhookToken }
    const persona = personaOf(agent)
    const live = startLiveReply({
      api: deps.api,
      webhook,
      persona,
      ...(deps.editIntervalMs !== undefined && { editIntervalMs: deps.editIntervalMs }),
    })
    const stopTyping = keepTyping(deps.api, route.channelId, deps.typingRefreshMs)
    let streamed = ''
    try {
      const result = await runAgentTurn(
        {
          apiUrl: agent.apiUrl,
          token: apiToken,
          sessionId: sessionIdFor(route.channelId),
          message: text,
          caller: {
            userId: message.authorId,
            name: message.authorName,
            allowed: true,
            owner: owners.has(message.authorId),
          },
          onText: (t) => {
            streamed = t
            live.update(t)
          },
        },
        deps.fetchFn,
      )
      // Stopped with nothing written: the stop was the answer.
      const isSilent = result.aborted && !result.content.trim()
      await live.finish(isSilent ? '' : result.content.trim() || '(empty response)')
    } catch (error) {
      const reason = errorMessage(error)
      log.error('switchboard', `${agent.name}: turn failed: ${reason}`)
      await live.finish(streamed).catch(() => {})
      await deps.api
        .executeWebhook(webhook.id, webhook.token, {
          content: `⚠️ ${reason}`.slice(0, 2000),
          username: persona.username,
          ...(persona.avatarUrl && { avatar_url: persona.avatarUrl }),
          allowed_mentions: { parse: [] },
        })
        .catch((e) => log.warn('switchboard', `Could not post the error: ${errorMessage(e)}`))
    } finally {
      stopTyping()
    }
  }

  return { handleMessage }
}

/** The bot's typing indicator in the channel until the returned function is called. Cosmetic. */
function keepTyping(api: DiscordApi, channelId: string, refreshMs = TYPING_REFRESH_MS): () => void {
  const type = () => {
    api
      .triggerTyping(channelId)
      .catch((e) => log.debug('switchboard', `typing: ${errorMessage(e)}`))
  }
  type()
  const timer = setInterval(type, refreshMs)
  return () => clearInterval(timer)
}
