import type { MemoryManager } from '../memory'
import type { LLMProvider } from '../providers/types'
import { log } from '../util/logger'
import {
  type ApprovalGrant,
  type ApprovalKind,
  ApprovalStore,
  type ClaimResult,
  requestFingerprint,
} from './grants'
import { type HumanDecisionLog, requestLabel } from './human-decisions'
import { isReadOnlyRequest } from './read-only'

/** What happens to a gated request nobody approved in time. */
export interface EscalationConfig {
  /** How long a gated request waits for a human. */
  timeoutMs: number
  /** `continue`: deny it and let the agent carry on. `halt`: stop the run, resumable. */
  onUnanswered: 'continue' | 'halt'
}

export const DEFAULT_ESCALATION: EscalationConfig = { timeoutMs: 600_000, onUnanswered: 'continue' }

export interface PermissionSupervisorConfig {
  mode: 'bypass' | 'supervised' | 'rules_only' | 'ask_user'
  defaultAction: 'allow' | 'deny' | 'ask_user'
  thinkBeforeDeciding: boolean
  minConfidence: number
  askUserBelowConfidence: boolean
  /** Allow read-only tools and commands deterministically, without asking the judge. */
  readOnlyTier: boolean
  memoryRecall: boolean
  memoryWrite: boolean
  /** Defaults to DEFAULT_ESCALATION. */
  escalation?: EscalationConfig
  policy: {
    allow: string[]
    deny: string[]
    askUser: string[]
  }
}

export interface PermissionOption {
  id: string
  label: string
}

export interface PermissionRequest {
  backend: 'claude' | 'codex' | 'opencode' | 'acp'
  kind: 'permission' | 'question' | 'trust' | 'confirmation'
  originalTask: string
  workingDir: string
  promptText: string
  options?: PermissionOption[]
  toolName?: string
  /** Structural tool kind when the backend supplies one (ACP: read, search, think, edit, execute). */
  toolKind?: string
  toolInput?: unknown
  recentContext?: string
  riskHints?: string[]
  /** The egirl session whose code_agent call raised this, when known. */
  sessionId?: string
}

export interface PermissionDecision {
  action: 'allow' | 'deny' | 'choose' | 'ask_user'
  optionId?: string
  answer?: string
  reason: string
  confidence: number
  /**
   * Set on an `ask_user` that stops the run. `gated`: only a human may approve it (policy.ask_user,
   * mode ask_user). `operator`: the operator that called code_agent may approve it on resume.
   */
  escalation?: ApprovalKind
  /** A failed evaluation, distinct from a decision to deny the action. */
  evaluationFailed?: boolean
}

/** Hooks a backend passes so the supervisor can tell it what it is waiting on. */
export interface DecideHooks {
  /** Withdraw pending review when the requesting backend stops. */
  signal?: AbortSignal
  /** True while the decision waits on a human, false when it stops: the run's clocks pause. */
  onHumanWait?: (isWaiting: boolean) => void
}

/**
 * A human's answer to an escalated request: allow or deny, or undefined when nobody answered in
 * time (the request then stays `ask_user`, which halts the code agent as before). An aborted
 * `signal` withdraws the question (another approver answered first, see firstAnswer).
 * `onAnswered` hears which approver answered (console, terminal, discord:<target>); see labeled.
 */
export type PermissionApprover = (
  request: PermissionRequest,
  reason: string,
  signal?: AbortSignal,
  onAnswered?: (by: string) => void,
) => Promise<'allow' | 'deny' | undefined>

export interface PermissionSupervisorDeps {
  config: PermissionSupervisorConfig
  localProvider?: LLMProvider
  memory?: MemoryManager
  /** Where a gated request waits for a human. Absent: `escalation.on_unanswered` applies. */
  approver?: PermissionApprover
  /** One-time operator approvals; created with the supervisor and shared by its views. */
  approvals?: ApprovalStore
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
}

function matchesPattern(pattern: string, request: PermissionRequest): boolean {
  const haystack = [
    request.backend,
    request.kind,
    request.toolName,
    request.workingDir,
    request.promptText,
    request.recentContext,
    JSON.stringify(request.toolInput ?? ''),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()

  return new RegExp(escapeRegex(pattern.toLowerCase())).test(haystack)
}

function decisionFromAction(
  action: PermissionDecision['action'],
  reason: string,
  optionId?: string,
): PermissionDecision {
  return {
    action,
    ...(optionId && { optionId }),
    reason,
    confidence: 1,
  }
}

function escalate(escalation: ApprovalKind, reason: string): PermissionDecision {
  return { ...decisionFromAction('ask_user', reason), escalation }
}

/** A fixed action as a decision: `allow` picks the allow option when the prompt offers one. */
function fallbackDecision(
  request: PermissionRequest,
  action: 'allow' | 'deny' | 'ask_user',
  reason: string,
): PermissionDecision {
  const optionId = action === 'allow' ? optionForAction(request, 'allow') : undefined
  return decisionFromAction(optionId ? 'choose' : action, reason, optionId)
}

function optionForAction(request: PermissionRequest, action: 'allow' | 'deny'): string | undefined {
  const options = request.options ?? []
  const preferred =
    action === 'allow'
      ? ['allow', 'yes', 'approve', 'continue', 'trust']
      : ['deny', 'no', 'reject', 'cancel', 'do not', "don't"]

  return (
    options.find((option) => preferred.some((word) => option.label.toLowerCase().includes(word)))
      ?.id ?? options[0]?.id
  )
}

/** policy.deny: wins in every mode but bypass, even with a human approver. */
function applyDeny(
  config: PermissionSupervisorConfig,
  request: PermissionRequest,
): PermissionDecision | undefined {
  if (config.policy.deny.some((pattern) => matchesPattern(pattern, request))) {
    return decisionFromAction('deny', 'Denied by permission_supervisor.policy.deny')
  }
  return undefined
}

/** policy.ask_user: after policy.deny, nothing else (not even an approval) overrides it. */
function applyGates(
  config: PermissionSupervisorConfig,
  request: PermissionRequest,
): PermissionDecision | undefined {
  if (config.policy.askUser.some((pattern) => matchesPattern(pattern, request))) {
    return escalate('gated', 'User approval required by policy')
  }
  return undefined
}

function applyAllowRules(
  config: PermissionSupervisorConfig,
  request: PermissionRequest,
): PermissionDecision | undefined {
  // After deny and ask_user, so an explicit policy still wins over the read-only tier.
  if (config.readOnlyTier && isReadOnlyRequest(request)) {
    return fallbackDecision(request, 'allow', 'Read-only action (deterministic tier)')
  }

  if (config.policy.allow.some((pattern) => matchesPattern(pattern, request))) {
    const optionId = optionForAction(request, 'allow')
    return decisionFromAction(optionId ? 'choose' : 'allow', 'Allowed by policy', optionId)
  }

  return undefined
}

function parseDecisionJson(
  content: string,
  request: PermissionRequest,
): PermissionDecision | undefined {
  const match = content.match(/\{[\s\S]*\}/)
  if (!match) return undefined

  const parsed = JSON.parse(match[0]) as Partial<PermissionDecision>
  const offered = (id: unknown): id is string =>
    typeof id === 'string' && (request.options?.some((option) => option.id === id) ?? false)
  let action = parsed.action as string | undefined
  // Small models often put the option they picked in "action" ({"action":"accept","optionId":
  // "accept"} for Codex's accept/cancel). That is an unambiguous choice; rejecting it failed closed
  // and Codex's "cancel" then ended the whole turn.
  if (action !== 'allow' && action !== 'deny' && action !== 'choose' && action !== 'ask_user') {
    if (offered(parsed.optionId)) action = 'choose'
    else if (offered(action)) {
      parsed.optionId = action
      action = 'choose'
    } else return undefined
  }

  const optionId = offered(parsed.optionId) ? parsed.optionId : undefined

  return {
    action: action as PermissionDecision['action'],
    ...(optionId && { optionId }),
    ...(parsed.answer && { answer: parsed.answer }),
    reason: parsed.reason ?? 'No reason provided',
    confidence:
      typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.5,
  }
}

async function recallMemory(
  memory: MemoryManager | undefined,
  request: PermissionRequest,
): Promise<string> {
  if (!memory) return ''

  try {
    const query = [
      'permission policy',
      request.backend,
      request.kind,
      request.toolName,
      request.promptText.slice(0, 500),
    ]
      .filter(Boolean)
      .join(' ')
    const results = await memory.searchHybrid(query, {
      limit: 4,
      categories: ['preference', 'project'],
    })
    return results.map((result) => `- ${result.memory.key}: ${result.memory.value}`).join('\n')
  } catch (error) {
    log.warn('permissions', `Memory recall failed: ${error}`)
    return ''
  }
}

async function writeMemory(
  memory: MemoryManager | undefined,
  request: PermissionRequest,
  decision: PermissionDecision,
): Promise<void> {
  if (!memory) return

  try {
    const key = `permission:${request.backend}:${Date.now()}`
    await memory.set(
      key,
      [
        `${request.backend} ${request.kind} decision: ${decision.action}`,
        decision.optionId ? `option=${decision.optionId}` : undefined,
        `reason=${decision.reason}`,
        `task=${request.originalTask.slice(0, 200)}`,
      ]
        .filter(Boolean)
        .join('; '),
      { category: 'project', source: 'auto' },
    )
  } catch (error) {
    log.warn('permissions', `Memory write failed: ${error}`)
  }
}

/** Room for the decision JSON itself, after any thinking. */
const DECISION_MAX_TOKENS = 300

export class PermissionSupervisor {
  constructor(
    private deps: PermissionSupervisorDeps,
    private readonly sessionId?: string,
    private readonly grant?: ApprovalGrant,
    /** Where this view notes what a human decided (one code_agent run's). */
    private readonly decisions?: HumanDecisionLog,
  ) {}

  /**
   * Send `ask_user` decisions to a human and wait for the answer. Set by the process that has
   * somewhere to show the question (`egirl api`: the console inbox, /asks and push), after the
   * supervisor was built. Shared by every `forSession` view.
   */
  setApprover(approver: PermissionApprover | undefined): void {
    this.deps.approver = approver
  }

  /** The same supervisor, stamping `sessionId` on each request so the human can see whose it is. */
  forSession(sessionId: string | undefined): PermissionSupervisor {
    return sessionId
      ? new PermissionSupervisor(this.deps, sessionId, this.grant, this.decisions)
      : this
  }

  /** The same supervisor, letting the one request `grant` was issued for through once. */
  withGrant(grant: ApprovalGrant): PermissionSupervisor {
    return new PermissionSupervisor(this.deps, this.sessionId, grant, this.decisions)
  }

  /** The same supervisor, noting each human answer (or its absence) in `decisions`. */
  withDecisionLog(decisions: HumanDecisionLog): PermissionSupervisor {
    return new PermissionSupervisor(this.deps, this.sessionId, this.grant, decisions)
  }

  /**
   * An approval id for a request that stopped code-agent `session` ("claude:<id>"), for the
   * operator to pass back as `approve` when it resumes that session.
   */
  issueApproval(session: string, request: PermissionRequest, kind: ApprovalKind): string {
    return this.approvalStore().issue(session, request, kind)
  }

  /** Redeem an approval id for a resume of `session`; refused for gated or foreign ids. */
  claimApproval(id: string, session: string): ClaimResult {
    return this.approvalStore().claim(id, session)
  }

  private approvalStore(): ApprovalStore {
    this.deps.approvals ??= new ApprovalStore()
    return this.deps.approvals
  }

  private escalationConfig(): EscalationConfig {
    return this.deps.config.escalation ?? DEFAULT_ESCALATION
  }

  /** Whether the supervisor should intercept permission requests at all. */
  isActive(): boolean {
    return this.deps.config.mode !== 'bypass'
  }

  /**
   * Decide one request. An `ask_user` from the judge (or default_action) comes back marked
   * `operator`: the run stops and the operator decides. A gated one goes to the human approver;
   * unanswered, `escalation.on_unanswered` either denies it (the agent carries on) or comes back
   * marked `gated` (the run stops, resumable, and only a human can approve it).
   */
  async decide(request: PermissionRequest, hooks: DecideHooks = {}): Promise<PermissionDecision> {
    const scoped =
      this.sessionId && !request.sessionId ? { ...request, sessionId: this.sessionId } : request
    const decision = await this.decideAlone(scoped, hooks.signal)
    hooks.signal?.throwIfAborted()
    if (decision.action !== 'ask_user' || decision.escalation !== 'gated') return decision

    const { approver } = this.deps
    let answer: 'allow' | 'deny' | undefined
    let by: string | undefined
    if (approver) {
      hooks.onHumanWait?.(true)
      try {
        answer = await approver(scoped, decision.reason, hooks.signal, (who) => {
          by = who
        })
        hooks.signal?.throwIfAborted()
      } finally {
        hooks.onHumanWait?.(false)
      }
    }
    const { timeoutMs, onUnanswered } = this.escalationConfig()
    // Only what a human was actually asked: with no approver nobody waited on anyone.
    if (approver) {
      this.decisions?.record({
        what: requestLabel(scoped),
        answer,
        ...(answer && by && { by }),
        ...(!answer && { onUnanswered }),
      })
    }
    if (answer === 'allow') return fallbackDecision(scoped, 'allow', 'Approved by the user')
    if (answer === 'deny') {
      return decisionFromAction(
        'deny',
        'The user denied this action. Do not retry it; continue without it or stop and say why.',
      )
    }
    if (onUnanswered === 'halt') return decision
    const waited = approver
      ? `Nobody approved it within ${timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} min` : `${Math.round(timeoutMs / 1000)}s`}`
      : 'Nobody is available to approve it'
    return decisionFromAction(
      'deny',
      `This action needs the user's approval. ${waited}, so it is denied. Do not retry it; continue the task without it, and say in your result what was left undone.`,
    )
  }

  private async decideAlone(
    request: PermissionRequest,
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    const { config } = this.deps

    if (config.mode === 'bypass') {
      return fallbackDecision(request, 'allow', 'Permission supervisor bypassed')
    }

    const denied = applyDeny(config, request)
    if (denied) return denied

    if (config.mode === 'ask_user') {
      return escalate('gated', 'Permission supervisor configured to ask user')
    }

    const gate = applyGates(config, request)
    if (gate) return gate

    // The operator approved this exact request when it resumed the run: once, after the gates.
    if (
      this.grant &&
      !this.grant.isUsed &&
      requestFingerprint(request) === this.grant.fingerprint
    ) {
      this.grant.isUsed = true
      return fallbackDecision(request, 'allow', `Approved by the operator (${this.grant.id})`)
    }

    const ruleDecision = applyAllowRules(config, request)
    if (ruleDecision) return ruleDecision

    if (config.mode === 'rules_only' || !this.deps.localProvider) {
      const reason = 'No rule matched; used default permission action'
      if (config.defaultAction === 'ask_user') return escalate('operator', reason)
      return fallbackDecision(request, config.defaultAction, reason)
    }

    const memoryContext = config.memoryRecall ? await recallMemory(this.deps.memory, request) : ''
    const options =
      request.options?.map((option) => `${option.id}. ${option.label}`).join('\n') ?? ''

    const systemPrompt = [
      'You are egirl permission supervisor. You judge the RISK of one action by a coding agent.',
      config.thinkBeforeDeciding
        ? 'Think through the risk before deciding, but respond only with JSON.'
        : 'Decide directly and respond only with JSON.',
      'Allow ordinary reads, writes, edits, builds, tests, and local git commits inside the working directory.',
      'Deny destructive or irreversible actions: deleting outside the working directory, force-pushing, rewriting history on shared branches, publishing or releasing, touching credentials or secrets, and network access the task does not need.',
      'Judge risk only, not scope or procedure. Never deny or escalate because an action seems unrelated to the task or to some workflow; the agent decides how to do its work.',
      'Use ask_user only when an action is genuinely high risk and it is ambiguous whether it is wanted.',
      'When you deny, write the reason as concrete guidance the agent can act on, so it re-steers and retries correctly instead of just stopping.',
      'Return JSON: {"action":"allow|deny|choose|ask_user","optionId":"...","reason":"...","confidence":0.0}',
    ].join('\n')

    const userPrompt = [
      `Backend: ${request.backend}`,
      `Kind: ${request.kind}`,
      `Working directory: ${request.workingDir}`,
      `Original task: ${request.originalTask}`,
      request.toolName ? `Tool: ${request.toolName}` : undefined,
      request.toolInput ? `Tool input: ${JSON.stringify(request.toolInput)}` : undefined,
      options ? `Options:\n${options}` : undefined,
      memoryContext ? `Relevant memories:\n${memoryContext}` : undefined,
      request.recentContext ? `Recent context:\n${request.recentContext}` : undefined,
      `Prompt:\n${request.promptText.slice(-3000)}`,
      'Decision JSON:',
    ]
      .filter(Boolean)
      .join('\n\n')

    try {
      signal?.throwIfAborted()
      const response = await this.deps.localProvider.chat({
        ...(signal && { signal }),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.1,
        // Always explicit: left unset, a reasoning model's chat template thinks by default, and the
        // old 200-token cap counted that thinking. A deployment saw a decision come back empty and
        // fall to the default action, which in a background task (no user to ask) stopped the
        // code agent at its first permission request. Thinking now gets its own budget.
        thinking: { level: config.thinkBeforeDeciding ? 'low' : 'off' },
        max_tokens: config.thinkBeforeDeciding ? 2048 + DECISION_MAX_TOKENS : DECISION_MAX_TOKENS,
      })

      signal?.throwIfAborted()
      const decision = parseDecisionJson(response.content, request)
      if (!decision) {
        // Say why: an empty answer cut off at the length limit after a long think reads the same
        // as a malformed one otherwise.
        throw new Error(
          `Invalid decision JSON (finish=${response.finish_reason ?? '?'}, ` +
            `out=${response.usage.output_tokens} tok, thinking=${response.thinking?.length ?? 0} chars): ` +
            `${response.content}`,
        )
      }

      if (config.askUserBelowConfidence && decision.confidence < config.minConfidence) {
        return escalate(
          'operator',
          `Decision confidence ${decision.confidence.toFixed(2)} below threshold ${config.minConfidence.toFixed(2)}`,
        )
      }

      if (decision.action === 'ask_user') decision.escalation = 'operator'
      if (decision.action === 'allow' && request.options?.length) {
        decision.action = 'choose'
        decision.optionId = optionForAction(request, 'allow')
      }

      if (config.memoryWrite) await writeMemory(this.deps.memory, request, decision)
      return decision
    } catch (error) {
      signal?.throwIfAborted()
      // Fail closed. A supervisor that cannot produce a decision must not grant
      // the request: falling back to config.defaultAction (which defaults to
      // 'allow') let a crafted prompt auto-approve a risky action simply by
      // making the local model error or emit non-JSON. Deny instead, with a
      // reason the agent can re-steer on.
      log.warn('permissions', `Local model decision failed, denying (fail closed): ${error}`)
      return {
        action: 'deny',
        confidence: 1,
        evaluationFailed: true,
        reason:
          'Permission supervisor could not evaluate this request (local model error); denied by default. Narrow the action or retry.',
      }
    }
  }
}

export function createPermissionSupervisor(deps: PermissionSupervisorDeps): PermissionSupervisor {
  return new PermissionSupervisor(deps)
}
