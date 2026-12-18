import { log } from '../util/logger'
import type { Room, RuntimeConfig } from './schema'

export const DEFAULT_ROOM_MAX_PER_HOUR = 6

/** A name the agent uses for a room or a team member: lowercase, short, no spaces. */
const SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/
/** A Discord id: a snowflake, digits only. */
const SNOWFLAKE = /^\d{15,21}$/

interface RoomToml {
  name?: string
  to?: string
  max_per_hour?: number
}

interface TeamToml {
  members?: Record<string, string>
}

/** The channel id of a "discord:<channel id>" target, or why it is not one. */
function discordChannel(to: string): { id: string } | { why: string } {
  if (to.startsWith('peer:')) return { why: 'names a peer; a room is a Discord channel' }
  const match = /^discord:(.*)$/.exec(to)
  if (!match) return { why: 'is not a "discord:<channel id>" target' }
  const rest = match[1] ?? ''
  if (rest.startsWith('dm:')) return { why: 'is a DM; a room is a shared channel' }
  if (!SNOWFLAKE.test(rest)) return { why: 'is not a Discord channel id (digits only)' }
  return { id: rest }
}

/**
 * `[[rooms]]`: the shared Discord channels post_to_room may start a conversation in. Each entry
 * needs a unique slug `name` and a `to` of "discord:<channel id>"; a DM, a peer, another chat or
 * a channel that is the agent's own home (`homeChannels`: where it already replies) is warned
 * about and dropped, as is a second entry for a name or a channel. No usable room: undefined,
 * and the tool is not registered.
 */
export function resolveRooms(
  toml: RoomToml[] | undefined,
  homeChannels: readonly string[] = [],
): Room[] | undefined {
  if (!toml || toml.length === 0) return undefined
  const rooms: Room[] = []
  for (const [i, entry] of toml.entries()) {
    const label = `[[rooms]] #${i + 1}${entry.name ? ` "${entry.name}"` : ''}`
    const drop = (why: string): void => log.warn('config', `${label} ${why}; dropped`)
    const name = entry.name?.trim()
    if (!name || !SLUG.test(name)) {
      drop('needs a name: lowercase letters, digits, "-" or "_", up to 32 characters')
      continue
    }
    if (!entry.to) {
      drop('has no `to`')
      continue
    }
    const target = discordChannel(entry.to.trim())
    if ('why' in target) {
      drop(`to = "${entry.to}" ${target.why}`)
      continue
    }
    if (homeChannels.includes(target.id)) {
      drop(`to = "${entry.to}" is this agent's own channel (allowed or passive); it replies there`)
      continue
    }
    if (rooms.some((r) => r.name === name)) {
      drop('repeats a room name')
      continue
    }
    if (rooms.some((r) => r.channelId === target.id)) {
      drop(`to = "${entry.to}" repeats another room's channel`)
      continue
    }
    const max = entry.max_per_hour ?? DEFAULT_ROOM_MAX_PER_HOUR
    if (!Number.isInteger(max) || max < 1) {
      drop(`max_per_hour = ${entry.max_per_hour} is not a whole number of at least 1`)
      continue
    }
    rooms.push({ name, channelId: target.id, maxPerHour: max })
  }
  return rooms.length > 0 ? rooms : undefined
}

/**
 * `[team] members`: the names post_to_room may @mention, each a Discord user id. A name that is
 * not a slug or an id that is not a snowflake is warned about and dropped.
 */
export function resolveTeam(toml: TeamToml | undefined): RuntimeConfig['team'] {
  if (!toml?.members) return undefined
  const members: Record<string, string> = {}
  for (const [rawName, rawId] of Object.entries(toml.members)) {
    const name = rawName.trim()
    const id = String(rawId).trim()
    if (!SLUG.test(name)) {
      log.warn('config', `[team] members: "${rawName}" is not a lowercase name; dropped`)
      continue
    }
    if (!SNOWFLAKE.test(id)) {
      log.warn(
        'config',
        `[team] members.${name} = "${rawId}" is not a Discord user id (digits only); dropped`,
      )
      continue
    }
    members[name] = id
  }
  return Object.keys(members).length > 0 ? { members } : undefined
}
