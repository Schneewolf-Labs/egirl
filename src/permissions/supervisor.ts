import type { MemoryManager } from '../memory'
import type { LLMProvider } from '../providers/types'
import { log } from '../util/logger'
import { isReadOnlyRequest } from './read-only'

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
}

/**
 * A human's answer to an escalated request: allow or deny, or undefined when nobody answered in
 * time (the request then stays `ask_user`, which halts the code agent as before).
 */
export type PermissionApprover = (
  request: PermissionRequest,
  reason: string,
) => Promise<'allow' | 'deny' | undefined>

export interface PermissionSupervisorDeps {
  config: PermissionSupervisorConfig
  localProvider?: LLMProvider
  memory?: MemoryManager
  /** Where an `ask_user` decision waits for a human. Absent: `ask_user` halts the agent. */
  approver?: PermissionApprover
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

function applyRules(
  config: PermissionSupervisorConfig,
  request: PermissionRequest,
): PermissionDecision | undefined {
  if (config.policy.deny.some((pattern) => matchesPattern(pattern, request))) {
    return decisionFromAction('deny', 'Denied by permission_supervisor.policy.deny')
  }

  if (config.policy.askUser.some((pattern) => matchesPattern(pattern, request))) {
    return decisionFromAction('ask_user', 'User approval required by policy')
  }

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
    return sessionId ? new PermissionSupervisor(this.deps, sessionId) : this
  }

  /** Whether the supervisor should intercept permission requests at all. */
  isActive(): boolean {
    return this.deps.config.mode !== 'bypass'
  }

  async decide(request: PermissionRequest): Promise<PermissionDecision> {
    const scoped =
      this.sessionId && !request.sessionId ? { ...request, sessionId: this.sessionId } : request
    const decision = await this.decideAlone(scoped)
    const { approver } = this.deps
    if (decision.action !== 'ask_user' || !approver) return decision
    const answer = await approver(scoped, decision.reason)
    if (answer === 'allow') return fallbackDecision(scoped, 'allow', 'Approved by the user')
    if (answer === 'deny') {
      return decisionFromAction(
        'deny',
        'The user denied this action. Do not retry it; continue without it or stop and say why.',
      )
    }
    return decision
  }

  private async decideAlone(request: PermissionRequest): Promise<PermissionDecision> {
    const { config } = this.deps

    if (config.mode === 'bypass') {
      return fallbackDecision(request, 'allow', 'Permission supervisor bypassed')
    }

    if (config.mode === 'ask_user') {
      return decisionFromAction('ask_user', 'Permission supervisor configured to ask user')
    }

    const ruleDecision = applyRules(config, request)
    if (ruleDecision) return ruleDecision

    if (config.mode === 'rules_only' || !this.deps.localProvider) {
      return fallbackDecision(
        request,
        config.defaultAction,
        'No rule matched; used default permission action',
      )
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
      const response = await this.deps.localProvider.chat({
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
        return decisionFromAction(
          'ask_user',
          `Decision confidence ${decision.confidence.toFixed(2)} below threshold ${config.minConfidence.toFixed(2)}`,
        )
      }

      if (decision.action === 'allow' && request.options?.length) {
        decision.action = 'choose'
        decision.optionId = optionForAction(request, 'allow')
      }

      if (config.memoryWrite) await writeMemory(this.deps.memory, request, decision)
      return decision
    } catch (error) {
      // Fail closed. A supervisor that cannot produce a decision must not grant
      // the request: falling back to config.defaultAction (which defaults to
      // 'allow') let a crafted prompt auto-approve a risky action simply by
      // making the local model error or emit non-JSON. Deny instead, with a
      // reason the agent can re-steer on.
      log.warn('permissions', `Local model decision failed, denying (fail closed): ${error}`)
      return fallbackDecision(
        request,
        'deny',
        'Permission supervisor could not evaluate this request (local model error); denied by default. Narrow the action or retry.',
      )
    }
  }
}

export function createPermissionSupervisor(deps: PermissionSupervisorDeps): PermissionSupervisor {
  return new PermissionSupervisor(deps)
}
