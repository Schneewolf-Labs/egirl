import type { PinSink } from './pin-reply'

/**
 * Discord's side of the `pin` tool (pin-reply.ts). discord.js pins in guild channels, threads and
 * DMs alike (Message#pinnable needs no permission outside a guild), so DMs get the tool too. A
 * failed pin is turned into a reason the model can read and say: the permission, the channel's
 * pin limit, a deleted message.
 */

/** The part of a discord.js Message this needs. */
export interface PinnableMessage {
  pin(reason?: string): Promise<unknown>
}

// RESTJSONErrorCodes, by number: discord.js is an optional dep, not imported at runtime here.
const PIN_FAILURES: Record<number, string> = {
  10008: 'the message was deleted',
  30003: "this channel has reached Discord's pin limit; someone has to unpin something first",
  50001: 'I have no access to this channel',
  50013: 'I am missing the Pin Messages permission in this channel',
  50021: 'system messages cannot be pinned',
}

/** Why a pin failed, in words. */
export function pinFailure(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  if (typeof code === 'number' && PIN_FAILURES[code]) return PIN_FAILURES[code]
  return error instanceof Error ? error.message : String(error)
}

async function pin(message: PinnableMessage): Promise<void> {
  try {
    await message.pin()
  } catch (error) {
    throw new Error(pinFailure(error))
  }
}

/** Why pin("message") is refused when the turn is not the owner's (see discordPins). */
export const NOT_OWNER_PIN = 'only my owner can have me pin a message in a server channel'

/**
 * Pinning for one turn: `trigger` is the message being answered, `posted` the messages the turn
 * has sent so far, in order (appended to as it posts). `canPinTrigger` false: pin("message") is
 * refused without calling Discord -- a guild channel turn by someone not in ownerUsers, so an
 * allowed user cannot have the bot pin messages for everyone. Her own reply can still be pinned.
 */
export function discordPins(
  trigger: PinnableMessage,
  posted: ReadonlyArray<PinnableMessage | undefined>,
  canPinTrigger = true,
): PinSink {
  return {
    trigger: async () => {
      if (!canPinTrigger) throw new Error(NOT_OWNER_PIN)
      await pin(trigger)
    },
    count: () => posted.length,
    posted: async (mark) => {
      const message = posted[mark]
      if (!message) throw new Error('no message was sent')
      await pin(message)
    },
  }
}
