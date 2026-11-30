/**
 * One agent run in the terminal, and what follows it: the reply, the context bar, and the
 * next step to offer.
 */

import { managerName, windowFill } from '../agent/status'
import type { Operator } from '../operator/types'
import { CONTINUE_PROMPT } from '../session/commands'
import type { PendingTurn, SessionController } from '../session/controller'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { createCLIEventHandler, printReply, renderDrained, renderTurnCap } from './cli-events'
import type { CLIInput } from './cli-input'
import { createRunStats, withListeners } from './cli-stats'
import { contextBar, createStatusLine, managedContextLine } from './cli-status'
import { createWaitTracker, type WaitHistory } from './cli-wait'

export interface TurnDeps {
  agent: Operator
  session: SessionController
  input: CLIInput | undefined
  /** Time-to-first-token samples, kept across runs: what "usually" means while waiting. */
  waits: WaitHistory
}

/** Window fill past which the empty prompt offers `/compact`. Matches the bar's red band. */
const COMPACT_HINT_FILL = 0.8

/** Run `first`, then everything queued or continued after it, until nothing is pending. */
export async function runTurns(first: string | PendingTurn, deps: TurnDeps): Promise<void> {
  const { session, input } = deps
  // The window size for the stats' context figure. Fetched alongside the first run rather
  // than before it: on a large history the count is not free, and the run should not wait.
  const window: Window = {}
  deps.agent
    .contextStatus()
    .then((s) => {
      // A harness-managed window has no egirl limit to show the live line's ctx % against.
      if (!s.managedBy) window.length ??= s.contextLength
      window.lastPrompt ??= s.lastPromptTokens
    })
    .catch(() => {})
  let pending: PendingTurn | undefined = typeof first === 'string' ? { text: first } : first
  while (pending !== undefined) {
    const hitCap = await runOne(pending, deps, window)
    // The reply is on screen but the prompt is not back yet: say what is still happening
    // rather than leave a pause that looks like a hang.
    const after = createStatusLine(input?.isInteractive ? { sink: (t) => input.setStatus(t) } : {})
    after.set('finishing', 'measuring context')
    const ctx = await printContext(deps.agent).finally(() => after.stop())
    if (ctx) {
      window.length = ctx.contextLength
      window.lastPrompt = ctx.lastPromptTokens
    }
    // Undefined for a harness-managed window, so the /compact hint never fires there.
    const fill = ctx?.fraction

    // Anything typed during the turn runs now rather than waiting for another return --
    // a queued message that sits unseen is worse than one that was never accepted.
    const before = session.peek().length
    pending = session.drainTurn()
    const queued = before - session.peek().length
    if (pending) {
      console.log(renderDrained(pending.text, queued))
      continue
    }
    // Something typed meanwhile takes precedence over carrying on: it may be the redirect.
    // The cap notice itself says when /auto is continuing, so no echo follows it.
    if (hitCap) {
      const isContinuing = session.shouldContinuePastCap()
      console.log(renderTurnCap(session.get().maxTurns, isContinuing))
      if (isContinuing) pending = { text: CONTINUE_PROMPT, isHarnessTurn: true }
      else input?.suggest('/continue')
    } else if (fill !== undefined && fill >= COMPACT_HINT_FILL) {
      input?.suggest('/compact')
    }
  }
}

/** One run. True when the turn cap, not the model, ended it. */
/** What the context readouts have told us about the window, for the live line. */
interface Window {
  length?: number
  lastPrompt?: number
}

async function runOne(turn: PendingTurn, deps: TurnDeps, window: Window): Promise<boolean> {
  const c = colors()
  const { session, input } = deps
  const signal = session.begin()
  const maxTurns = session.get().maxTurns
  const wait = createWaitTracker({
    history: deps.waits,
    initialPromptTokens: () => window.lastPrompt,
  })
  const stats = createRunStats({
    maxTurns,
    contextLength: () => window.length,
    queued: () => session.peek().length,
    isEnabled: () => session.get().showStats,
  })
  // 'waiting' rather than 'thinking': nothing has come back yet, so this is prefill, which on
  // a large context is minutes of genuine silence before the model even starts reasoning.
  // Calling that "thinking" would be a guess presented as fact.
  const status = createStatusLine({
    ...(input?.isInteractive && { sink: (t: string) => input.setStatus(t) }),
    extra: () => [wait.render(), stats.render()].filter(Boolean).join(`${DIM} · ${RESET}`),
  })
  status.set('waiting')
  try {
    console.log()
    // Read per run, so /reasoning, /verbose and /quiet take effect from the next one.
    const { handler, state } = createCLIEventHandler(session.get().showReasoning, status, {
      markdown: session.get().renderMarkdown,
      cwd: deps.agent.getContext().workspaceDir,
    })
    const response = await deps.agent.run(turn.text, {
      events: withListeners(handler, [wait.events, stats.events]),
      maxTurns,
      signal,
      ...(turn.isHarnessTurn && { isHarnessTurn: true }),
    })
    log.debug('cli', `[${response.provider}]`)
    if (session.wasInterrupted) {
      console.log(`\n${c.warning}stopped.${RESET}\n`)
      return false
    }
    printReply(state, response.content)
    return response.turnLimitReached === true
  } catch (error) {
    console.error(`\n${c.error}Error:${RESET} ${errorMessage(error)}\n`)
    return false
  } finally {
    status.stop()
    session.end()
  }
}

/**
 * Printed every turn rather than on demand, because the moment context pressure matters --
 * the turn before compaction discards the middle of the conversation -- is exactly the moment
 * nobody thinks to type /context. Returns the window fill, undefined when it is unknown. A
 * hosted harness that manages its own window gets a plain line and no fill or length: egirl's
 * limit is not the one that applies there.
 */
async function printContext(
  agent: Operator,
): Promise<{ fraction?: number; contextLength?: number; lastPromptTokens?: number } | undefined> {
  try {
    const ctx = await agent.contextStatus()
    if (ctx.managedBy) {
      console.log(
        `${DIM}context${RESET} ${managedContextLine(managerName(ctx.managedBy), ctx.lastPromptTokens)}\n`,
      )
      return ctx.lastPromptTokens !== undefined ? { lastPromptTokens: ctx.lastPromptTokens } : {}
    }
    const fill = windowFill(ctx)
    const history = fill.isMeasured ? ctx.totalUsed : undefined
    console.log(
      `${DIM}context${RESET} ${contextBar(fill.fraction, fill.used, ctx.contextLength, history)}\n`,
    )
    return {
      fraction: fill.fraction,
      contextLength: ctx.contextLength,
      ...(ctx.lastPromptTokens !== undefined && { lastPromptTokens: ctx.lastPromptTokens }),
    }
  } catch {
    // A status readout must never break a turn that already succeeded.
    return undefined
  }
}
