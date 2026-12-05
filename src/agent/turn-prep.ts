import type { RuntimeConfig } from '../config'
import type { MemoryManager } from '../memory'
import type { Tool } from '../tools/types'
import { attachmentNote, saveImageAttachments } from './attachments'
import { type AgentContext, addMessage } from './context'
import {
  checkpointNudge,
  interjectionNudge,
  planningModePrompt,
  turnCapNudge,
  wrapupNudge,
} from './nudges'
import { injectRecalledMemory } from './recall'
import { buildResumeBriefing } from './resume-briefing'
import { CONTEXT_BREAK_THRESHOLD } from './rollover'
import { withRecord } from './run-ledger'
import type { RunState } from './run-state'
import { stampIfEnabled } from './turn-stamp'

export interface PrepareRunInputParams {
  userMessage: string
  planningMode?: boolean
  images?: string[]
  isHarnessTurn?: boolean
  resumed?: { lastActiveAt?: number }
  context: AgentContext
  memory: MemoryManager | null
  config: RuntimeConfig
}

/**
 * Seed the conversation context for an incoming run: optional resume briefing on a reloaded
 * transcript, user message (with saved image attachments if any), and recalled memory.
 */
export async function prepareRunInput(params: PrepareRunInputParams): Promise<void> {
  const { userMessage, planningMode, images, isHarnessTurn, resumed, context, memory, config } =
    params
  // The stamp goes on the principal's words; planning mode's header wraps outside it.
  const stamped = stampIfEnabled(config, userMessage)
  const userContent = planningMode ? planningModePrompt(stamped) : stamped

  if (resumed) {
    const briefing = buildResumeBriefing(context.messages, { ...resumed, now: Date.now() })
    if (briefing) addMessage(context, { role: 'user', content: briefing, ephemeral: true })
  }

  context.runImages = undefined
  context.runUserText = userMessage
  if (images?.length) {
    const saved = saveImageAttachments(context.workspaceDir, context.sessionId, images)
    context.runImages = saved.map((s) => s.path)
    const note = attachmentNote(saved)
    addMessage(context, {
      role: 'user',
      content: [
        { type: 'text', text: note ? `${userContent}\n\n${note}` : userContent },
        ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
      ],
    })
  } else {
    addMessage(context, { role: 'user', content: userContent })
  }

  await injectRecalledMemory({ userMessage, context, memory, config, isHarnessTurn })
}

export interface TurnNudgeParams {
  context: AgentContext
  state: RunState
  pendingInjections?: string[]
  consolidationInterval: number
  rolloverEnabled: boolean
  contextLength: number
  unbounded?: boolean
  maxTurns: number
  deadline?: number
  wrapupMarginMs: number
  wrapupTools: { extension: boolean; endTask: boolean }
}

/**
 * Apply turn-boundary nudges before an inference: operator interjections, consolidation/context
 * pressure checkpoints, turn-cap warnings, and wall-clock deadline wrap-up warnings.
 */
export function applyTurnNudges(params: TurnNudgeParams): void {
  const {
    context,
    state,
    pendingInjections,
    consolidationInterval,
    rolloverEnabled,
    contextLength,
    unbounded,
    maxTurns,
    deadline,
    wrapupMarginMs,
    wrapupTools,
  } = params

  if (pendingInjections && pendingInjections.length > 0) {
    for (const injected of pendingInjections.splice(0)) {
      addMessage(context, { role: 'user', content: interjectionNudge(injected) })
    }
  }

  if (consolidationInterval > 0 || rolloverEnabled) {
    const onInterval =
      consolidationInterval > 0 &&
      state.turns > 1 &&
      (state.turns - 1) % consolidationInterval === 0
    const utilization = state.lastInputTokens / Math.max(1, contextLength)
    const minGap = consolidationInterval > 0 ? consolidationInterval : Infinity
    const contextPressed =
      utilization >= CONTEXT_BREAK_THRESHOLD && state.turns - state.lastContextBreakTurn >= minGap
    if (onInterval || contextPressed) {
      if (contextPressed) state.lastContextBreakTurn = state.turns
      addMessage(context, {
        role: 'user',
        content: checkpointNudge(contextPressed, rolloverEnabled),
      })
    }
  }

  const capNudge = unbounded ? undefined : turnCapNudge(state.turns, maxTurns)
  if (capNudge) {
    addMessage(context, { role: 'user', content: withRecord(capNudge, state.ledger) })
  }

  if (deadline && state.wrapupWarned && Date.now() < deadline - wrapupMarginMs) {
    state.wrapupWarned = false
  }
  if (deadline && !state.wrapupWarned && Date.now() >= deadline - wrapupMarginMs) {
    state.wrapupWarned = true
    const minsLeft = Math.max(1, Math.round((deadline - Date.now()) / 60_000))
    const content = withRecord(wrapupNudge(minsLeft, wrapupTools), state.ledger)
    addMessage(context, { role: 'user', content })
  }
}

/** The run's inline tools: the loop's own (rollover) plus any the caller passed for this run. */
export function mergeTools(
  intrinsic: Map<string, Tool> | undefined,
  extra: Map<string, Tool> | undefined,
): Map<string, Tool> | undefined {
  if (!extra || extra.size === 0) return intrinsic
  return new Map([...(intrinsic ?? []), ...extra])
}
