import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { reactionAck } from '../../src/channels/discord-reactions'
import {
  DEFAULT_REACTIONS,
  isValidReactionEmoji,
  type ReactionSets,
  resolveReactionSets,
} from '../../src/config/discord-reactions'
import { log } from '../../src/util/logger'

const BOT = 'bot-1'
const PARTY = '<:party:123456789012345678>'
const SPIN = '<a:spin:223456789012345678>'

interface Fake {
  reactions: string[]
  removed: string[]
  message: Parameters<typeof reactionAck>[0]
}

/**
 * A fake discord.js message, shaped like the ones in discord-flow.test.ts: react() records the
 * emoji and files it in reactions.cache under discord.js's key (id for custom, else the emoji).
 */
function fakeMessage(reject: (emoji: string) => boolean = () => false): Fake {
  const reactions: string[] = []
  const removed: string[] = []
  const cache = new Map<string, { users: { remove(id: string): Promise<unknown> } }>()
  return {
    reactions,
    removed,
    message: {
      reactions: { cache },
      react: async (emoji: string) => {
        if (reject(emoji)) throw new Error('DiscordAPIError[10014]: Unknown Emoji')
        reactions.push(emoji)
        const key = /:(\d+)>$/.exec(emoji)?.[1] ?? emoji
        cache.set(key, {
          users: {
            remove: async (id: string) => {
              expect(id).toBe(BOT)
              removed.push(emoji)
            },
          },
        })
      },
    },
  }
}

const ack = (fake: Fake, sets: ReactionSets, rng: () => number = () => 0) =>
  reactionAck(fake.message, { sets, botId: () => BOT, rng })

let warn: ReturnType<typeof spyOn>
beforeEach(() => {
  warn = spyOn(log, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

const warnings = (): string[] => warn.mock.calls.map((c: unknown[]) => String(c[1]))

describe('resolveReactionSets', () => {
  test('defaults apply when unset', () => {
    expect(resolveReactionSets(undefined, 'x')).toEqual(DEFAULT_REACTIONS)
    expect(resolveReactionSets({ done: ['🎉'] }, 'x')).toEqual({
      ...DEFAULT_REACTIONS,
      done: ['🎉'],
    })
    expect(warn).not.toHaveBeenCalled()
  })

  test('accepts unicode incl. VS16 / ZWJ / flags / keycaps, and custom emoji', () => {
    for (const e of ['⚠️', '👨‍👩‍👧', '🏳️‍🌈', '🇯🇵', '1️⃣', '👍🏽', PARTY, SPIN]) {
      expect(isValidReactionEmoji(e)).toBe(true)
    }
    for (const e of ['', 'ok', ':party:', '✅✅', '<:party:12>', 'party', '👀 ']) {
      expect(isValidReactionEmoji(e)).toBe(false)
    }
  })

  test('invalid entries are dropped with a warning naming where, state and value', () => {
    const sets = resolveReactionSets({ done: ['🎉', 'nope'] }, '[profiles.luna]')
    expect(sets.done).toEqual(['🎉'])
    expect(
      warnings().some(
        (w) => w.includes('[profiles.luna]') && w.includes('done') && w.includes('"nope"'),
      ),
    ).toBe(true)
  })

  test('an all-invalid state falls back to its defaults', () => {
    const sets = resolveReactionSets({ working: ['x', ':eyes:'] }, 'x')
    expect(sets.working).toEqual(DEFAULT_REACTIONS.working)
    expect(warnings().some((w) => w.includes('using the defaults'))).toBe(true)
  })

  test('failed = [] falls back; working = [] and done = [] are honored', () => {
    const sets = resolveReactionSets({ working: [], done: [], failed: [] }, 'x')
    expect(sets).toEqual({ working: [], done: [], failed: DEFAULT_REACTIONS.failed })
    expect(warnings()).toHaveLength(1)
  })

  test('overlapping sets are de-duplicated, earlier state wins', () => {
    const sets = resolveReactionSets(
      { working: ['👀', PARTY], done: ['👀', '✅'], failed: ['<:other:123456789012345678>', '✅'] },
      'x',
    )
    expect(sets.working).toEqual(['👀', PARTY])
    expect(sets.done).toEqual(['✅'])
    // same custom id as working's PARTY and done's ✅ both go; failed is left empty -> defaults
    expect(sets.failed).toEqual(DEFAULT_REACTIONS.failed)
    expect(warnings().filter((w) => w.includes('earlier state'))).toHaveLength(3)
  })

  test('defaults that collide with a configured earlier state are filtered', () => {
    const sets = resolveReactionSets({ working: ['✅'] }, 'x')
    expect(sets.done).toEqual(['👍', '🙌'])
  })

  test('a state whose defaults are all taken gets no reaction rather than overlapping', () => {
    const sets = resolveReactionSets({ working: ['✅', '👍', '🙌'] }, 'x')
    expect(sets.working).toEqual(['✅', '👍', '🙌'])
    expect(sets.done).toEqual([])
    expect(sets.failed).toEqual(DEFAULT_REACTIONS.failed)
    expect(warnings().some((w) => w.includes('done') && w.includes('earlier state'))).toBe(true)
  })

  test('failed whose defaults are all taken stays non-empty, with a warning', () => {
    const sets = resolveReactionSets({ working: ['⚠️', '😵', '🫠'] }, 'x')
    expect(sets.failed.length).toBeGreaterThan(0)
    expect(sets.failed).toEqual(DEFAULT_REACTIONS.failed)
    expect(warnings().some((w) => w.includes('failed') && w.includes('earlier state'))).toBe(true)
  })
})

describe('reactionAck', () => {
  const sets: ReactionSets = {
    working: ['👀', '🫡', '🤔'],
    done: ['✅', '👍', '🙌'],
    failed: ['⚠️', '😵', '🫠'],
  }

  test('picks from the right state with the injected rng', async () => {
    const fake = fakeMessage()
    const a = ack(fake, sets, () => 0.5)
    await a.working()
    await a.done()
    expect(fake.reactions).toEqual(['🫡', '👍'])
    const f2 = fakeMessage()
    const b = ack(f2, sets, () => 0.99)
    await b.working()
    await b.failed()
    expect(f2.reactions).toEqual(['🤔', '🫠'])
  })

  test('clear removes the working emoji actually chosen (unicode)', async () => {
    const fake = fakeMessage()
    const a = ack(fake, sets, () => 0.7)
    await a.working()
    await a.done()
    expect(fake.removed).toEqual(['🤔'])
  })

  test('clear finds a custom emoji by its id', async () => {
    const fake = fakeMessage()
    const a = ack(fake, { ...sets, working: [SPIN] })
    await a.working()
    await a.failed()
    expect(fake.removed).toEqual([SPIN])
    expect(fake.reactions).toEqual([SPIN, '⚠️'])
  })

  test('done = [] removes working and adds nothing', async () => {
    const fake = fakeMessage()
    const a = ack(fake, { ...sets, done: [] })
    await a.working()
    await a.done()
    expect(fake.reactions).toEqual(['👀'])
    expect(fake.removed).toEqual(['👀'])
  })

  test('clear() removes working and adds no done reaction (a reaction-only answer)', async () => {
    const fake = fakeMessage()
    const a = ack(fake, sets)
    await a.working()
    await a.react('😂')
    await a.clear()
    expect(fake.reactions).toEqual(['👀', '😂'])
    expect(fake.removed).toEqual(['👀'])
  })

  test("her own reaction with the working emoji is kept, not cleared as the ack's", async () => {
    const fake = fakeMessage()
    const a = ack(fake, sets)
    await a.working()
    await a.react('👀')
    await a.clear()
    expect(fake.removed).toEqual([])
  })

  test('react() rejects when Discord does, for the caller to fall back', async () => {
    const fake = fakeMessage((e) => e === PARTY)
    await expect(ack(fake, sets).react(PARTY)).rejects.toThrow('Unknown Emoji')
  })

  test('working = [] places nothing and removes nothing', async () => {
    const fake = fakeMessage()
    const a = ack(fake, { ...sets, working: [] })
    await a.working()
    await a.done()
    expect(fake.reactions).toEqual(['✅'])
    expect(fake.removed).toEqual([])
  })

  test('a rejected react() retries once with the default, and that is what gets cleared', async () => {
    const fake = fakeMessage((e) => e === PARTY)
    const a = ack(fake, { ...sets, working: [PARTY] })
    await a.working()
    await a.done()
    expect(fake.reactions).toEqual(['👀', '✅'])
    expect(fake.removed).toEqual(['👀'])
  })

  test('a rejected retry is swallowed', async () => {
    let attempts = 0
    const fake = fakeMessage(() => {
      attempts++
      return true
    })
    const a = ack(fake, { ...sets, failed: [PARTY] })
    await expect(a.working()).resolves.toBeUndefined()
    await expect(a.failed()).resolves.toBeUndefined()
    // working: 👀 rejected, and it is its own default so no retry; failed: custom + default
    expect(attempts).toBe(3)
    expect(fake.removed).toEqual([])
  })
})
