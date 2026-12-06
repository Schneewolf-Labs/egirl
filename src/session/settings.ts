/**
 * `/settings`: what is in effect, where each value came from, and how to change it.
 *
 * Three groups, because they change in three different ways: what a command set for this run
 * of the process, which model answers, and what only a config edit and a restart change. The
 * rows are aligned columns; a chat channel gets them in a code block, the one way a Discord or
 * Matrix message keeps monospace alignment. The terminal prints them as they are.
 */

import { describeContextSource, formatTokens } from '../agent/context-setting'
import { managerName } from '../agent/status'
import type { CommandScope } from './commands'

type Row = [label: string, value: string, command?: string]

const onOff = (b: boolean) => (b ? 'on' : 'off')

async function nowRows(scope: CommandScope): Promise<Row[]> {
  const { agent } = scope
  const thinking = agent.getThinking()
  const rows: Row[] = [
    [
      'thinking',
      `${thinking.level} · ${thinking.source === 'session' ? 'set by /think' : 'config'}`,
      '/think <on|off|default>',
    ],
  ]
  const window = agent.contextWindow?.()
  if (window) {
    rows.push(['context window', describeContextSource(window), '/context <size|default>'])
  } else {
    const s = await agent.contextStatus()
    const manager = s.managedBy ? managerName(s.managedBy) : 'its harness'
    rows.push(['context window', `managed by ${manager}`])
  }
  if (scope.session) {
    const s = scope.session.get()
    rows.push(
      ['mode', s.mode === 'auto' ? 'auto (continue past the cap)' : 'ask at the turn cap', '/auto'],
      ['max turns', String(s.maxTurns), '/maxturns <1-500>'],
      ['reasoning', onOff(s.showReasoning), '/reasoning'],
      ['stats', onOff(s.showStats), '/stats [on|off]'],
      ['markdown', onOff(s.renderMarkdown), '/markdown [on|off]'],
    )
  }
  if (scope.verbosity) {
    const v = scope.verbosity.get()
    rows.push(
      ['tool lines', onOff(v.tools), '/tools <on|off>'],
      ['reasoning', onOff(v.thinking), '/reasoning <on|off>'],
    )
  }
  return rows
}

function modelRows(scope: CommandScope): Row[] {
  const model = scope.agent.describeModel?.()
  if (!model) return []
  const rows: Row[] = [['operator', model.operator]]
  rows.push(['model', model.model ?? (model.endpoint ? 'server default' : 'harness default')])
  if (model.endpoint) rows.push(['endpoint', model.endpoint])
  const window = scope.agent.contextWindow?.()
  if (window) {
    const slot =
      window.serverSlot !== undefined
        ? `server slot ${formatTokens(window.serverSlot)}`
        : window.isHosted
          ? 'hosted API, limit not reported'
          : 'server slot unknown'
    rows.push(['window', `${formatTokens(window.length)} · ${slot}`])
  }
  return rows
}

/** Rows as aligned columns, indented under their heading. */
function table(rows: Row[], width: { label: number; value: number }): string[] {
  return rows.map(([label, value, command]) => {
    const head = `  ${label.padEnd(width.label)}  `
    return command ? `${head}${value.padEnd(width.value)}  ${command}` : `${head}${value}`
  })
}

export async function settingsText(scope: CommandScope): Promise<string> {
  const now = await nowRows(scope)
  const model = modelRows(scope)
  const all = [...now, ...model]
  const width = {
    label: Math.max(...all.map((r) => r[0].length)),
    value: Math.max(...now.filter((r) => r[2]).map((r) => r[1].length)),
  }
  const lines = ['⚡ Now (by command; back to config on restart)', ...table(now, width)]
  if (model.length > 0) lines.push('🤖 Model', ...table(model, width))
  lines.push(
    '📄 At startup (edit egirl.toml / egirl.d, then restart)',
    '  model, endpoint, context_length, tools, channels, tasks, max_turns, skills',
    '  workspace files (SOUL.md and the rest) also reload on /wipe',
  )
  const drift = scope.configDrift?.changed() ?? []
  if (drift.length > 0) {
    lines.push(`⚠️ changed since startup, restart to apply: ${drift.join(', ')}`)
  }
  const text = lines.join('\n')
  // The terminal is monospace already; a chat message needs a code block to stay aligned.
  return scope.session ? text : `\`\`\`\n${text}\n\`\`\``
}
