/**
 * A gated permission request, put to whoever is at the interactive CLI. The agent turn is running,
 * so the input line is idle; the question takes it the way plan approval does, and the next line
 * typed is the answer. `[y/N]`: only a clear yes allows, Enter alone or anything else is a no.
 */

import { describeRequest, formatWait, parsePermissionReply } from './channel-approver'
import { labeled } from './first-answer'
import type { PermissionApprover } from './supervisor'

export interface TerminalPrompt {
  /** Undefined: no live terminal, or the question was withdrawn through `signal`. */
  prompt(context: string, question: string, signal: AbortSignal): Promise<string | undefined>
  notice(text: string): void
}

export function terminalApprover(terminal: TerminalPrompt, timeoutMs: number): PermissionApprover {
  return labeled('terminal', async (request, reason, signal) => {
    if (signal?.aborted) return undefined
    const local = new AbortController()
    const timer = setTimeout(() => local.abort(), timeoutMs)
    const onAbort = (): void => local.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const line = await terminal.prompt(
        `permission: ${describeRequest(request, reason)}`,
        `Allow? [y/N] (expires in ${formatWait(timeoutMs)}) `,
        local.signal,
      )
      if (line === undefined) {
        if (local.signal.aborted) {
          terminal.notice(
            signal?.aborted ? 'Answered elsewhere.' : 'Expired, treated as no answer.',
          )
        }
        return undefined
      }
      const isAllowed = parsePermissionReply(line) === 'allow'
      terminal.notice(isAllowed ? 'Allowed.' : 'Denied.')
      return isAllowed ? 'allow' : 'deny'
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  })
}
