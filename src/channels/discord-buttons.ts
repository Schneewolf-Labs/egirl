import type { ReplyBroker } from '../report/broker'
import { log } from '../util/logger'
import type { Choice } from './types'

/**
 * Buttons on Discord messages: Allow / Deny on a gated permission request, Stop on the live
 * status line, Show work on a reply that used tools.
 *
 * Built as raw API components (no discord.js builders), so nothing here needs the library
 * loaded. A press arrives as an interaction whose custom id says what it is for:
 * `egirl:ask:<askId>:<reply>`, `egirl:stop:<id>`, `egirl:work:<id>`. Only users the channel
 * lets talk to her (allowed_users, owner_users) may press; anyone else is told so, privately.
 */

const PREFIX = 'egirl'

/** Discord's ButtonStyle values. */
const STYLE: Record<Choice['style'], number> = { primary: 1, secondary: 2, success: 3, danger: 4 }

export interface ButtonSpec {
  id: string
  label: string
  style: Choice['style']
  emoji?: string
}

/** One action row of buttons, in the shape the Discord API takes. */
export interface ButtonRow {
  type: 1
  components: Array<{
    type: 2
    style: number
    label: string
    custom_id: string
    emoji?: { name: string }
  }>
}

export function buttonRow(buttons: ButtonSpec[]): ButtonRow {
  return {
    type: 1,
    components: buttons.map((b) => ({
      type: 2,
      style: STYLE[b.style],
      label: b.label,
      custom_id: b.id,
      ...(b.emoji && { emoji: { name: b.emoji } }),
    })),
  }
}

export const askButtonId = (askId: string, reply: string): string =>
  `${PREFIX}:ask:${askId}:${reply}`
export const stopButtonId = (id: string): string => `${PREFIX}:stop:${id}`
export const workButtonId = (id: string): string => `${PREFIX}:work:${id}`

type ParsedId =
  | { kind: 'ask'; askId: string; reply: string }
  | { kind: 'stop'; id: string }
  | { kind: 'work'; id: string }

export function parseButtonId(customId: string): ParsedId | undefined {
  const [prefix, kind, id, reply] = customId.split(':')
  if (prefix !== PREFIX || !id) return undefined
  if (kind === 'ask' && reply) return { kind, askId: id, reply }
  if (kind === 'stop' || kind === 'work') return { kind, id }
  return undefined
}

/** A short random id for a button; custom ids are capped at 100 characters. */
export function newButtonToken(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
}

/**
 * The tool calls of a conversation's recent turns, for Show work. Only the last `keep` turns
 * per conversation are held, in memory: an older button, or one from before a restart, finds
 * nothing and says so.
 */
export class WorkLog {
  private readonly turns = new Map<string, Array<{ id: string; lines: string[] }>>()

  constructor(private readonly keep = 20) {}

  /** Record one turn's lines; returns the id its button carries. */
  add(conversation: string, lines: string[]): string {
    const id = newButtonToken()
    const list = this.turns.get(conversation) ?? []
    list.push({ id, lines })
    while (list.length > this.keep) list.shift()
    this.turns.set(conversation, list)
    return id
  }

  get(id: string): string[] | undefined {
    for (const list of this.turns.values()) {
      const hit = list.find((t) => t.id === id)
      if (hit) return hit.lines
    }
    return undefined
  }
}

const MAX_EPHEMERAL = 2000

/** A turn's tool calls as one private message, clipped to Discord's limit. */
export function formatWork(lines: string[]): string {
  const head = `What I did (${lines.length === 1 ? '1 step' : `${lines.length} steps`}):`
  const shown: string[] = []
  let size = head.length + 10
  for (const line of lines) {
    if (size + line.length + 1 > MAX_EPHEMERAL - 40) break
    shown.push(line)
    size += line.length + 1
  }
  const more = lines.length - shown.length
  return `${head}\n\`\`\`\n${shown.join('\n')}\n\`\`\`${more > 0 ? `\n…and ${more} more` : ''}`
}

/** The parts of a discord.js ButtonInteraction a press needs. */
export interface ButtonPress {
  customId: string
  user: { id: string; username: string; displayName?: string }
  message: { content: string }
  reply(options: { content: string; ephemeral: boolean }): Promise<unknown>
  update(options: { content?: string; components: ButtonRow[] }): Promise<unknown>
  deferUpdate(): Promise<unknown>
}

/** A running turn's Stop: interrupt it and mark the status line stopped by `by`. */
export interface StopControl {
  stop(by: string): Promise<void>
}

export interface ButtonDeps {
  /** allowed_users or owner_users. */
  canPress(userId: string): boolean
  broker?: ReplyBroker
  stops: Map<string, StopControl>
  work: WorkLog
}

/** Handle one button press. Ignores ids that are not ours. */
export async function handleButton(press: ButtonPress, deps: ButtonDeps): Promise<void> {
  const parsed = parseButtonId(press.customId)
  if (!parsed) return
  if (!deps.canPress(press.user.id)) {
    await press.reply({ content: "That one's not yours to press.", ephemeral: true })
    return
  }
  const name = press.user.displayName ?? press.user.username

  if (parsed.kind === 'ask') {
    // The same answer a typed reply gives, to exactly this ask. The asker rewrites the message.
    if (deps.broker?.deliverTo(parsed.askId, parsed.reply, name)) {
      await press.deferUpdate()
      return
    }
    log.debug('discord', `Button for a closed ask ${parsed.askId}`)
    await press.update({
      content: `${press.message.content}\n-# ⌛ This ask has already closed.`,
      components: [],
    })
    return
  }

  if (parsed.kind === 'stop') {
    const control = deps.stops.get(parsed.id)
    if (!control) {
      await press.reply({ content: 'That turn already finished.', ephemeral: true })
      return
    }
    await press.deferUpdate()
    await control.stop(name)
    return
  }

  const lines = deps.work.get(parsed.id)
  await press.reply({
    content: lines ? formatWork(lines) : "That's too old to show.",
    ephemeral: true,
  })
}
