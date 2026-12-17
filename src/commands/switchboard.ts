import { join } from 'node:path'
import type { RuntimeConfig } from '../config'
import type { SwitchboardConfig } from '../switchboard/config'
import { createDiscordApi, type DiscordApi, type FetchFn } from '../switchboard/discord-api'
import { createDiscordGateway, type Gateway } from '../switchboard/gateway'
import { provisionAll } from '../switchboard/provision'
import { SwitchboardStore } from '../switchboard/store'
import { createSwitchboard } from '../switchboard/switchboard'
import { applyLogLevel } from '../util/args'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { onShutdown } from './runtime'

export interface SwitchboardStartOptions {
  env: Record<string, string | undefined>
  /** Where switchboard.db lives: the instance's workspace. */
  stateDir: string
  /** Fakes for tests; default the real Discord REST API and gateway. */
  api?: DiscordApi
  gateway?: Gateway
  /** For the agents' APIs. */
  fetchFn?: FetchFn
  editIntervalMs?: number
  typingRefreshMs?: number
}

export interface RunningSwitchboard {
  store: SwitchboardStore
  stop(): Promise<void>
}

/**
 * Provision every agent's channel and webhook, then relay messages until stopped. Tokens are
 * read from the env vars the config names; a missing one is named in the error, never shown.
 */
export async function startSwitchboard(
  config: SwitchboardConfig,
  opts: SwitchboardStartOptions,
): Promise<RunningSwitchboard> {
  const botToken = opts.env[config.tokenEnv]
  if (!botToken && (!opts.api || !opts.gateway)) {
    throw new Error(`${config.tokenEnv} is not set: the switchboard needs its bot token there`)
  }
  const agentTokens = new Map<string, string>()
  for (const agent of config.agents) {
    const token = opts.env[agent.apiTokenEnv]
    if (!token) {
      throw new Error(`${agent.apiTokenEnv} is not set: the API token for agent "${agent.name}"`)
    }
    agentTokens.set(agent.name, token)
  }
  if (config.allowedUsers.length === 0) {
    log.warn('switchboard', 'allowed_users is empty: every message will be ignored')
  }

  const api = opts.api ?? createDiscordApi(botToken ?? '')
  const store = new SwitchboardStore(join(opts.stateDir, 'switchboard.db'))
  const routes = await provisionAll(config.agents, {
    api,
    store,
    guildId: config.guildId,
    categoryId: config.newCategoryId,
  })
  const agents = routes.flatMap((route) => {
    const agent = config.agents.find((a) => a.name === route.agent)
    const apiToken = agentTokens.get(route.agent)
    return agent && apiToken ? [{ agent, route, apiToken }] : []
  })
  log.info('switchboard', `Routing ${agents.length} of ${config.agents.length} agent(s)`)

  const switchboard = createSwitchboard({
    config,
    agents,
    api,
    ...(opts.fetchFn && { fetchFn: opts.fetchFn }),
    ...(opts.editIntervalMs !== undefined && { editIntervalMs: opts.editIntervalMs }),
    ...(opts.typingRefreshMs !== undefined && { typingRefreshMs: opts.typingRefreshMs }),
  })
  const gateway = opts.gateway ?? createDiscordGateway(botToken ?? '')
  gateway.onMessage((message) => {
    switchboard
      .handleMessage(message)
      .catch((error) => log.error('switchboard', `Message handling failed: ${errorMessage(error)}`))
  })
  await gateway.start()

  return {
    store,
    async stop() {
      await gateway.stop()
      store.close()
    },
  }
}

/** `egirl switchboard`: one Discord bot speaking for many agents. See docs/switchboard.md. */
export async function runSwitchboard(config: RuntimeConfig, args: string[]): Promise<void> {
  applyLogLevel(args)
  if (!config.switchboard) {
    console.error('Error: switchboard not configured. Add [switchboard] to egirl.toml.')
    process.exit(1)
  }
  const running = await startSwitchboard(config.switchboard, {
    env: process.env,
    stateDir: config.workspace.path,
  })
  onShutdown(() => running.stop())
}
