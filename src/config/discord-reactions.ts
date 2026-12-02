import { log } from '../util/logger'

export type ReactionState = 'working' | 'done' | 'failed'

/** One emoji is picked at random per message from each state's list. */
export interface ReactionSets {
  working: string[]
  done: string[]
  failed: string[]
}

/** Several per state, each state unmistakable at a glance. */
export const DEFAULT_REACTIONS: ReactionSets = {
  working: ['👀', '🫡', '🤔'],
  done: ['✅', '👍', '🙌'],
  failed: ['⚠️', '😵', '🫠'],
}

/** Priority order for de-duplication: an emoji in two states stays in the earlier one. */
const STATES: ReactionState[] = ['working', 'done', 'failed']

const CUSTOM_EMOJI = /^<a?:\w{2,32}:(\d{17,20})>$/

// RGI_Emoji needs the `v` flag; built at runtime so the compile target does not matter, with an
// Extended_Pictographic fallback for a runtime without it.
const RGI_EMOJI = ((): RegExp | undefined => {
  try {
    // biome-ignore lint/complexity/useRegexLiterals: a literal `v` regex is a parse error where unsupported
    return new RegExp('^\\p{RGI_Emoji}$', 'v')
  } catch {
    return undefined
  }
})()
const PICTOGRAPHIC = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A single unicode emoji grapheme (VS16 and ZWJ sequences included) or `<:name:id>` / `<a:name:id>`. */
export function isValidReactionEmoji(value: string): boolean {
  if (CUSTOM_EMOJI.test(value)) return true
  if ([...graphemes.segment(value)].length !== 1) return false
  return RGI_EMOJI ? RGI_EMOJI.test(value) : PICTOGRAPHIC.test(value)
}

/**
 * The key discord.js files a reaction under in `message.reactions.cache`: the id for a custom
 * emoji, the emoji itself for unicode. Also what makes two entries "the same emoji".
 */
export function reactionKey(emoji: string): string {
  return CUSTOM_EMOJI.exec(emoji)?.[1] ?? emoji
}

/**
 * Validate `[channels.discord.reactions]` once at startup. Never throws: bad entries are dropped
 * with a warning, an emoji in two states stays only in the earlier one (working > done > failed),
 * and a state left empty falls back to its defaults not taken by an earlier state — unless it was
 * configured as `[]` on purpose, which `working` and `done` may be (no reaction) and `failed` may
 * not (a failure must always be visible). If every default is taken, `working`/`done` get `[]`
 * and `failed` reuses its full defaults, overlap and all; both warn.
 */
export function resolveReactionSets(
  raw: Partial<Record<ReactionState, unknown>> | undefined,
  where: string,
): ReactionSets {
  const result: ReactionSets = { working: [], done: [], failed: [] }
  const taken = new Set<string>()
  const warn = (msg: string): void =>
    log.warn('config', `${where} channels.discord.reactions: ${msg}`)

  for (const state of STATES) {
    const configured = raw?.[state]
    const defaults = (): string[] => {
      const kept = DEFAULT_REACTIONS[state].filter((e) => !taken.has(reactionKey(e)))
      if (kept.length > 0) return kept
      if (state === 'failed') {
        warn(
          'every failed default is used by an earlier state; reusing them so failures stay visible',
        )
        return [...DEFAULT_REACTIONS[state]]
      }
      warn(`every ${state} default is used by an earlier state; ${state} gets no reaction`)
      return []
    }

    if (configured === undefined) {
      result[state] = defaults()
    } else if (!Array.isArray(configured)) {
      warn(`${state} must be an array of emoji; using the defaults`)
      result[state] = defaults()
    } else if (configured.length === 0) {
      if (state === 'failed') {
        warn('failed = [] would hide failures; using the defaults')
        result[state] = defaults()
      }
    } else {
      const kept: string[] = []
      for (const entry of configured) {
        if (typeof entry !== 'string' || !isValidReactionEmoji(entry)) {
          warn(`dropping invalid ${state} emoji ${JSON.stringify(entry)}`)
          continue
        }
        if (taken.has(reactionKey(entry))) {
          warn(`dropping ${state} emoji "${entry}": it is already used by an earlier state`)
          continue
        }
        kept.push(entry)
      }
      if (kept.length === 0) {
        warn(`no usable ${state} emoji left; using the defaults`)
        result[state] = defaults()
      } else {
        result[state] = kept
      }
    }

    for (const e of result[state]) taken.add(reactionKey(e))
  }

  return result
}
