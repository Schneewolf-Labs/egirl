import { commandOf } from '../../../permissions/console-approver'
import type {
  PermissionDecision,
  PermissionRequest,
  PermissionSupervisor,
} from '../../../permissions/supervisor'

/**
 * What the operator gets when a permission request stops the code agent.
 *
 * Before this, an escalated request ended the run with "needs user approval" and nothing else:
 * no handle to continue, no way to say yes. Now the result names the request, the supervisor's
 * reason, the session to resume and, for an operator escalation, an approval id to resume with.
 */

/** Every paused result starts with this; failover keys off it (see failover.ts). */
export const PAUSED_PREFIX = 'Paused:'

export interface PendingEscalation {
  request: PermissionRequest
  decision: PermissionDecision
}

const MAX_INPUT_CHARS = 300

function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_INPUT_CHARS ? `${flat.slice(0, MAX_INPUT_CHARS - 1)}…` : flat
}

/** "Bash: `rm -rf build`", "Write: /repo/a.ts", "commandExecution: `bun test`". */
function describeRequest(request: PermissionRequest): string {
  // Codex names its request by method ("item/commandExecution/requestApproval").
  const tool = request.toolName?.match(/^item\/(\w+)\//)?.[1] ?? request.toolName ?? request.kind
  const input = request.toolInput as Record<string, unknown> | undefined
  const command = commandOf(input)
  if (command !== undefined) return `${tool}: \`${compact(command)}\``
  for (const key of ['file_path', 'notebook_path', 'filePath', 'url', 'query']) {
    const value = input?.[key]
    if (typeof value === 'string' && value.trim()) return `${tool}: ${compact(value)}`
  }
  if (input === undefined) return tool
  try {
    return `${tool}: ${compact(JSON.stringify(input))}`
  } catch {
    return tool
  }
}

export interface PausedResultInput {
  escalation: PendingEscalation
  provider: string
  /** The backend session to resume; undefined when the run cannot be resumed. */
  sessionId?: string
  supervisor?: PermissionSupervisor
  partial?: string
}

export function formatPausedResult(input: PausedResultInput): string {
  const { request, decision } = input.escalation
  const isGated = decision.escalation === 'gated'
  const head = request.safeLabel
    ? `${PAUSED_PREFIX} approval required for ${request.safeLabel}. Review the original action before approving.`
    : `${PAUSED_PREFIX} the code agent wants approval for ${describeRequest(request)} in ${request.workingDir}. Supervisor: ${decision.reason}.`
  const lines = [head]

  if (!input.sessionId) {
    lines.push(
      isGated
        ? 'Only the user can approve this.'
        : 'If you are unsure and you have a supervisor, ask it with report first.',
      `The ${input.provider} backend cannot resume this run, so it cannot be approved and continued: run a new task that avoids this action, or ask your principal with report.`,
    )
  } else {
    const handle = `${input.provider}:${input.sessionId}`
    const id = input.supervisor?.issueApproval(handle, request, isGated ? 'gated' : 'operator')
    if (isGated) {
      lines.push(
        'Only the user can approve this, and nobody approved it in time. You cannot approve it.',
        `To continue: code_agent({resume_session: "${handle}", task: "<what to do instead>"}). If the agent asks for it again, that goes to the user again.`,
      )
    } else {
      lines[0] += id ? ` Approval id: ${id}.` : ''
      if (id) {
        lines.push(
          `To allow it: code_agent({resume_session: "${handle}", approve: "${id}", task: "continue"}).`,
        )
      }
      lines.push(
        `To refuse: code_agent({resume_session: "${handle}", task: "<what to do instead>"}).`,
        'If you are unsure and you have a supervisor, ask it with report first.',
      )
    }
  }

  if (input.partial?.trim()) lines.push('', `Partial result:\n${input.partial.trim()}`)
  return lines.join('\n')
}
