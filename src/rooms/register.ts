import { join } from 'node:path'
import type { DiscordRestOutbound } from '../channels/discord-rest'
import type { RuntimeConfig } from '../config'
import type { ToolExecutor } from '../tools'
import type { StoreSchema } from '../util/db'
import { HourlyLimit } from '../util/hourly-limit'
import { log } from '../util/logger'
import { createRoomsTool, type RoomsToolDeps } from './tool'

const ROOMS_SCHEMA: StoreSchema = { name: 'room posts', version: 1 }

/**
 * Register post_to_room from `[[rooms]]`, if any survived validation (src/config/rooms.ts).
 * Called by serve and api alike with a send-only Discord REST outbound; the per-room count is in
 * the workspace's rooms.db, shared between them. Returns that count's handle when registered,
 * for a caller that has to close it (a test removing the workspace).
 */
export function registerRoomsTool(
  config: RuntimeConfig,
  toolExecutor: ToolExecutor,
  discord: DiscordRestOutbound | undefined,
  options: { halt?: RoomsToolDeps['halt'] } = {},
): HourlyLimit | undefined {
  if (!config.rooms) return undefined
  if (!discord) {
    log.warn(
      'rooms',
      '[[rooms]] is set but there is no Discord bot token in this process; post_to_room is not registered',
    )
    return undefined
  }
  const limit = new HourlyLimit(join(config.workspace.path, 'rooms.db'), ROOMS_SCHEMA, 'room_posts')
  toolExecutor.register(
    createRoomsTool({
      rooms: config.rooms,
      members: config.team?.members ?? {},
      discord,
      limit,
      ...(options.halt && { halt: options.halt }),
    }),
  )
  log.info(
    'rooms',
    `post_to_room registered → ${config.rooms.map((r) => `${r.name} (${r.channelId})`).join(', ')}`,
  )
  return limit
}
