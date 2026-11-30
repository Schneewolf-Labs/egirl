/**
 * A code agent's escalated permission request, waiting in the console inbox for a human.
 *
 * Without this an `ask_user` decision halted the code agent and the request was gone: the
 * operator could `report` that something needed approval, but the human had nothing to approve.
 * Now it shows in GET /asks as kind `permission` (and pushes), and POST /asks/:id/reply with
 * `allow` or `deny` is the supervisor's answer. Unanswered within `timeoutMs`, the supervisor
 * applies `[permission_supervisor.escalation] on_unanswered`. Only gated requests come here.
 */

import type { ConsoleInbox, PermissionAskDetails } from '../report/console-channel'
import { labeled } from './first-answer'
import type { PermissionApprover, PermissionRequest } from './supervisor'

function field(input: unknown, key: string): unknown {
  return input && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined
}

/** The shell command a request wants to run, when it is one (Claude Bash, Codex exec). */
export function commandOf(input: unknown): string | undefined {
  const command = field(input, 'command')
  if (typeof command === 'string') return command
  if (Array.isArray(command) && command.every((c) => typeof c === 'string')) {
    return command.join(' ')
  }
  return undefined
}

export function permissionAskDetails(
  request: PermissionRequest,
  supervisorReason: string,
): PermissionAskDetails {
  const command = commandOf(request.toolInput)
  // Codex states its own reason beside the raw request; the prompt text is that whole request.
  const ownReason = field(request.toolInput, 'reason')
  return {
    backend: request.backend,
    ...(request.toolName && { tool: request.toolName }),
    ...(command && { command }),
    ...(request.toolInput !== undefined && { input: request.toolInput }),
    reason: typeof ownReason === 'string' && ownReason.trim() ? ownReason : request.promptText,
    supervisorReason,
    workingDir: request.workingDir,
  }
}

export function consoleApprover(inbox: ConsoleInbox, timeoutMs: number): PermissionApprover {
  return labeled('console', (request, reason, signal) =>
    inbox.askPermission(
      permissionAskDetails(request, reason),
      timeoutMs,
      request.sessionId,
      signal,
    ),
  )
}
