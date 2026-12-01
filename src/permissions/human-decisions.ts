/**
 * What a human decided while one code_agent run waited on them. The approval wait is otherwise
 * invisible to the operator that called code_agent: it sees a run that took long and a result,
 * and an operator once told its principal "the gate never stopped it" when the principal had
 * just approved the request on Discord. The run's result names each decision, and who made it.
 */

import { commandOf } from './console-approver'
import type { PermissionRequest } from './supervisor'

export interface HumanDecision {
  /** The command or tool the agent asked for, short. */
  what: string
  /** Undefined: nobody answered in time. */
  answer: 'allow' | 'deny' | undefined
  /** Which approver answered: console, terminal, discord:<target>, matrix:<room>. */
  by?: string
  /** For an unanswered one: the run went on without it, or stopped. */
  onUnanswered?: 'continue' | 'halt'
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The request in a few words: its command, else its tool, else the prompt. */
export function requestLabel(request: PermissionRequest): string {
  const command = commandOf(request.toolInput)
  if (command) return `\`${clip(command, 80)}\``
  if (request.toolName) return `\`${request.toolName}\``
  return `"${clip(request.promptText, 80)}"`
}

/** Where an answer came from, as a phrase: "in the console", "on discord:123". */
export function wherePhrase(by: string | undefined): string {
  if (!by) return ''
  if (by === 'console' || by === 'terminal') return ` in the ${by}`
  return ` on ${by}`
}

export class HumanDecisionLog {
  readonly entries: HumanDecision[] = []

  record(decision: HumanDecision): void {
    this.entries.push(decision)
  }

  /** One line for the code_agent result, or undefined when nobody was asked. */
  summary(): string | undefined {
    if (this.entries.length === 0) return undefined
    const parts = this.entries.map((d) => {
      const verb = d.answer === 'allow' ? 'allowed' : 'denied'
      if (d.answer) return `${verb} ${d.what}${wherePhrase(d.by)}`
      const then = d.onUnanswered === 'halt' ? 'run stopped' : 'denied, continued'
      return `${d.what} went unanswered (${then})`
    })
    return `During this run your principal was asked: ${parts.join(' · ')}.`
  }
}
