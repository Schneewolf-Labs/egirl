/**
 * `/context`: how full the window is, and `/context <size>` to change it until restart.
 *
 * The size is the instance's (every session shares the config it is written to, see
 * agent/context-setting.ts) and takes effect from the next turn. A hosted harness runs its own
 * window, so there the command reports and refuses rather than pretending to set something.
 */

import {
  CONTEXT_PRESETS,
  type ContextChange,
  describeContextSource,
  formatTokens,
  parseContextSize,
} from '../agent/context-setting'
import { promptBudget } from '../agent/context-window'
import { type ContextStatus, managerName, windowFill } from '../agent/status'
import type { Operator } from '../operator/types'

const PRESET_WORDS = CONTEXT_PRESETS.map(formatTokens)

export const CONTEXT_USAGE = `usage: /context [${PRESET_WORDS.join('|')}|<tokens>|<N>k|default]`

/** A ten-cell text bar; renders the same in every font, which a Unicode block gauge does not. */
export function bar(fraction: number): string {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * 10)
  return '▓'.repeat(filled) + '░'.repeat(10 - filled)
}

const t = (n: number) => `${n.toLocaleString()}t`

export async function contextCommand(arg: string, agent: Operator): Promise<string> {
  const s = await agent.contextStatus()
  if (s.managedBy) {
    const manager = managerName(s.managedBy)
    const report = managedContext(s, manager)
    if (!arg) return report
    return `📊 /context ${arg} changes nothing here: ${manager} runs this window, not egirl\n${report}`
  }
  if (!arg) return report(s, agent)
  const size = parseContextSize(arg)
  if (size === undefined) return `📊 ${CONTEXT_USAGE}`
  if (!agent.setContextLength) return "📊 this operator's window can't be resized from here"
  const change = await agent.setContextLength(size === 'default' ? undefined : size)
  return describeChange(change, size === 'default' ? undefined : size, await agent.contextStatus())
}

function report(s: ContextStatus, agent: Operator): string {
  const fill = windowFill(s)
  const pct = Math.round(fill.fraction * 100)
  const lines = [
    `📊 context ${pct}% ${bar(fill.fraction)} ${fill.used.toLocaleString()} / ${s.contextLength.toLocaleString()}`,
  ]
  // Measured: the sent prompt, after stale tool output was cleared. The stored history below
  // can be larger, and past 100%, without the model ever seeing that much.
  if (fill.isMeasured) lines.push(`last prompt sent · stored history ~${t(s.totalUsed)}`)
  lines.push(
    `system prompt ~${t(s.systemPromptTokens)} · ${s.messageCount} messages ~${t(s.messageTokens)}`,
  )
  if (s.hasSummary) lines.push(`summary ~${t(s.summaryTokens)} (compacted)`)
  const available = fill.isMeasured ? Math.max(0, s.contextLength - fill.used) : s.available
  lines.push(`available ~${t(available)}`)
  const info = agent.contextWindow?.()
  if (info) {
    lines.push(
      `🎚️ window ${describeContextSource(info)} · /context ${PRESET_WORDS.join(' ')} default`,
    )
  }
  return lines.join('\n')
}

function describeChange(change: ContextChange, size: number | undefined, s: ContextStatus): string {
  if (!change.ok && change.reason === 'floor') {
    return (
      `📊 ${formatTokens(size ?? 0)} is too small: the system prompt, tool definitions and ` +
      `output reserve need at least ${formatTokens(change.minimum)} (${t(change.minimum)})`
    )
  }
  if (!change.ok) {
    return (
      `📊 ${formatTokens(size ?? 0)} is over the server's slot: it runs ` +
      `${formatTokens(change.maximum)} (${t(change.maximum)}) per session, the most /context can set`
    )
  }
  const { before, after } = change
  if (before.length === after.length && before.source === after.source) {
    return `📊 context window already ${describeContextSource(after)}`
  }
  const lines = [
    `📊 context window ${formatTokens(before.length)} → ${describeContextSource(after)}`,
    after.source === 'command'
      ? 'every session, from the next turn; back to the config value on restart or /context default'
      : 'every session, from the next turn',
  ]
  if (
    after.source === 'command' &&
    after.serverSlot === undefined &&
    after.length > after.configured
  ) {
    lines.push(
      after.isHosted
        ? "note: a hosted API doesn't report its limit; if it rejects a prompt as too long, pick a smaller size"
        : "note: the server didn't report its slot size; a prompt over it is rejected",
    )
  }
  const used = windowFill(s).used
  if (used > promptBudget(after.length)) {
    lines.push(`history ~${t(used)} is over the new window: the next turn will compact it`)
  }
  return lines.join('\n')
}

/**
 * A hosted harness's own window: it compacts by itself, so there is no percentage of egirl's
 * limit to show and nothing to warn about. What egirl does know is still worth a line.
 */
function managedContext(s: ContextStatus, manager: string): string {
  const lines = [
    `📊 context managed by ${manager} · it compacts automatically; egirl's limit does not apply`,
  ]
  if (s.lastPromptTokens !== undefined) lines.push(`last prompt ${t(s.lastPromptTokens)}`)
  lines.push(`system prompt ~${t(s.systemPromptTokens)} · ${s.messageCount} messages`)
  return lines.join('\n')
}
