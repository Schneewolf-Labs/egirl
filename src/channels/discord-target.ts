/**
 * Where Discord messages without a conversation go: background task notices, the heartbeat, a
 * mailbox answer. `allowed_channels` usually leads with `dm`, but that is an allow-list keyword
 * ("DMs are allowed"), not a channel Discord can post to -- sending to it fails with
 * `channel_id: Value "dm" is not snowflake` and the notice is lost.
 */

/** The allow-list keyword for DMs; as an outbound target it means "DM the owner". */
export const DM_TARGET = 'dm'

/** Logged when a message is addressed to `dm` and there is no owner to DM it to. */
export const DM_TARGET_NO_OWNER = `target 'dm' is not a channel and no owner_users is set to DM; set a home channel (passive_channels) or an owner`

/**
 * Her home channel (the first passive channel), else the first allowed channel that is a real
 * channel, else `dm`, which DiscordChannel.send delivers as a DM to the first owner.
 */
export function discordDefaultTarget(conf: {
  passiveChannels: readonly string[]
  allowedChannels: readonly string[]
}): string {
  return conf.passiveChannels[0] ?? conf.allowedChannels.find((c) => c !== DM_TARGET) ?? DM_TARGET
}
