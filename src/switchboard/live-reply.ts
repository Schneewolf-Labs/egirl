/**
 * An agent's reply, posted through its channel's webhook as it streams.
 *
 * The first piece is posted once there is text; after that the posted messages are edited to
 * follow the reply, at most one sync per `editIntervalMs`. A reply longer than one message
 * spills into more messages. finish() syncs the final text at once and deletes any message the
 * final text no longer needs (streamed text can be longer than the answer, when a tool call
 * started it over).
 */

import { splitKeepingFences } from '../channels/chunk'
import { formatDiscordMarkdown } from '../channels/discord-markdown'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { DiscordApi } from './discord-api'

export const DISCORD_MAX_MESSAGE_LENGTH = 2000
const DEFAULT_EDIT_INTERVAL_MS = 1000

export interface Persona {
  username: string
  avatarUrl?: string
}

export interface LiveReply {
  /** The reply so far. Cheap to call on every token. */
  update(text: string): void
  /** Post the final reply and wait for every message to settle. Throws if Discord refused. */
  finish(text: string): Promise<void>
}

export function startLiveReply(opts: {
  api: DiscordApi
  webhook: { id: string; token: string }
  persona: Persona
  maxLength?: number
  editIntervalMs?: number
}): LiveReply {
  const { api, webhook, persona } = opts
  const maxLength = opts.maxLength ?? DISCORD_MAX_MESSAGE_LENGTH
  const interval = opts.editIntervalMs ?? DEFAULT_EDIT_INTERVAL_MS
  const posted: Array<{ id: string; content: string }> = []
  let pending: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  let lastSyncAt = 0
  let isFinished = false

  async function sync(text: string, isFinal: boolean): Promise<void> {
    const formatted = formatDiscordMarkdown(text).trim()
    const chunks = formatted ? splitKeepingFences(formatted, maxLength) : []
    if (!isFinal && chunks.length === 0) return
    for (const [i, chunk] of chunks.entries()) {
      const existing = posted[i]
      if (!existing) {
        const msg = await api.executeWebhook(webhook.id, webhook.token, {
          content: chunk,
          username: persona.username,
          ...(persona.avatarUrl && { avatar_url: persona.avatarUrl }),
          allowed_mentions: { parse: [] },
        })
        posted.push({ id: msg.id, content: chunk })
      } else if (existing.content !== chunk) {
        await api.editWebhookMessage(webhook.id, webhook.token, existing.id, chunk)
        existing.content = chunk
      }
    }
    if (!isFinal) return
    while (posted.length > chunks.length) {
      const extra = posted.pop()
      if (extra) await api.deleteWebhookMessage(webhook.id, webhook.token, extra.id)
    }
  }

  function flush(): void {
    timer = undefined
    if (pending === undefined || isFinished) return
    const text = pending
    pending = undefined
    lastSyncAt = Date.now()
    inFlight = sync(text, false)
      .catch((error) => log.warn('switchboard', `Live edit failed: ${errorMessage(error)}`))
      .finally(() => {
        inFlight = undefined
        if (pending !== undefined) schedule()
      })
  }

  function schedule(): void {
    if (timer || inFlight || isFinished) return
    timer = setTimeout(flush, Math.max(0, lastSyncAt + interval - Date.now()))
  }

  return {
    update(text) {
      if (isFinished) return
      pending = text
      schedule()
    },
    async finish(text) {
      isFinished = true
      if (timer) clearTimeout(timer)
      timer = undefined
      pending = undefined
      await inFlight
      await sync(text, true)
    },
  }
}
