import { isSecretPath } from '../../../permissions/sensitive-paths'
import type { DecisionSource, PermissionDecision } from '../../../permissions/supervisor'
import type { RpcObject } from './codex-rpc'

export interface CodexReview {
  request: number
  action: string
  source: DecisionSource | 'plan' | 'missing_supervisor' | 'caller' | 'deadline' | 'supervisor'
  outcome:
    | 'allowed'
    | 'policy_denied'
    | 'model_denied'
    | 'human_denied'
    | 'needs_approval'
    | 'evaluation_failed'
    | 'not_offered'
    | 'cancelled'
    | 'timed_out'
    | 'withdrawn'
    | 'pending'
  reply: 'accept' | 'decline' | 'cancel' | 'none'
}

export interface CodexRun {
  status: 'blocked' | 'paused' | 'cancelled' | 'timed_out' | 'completed' | 'failed'
  actions: number
  resumeSession?: string
  reviews: CodexReview[]
}

// Fixed vocabulary for audit and model history. Never copy argv, paths, IDs or prose.
export function commandFamily(command: unknown): string {
  if (typeof command !== 'string') return 'shell'
  const inner = command.trim().replace(/^(?:\/[\w/-]+\/)?(?:ba|z)?sh -l?c ['"]?/, '')
  return (
    inner.match(
      /^(?:[\w./-]+\/)?(git (?:status|diff|log|show|merge)|git|python3?|systemctl|bun|node|ls|cat|rg|grep|printf|cp|mv|mkdir|touch|curl|echo|copy)(?=\s|$|['"])/,
    )?.[1] ?? 'shell'
  )
}

// Track only observed outcomes, never stdout, commentary or the pending approval itself.
export function completedAction(item: RpcObject): string | undefined {
  const status =
    item.status === 'completed' || item.status === 'failed' || item.status === 'declined'
      ? item.status
      : 'ended'
  if (item.type === 'commandExecution') return `${status} command: ${commandFamily(item.command)}`
  if (
    item.type === 'fileChange' ||
    item.type === 'mcpToolCall' ||
    item.type === 'dynamicToolCall' ||
    item.type === 'webSearch'
  )
    return `${status} ${item.type}`
}

const sensitive = /secret|token|key|pass|auth|credential|bearer|[\w-]{24,}/i

// Never silently drop a constraint from a long caller instruction or forward obvious credentials.
export function callerContext(text?: string): string | undefined {
  if (!text) return undefined
  if (
    text.length > 1200 ||
    /(?:bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+@)/i.test(
      text,
    )
  )
    return '[caller input withheld, do not infer authorization]'
  return text
}

export function filePreview(path: unknown): string {
  return typeof path === 'string' &&
    /^[\w.\\/-]{1,120}$/.test(path) &&
    !sensitive.test(path) &&
    !isSecretPath(path)
    ? path
    : '[path withheld]'
}

// Short local paths and simple progress labels only. No scripts, switches or shell syntax.
export function commandPreview(command: unknown): string {
  const family = commandFamily(command)
  if (typeof command !== 'string' || command.length > 120 || sensitive.test(command)) return family
  const [verb, ...args] = command.split(' ')
  if (
    verb &&
    ['cp', 'copy', 'mv', 'ls', 'cat', 'mkdir', 'touch'].includes(verb) &&
    args.length <= 2
  )
    return [verb, ...args.map(filePreview)].join(' ')
  if (/^(echo|printf) [a-z]{1,8}$/.test(command)) return command
  return family
}

export function reviewOutcome(
  decision: PermissionDecision,
  accepted: boolean,
): CodexReview['outcome'] {
  if (accepted) return 'allowed'
  if (decision.evaluationFailed) return 'evaluation_failed'
  if (decision.action === 'ask_user' || decision.source === 'human.unanswered')
    return 'needs_approval'
  if (
    decision.action === 'allow' ||
    (decision.action === 'choose' && decision.optionId === 'accept')
  )
    return 'not_offered'
  if (decision.source === 'human') return 'human_denied'
  return decision.source === 'model' ? 'model_denied' : 'policy_denied'
}

export function blockedReason(review: CodexReview): string {
  if (review.source === 'plan') return 'Plan mode does not permit this action.'
  if (review.source === 'missing_supervisor')
    return 'No permission supervisor is configured for this action.'
  const subject = review.action.startsWith('command') ? 'command execution' : 'a file change'
  switch (review.outcome) {
    case 'evaluation_failed':
      return `Permission infrastructure failure. The supervisor could not evaluate ${subject}. Check the supervisor before requesting a new review.`
    case 'not_offered':
      return `Codex did not offer one-time approval for ${subject}.`
    case 'needs_approval':
      return 'Required approval is missing. Only the configured approver can authorize this action.'
    case 'human_denied':
      return 'The human reviewer denied this action. Respect that refusal.'
    default:
      return `The permission supervisor denied ${subject}.`
  }
}

export function safeError(message: unknown): string {
  return typeof message === 'string' &&
    /^[\w .()-]{1,160}$/.test(message) &&
    !sensitive.test(message)
    ? message.trim()
    : ''
}
