/**
 * [switchboard] as the process uses it. Tokens stay env var *names* here: they are read once, in
 * `egirl switchboard`, so a config dump or a log line can never carry one.
 */

export interface SwitchboardAgent {
  name: string
  /** Base URL of the agent's egirl API, no trailing slash. */
  apiUrl: string
  /** Env var holding the token the switchboard presents to that API (its EGIRL_RELAY_TOKEN). */
  apiTokenEnv: string
  displayName?: string
  avatarUrl?: string
}

export interface SwitchboardConfig {
  /** Env var holding the bot token. */
  tokenEnv: string
  guildId: string
  /** Category new agent channels are created in. */
  newCategoryId: string
  /** Discord user ids whose messages are forwarded; everyone else is ignored. */
  allowedUsers: string[]
  /** Of those, the ones an agent treats as its owner (owner-only commands). */
  ownerUsers: string[]
  agents: SwitchboardAgent[]
}

export const DEFAULT_SWITCHBOARD_TOKEN_ENV = 'EGIRL_SWITCHBOARD_TOKEN'

interface SwitchboardToml {
  token_env?: string
  guild_id: string
  new_category_id: string
  allowed_users?: string[]
  owner_users?: string[]
  agents?: Array<{
    name: string
    api_url: string
    api_token_env: string
    display_name?: string
    avatar_url?: string
  }>
}

export function resolveSwitchboardConfig(toml: SwitchboardToml): SwitchboardConfig {
  const agents = (toml.agents ?? []).map((a) => ({
    name: a.name,
    apiUrl: a.api_url.replace(/\/+$/, ''),
    apiTokenEnv: a.api_token_env,
    ...(a.display_name && { displayName: a.display_name }),
    ...(a.avatar_url && { avatarUrl: a.avatar_url }),
  }))
  const seen = new Set<string>()
  for (const a of agents) {
    if (seen.has(a.name)) throw new Error(`[switchboard] agent "${a.name}" is listed twice`)
    seen.add(a.name)
  }
  const ownerUsers = toml.owner_users ?? []
  return {
    tokenEnv: toml.token_env ?? DEFAULT_SWITCHBOARD_TOKEN_ENV,
    guildId: toml.guild_id,
    newCategoryId: toml.new_category_id,
    // An owner is always allowed: the owner list need not be repeated in the allow list.
    allowedUsers: [...new Set([...(toml.allowed_users ?? []), ...ownerUsers])],
    ownerUsers,
    agents,
  }
}
