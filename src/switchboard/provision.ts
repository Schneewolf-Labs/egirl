/**
 * Give every configured agent a channel and a webhook, once.
 *
 * Idempotent on restart: a stored route is checked against Discord, and only what is missing is
 * made again. A deleted webhook gets a new one in the same channel; a deleted channel gets a new
 * channel and webhook. Nothing is created for an agent whose route still checks out.
 */

import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { SwitchboardAgent } from './config'
import type { DiscordApi } from './discord-api'
import type { AgentRoute, SwitchboardStore } from './store'

/** The webhook's own name; each post overrides it with the agent's. */
const WEBHOOK_NAME = 'egirl switchboard'

/** A Discord text channel name for an agent: lowercase, dashes, at most 100 characters. */
export function channelNameFor(agent: string): string {
  const slug = agent
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
  return slug || 'agent'
}

export async function provisionAgent(
  agent: SwitchboardAgent,
  deps: { api: DiscordApi; store: SwitchboardStore; guildId: string; categoryId: string },
): Promise<AgentRoute> {
  const { api, store } = deps
  const stored = store.get(agent.name)

  let channelId = stored?.channelId
  if (channelId && !(await api.getChannel(channelId))) {
    log.warn('switchboard', `${agent.name}: channel ${channelId} is gone; making a new one`)
    channelId = undefined
  }
  if (!channelId) {
    channelId = (await api.createChannel(deps.guildId, channelNameFor(agent.name), deps.categoryId))
      .id
    log.info('switchboard', `${agent.name}: created channel ${channelId}`)
  }

  if (stored && stored.channelId === channelId) {
    const hook = await api.getWebhook(stored.webhookId)
    if (hook && hook.channelId === channelId) return stored
    log.warn('switchboard', `${agent.name}: webhook ${stored.webhookId} is gone; making a new one`)
  }

  const hook = await api.createWebhook(channelId, WEBHOOK_NAME)
  const route: AgentRoute = {
    agent: agent.name,
    channelId,
    webhookId: hook.id,
    webhookToken: hook.token,
  }
  store.put(route)
  log.info('switchboard', `${agent.name}: created webhook ${hook.id} in channel ${channelId}`)
  return route
}

/**
 * Provision every agent. One agent failing (a permission missing, Discord down for it) is
 * logged and skipped: the rest still come up.
 */
export async function provisionAll(
  agents: SwitchboardAgent[],
  deps: { api: DiscordApi; store: SwitchboardStore; guildId: string; categoryId: string },
): Promise<AgentRoute[]> {
  const routes: AgentRoute[] = []
  for (const agent of agents) {
    try {
      routes.push(await provisionAgent(agent, deps))
    } catch (error) {
      log.error('switchboard', `${agent.name}: provisioning failed: ${errorMessage(error)}`)
    }
  }
  return routes
}
