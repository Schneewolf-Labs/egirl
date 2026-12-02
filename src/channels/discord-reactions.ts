import {
  DEFAULT_REACTIONS,
  type ReactionSets,
  type ReactionState,
  reactionKey,
} from '../config/discord-reactions'
import { log } from '../util/logger'
import type { Surface } from './spine'

/** The slice of a discord.js Message the acks touch. */
export interface ReactableMessage {
  react(emoji: string): Promise<unknown>
  reactions: {
    cache: { get(key: string): { users: { remove(userId: string): Promise<unknown> } } | undefined }
  }
}

export interface ReactionAckOptions {
  sets: ReactionSets
  /** The bot's own user id, for removing its working reaction. */
  botId: () => string | undefined
  /** Injectable for tests; defaults to Math.random. */
  rng?: () => number
}

/** The acks, plus the model's own reaction on the same message (Surface.react). */
export type ReactionAck = NonNullable<Surface['ack']> & { react(emoji: string): Promise<void> }

/**
 * Acknowledgement reactions on the triggering message: one emoji picked at random from the
 * working set while she works, swapped for one from the done set when the reply lands (or none,
 * with `done = []`) or from the failed set if the turn errored. Randomness is only ever within a
 * state, so the state itself always reads at a glance.
 *
 * The working pick is remembered for this message so it is the one removed. A rejected react()
 * (an unknown or out-of-guild custom emoji) is retried once with the state's default. All
 * cosmetic: nothing here throws -- except react(), the model's own reaction, whose caller wants
 * to know it failed. Reacting with the working emoji keeps it: it is hers now, not the ack's.
 */
export function reactionAck(message: ReactableMessage, opts: ReactionAckOptions): ReactionAck {
  const rng = opts.rng ?? Math.random
  let working: string | undefined

  const fallbackFor = (state: ReactionState): string | undefined => {
    const others = new Set(
      (Object.keys(opts.sets) as ReactionState[])
        .filter((s) => s !== state)
        .flatMap((s) => opts.sets[s].map(reactionKey)),
    )
    const defaults = DEFAULT_REACTIONS[state]
    return defaults.find((e) => !others.has(reactionKey(e))) ?? defaults[0]
  }

  const place = async (state: ReactionState): Promise<string | undefined> => {
    const set = opts.sets[state]
    if (set.length === 0) return undefined
    const chosen = set[Math.min(set.length - 1, Math.floor(rng() * set.length))] as string
    try {
      await message.react(chosen)
      return chosen
    } catch (error) {
      log.debug('discord', `Reaction ${chosen} failed, retrying with the default:`, error)
    }
    const fallback = fallbackFor(state)
    if (!fallback || fallback === chosen) return undefined
    try {
      await message.react(fallback)
      return fallback
    } catch (error) {
      log.debug('discord', `Fallback reaction ${fallback} failed:`, error)
      return undefined
    }
  }

  const clearWorking = async (): Promise<void> => {
    const uid = opts.botId()
    if (!working || !uid) return
    const emoji = working
    working = undefined
    try {
      await message.reactions.cache.get(reactionKey(emoji))?.users.remove(uid)
    } catch (error) {
      log.debug('discord', `Removing reaction ${emoji} failed:`, error)
    }
  }

  return {
    working: async () => {
      working = await place('working')
    },
    done: async () => {
      await clearWorking()
      await place('done')
    },
    failed: async () => {
      await clearWorking()
      await place('failed')
    },
    clear: clearWorking,
    react: async (emoji) => {
      await message.react(emoji)
      if (working && reactionKey(working) === reactionKey(emoji)) working = undefined
    },
  }
}
