import type { AgentEventHandler } from '../agent/events'
import type { Operator } from '../operator/types'

/**
 * Which conversations have a turn running that can still take a message mid-run.
 *
 * On a chat surface a human types the way they talk: a correction, an afterthought, "oh and
 * also". Queued as the next turn, that message waits for the whole run to finish and then
 * answers a question that is already stale. Handed to the running turn instead (Operator.inject,
 * the same path the terminal's /interrupt and the API's inject use) it is seen at the next step.
 *
 * The gate is what keeps an interjection from vanishing. A turn stops listening once it has
 * produced its final reply (onResponseComplete); from then on a message would land in a run that
 * is only wrapping up, so it is refused and the transport queues it as a new turn. Any sign of
 * the run working again (a model call, a tool, streamed tokens) reopens it: the local loop does
 * continue after a final reply when an interjection is already pending.
 *
 * Keyed by the Operator, which is one per conversation. A transport opts in by passing one of
 * these to runTurn (TurnScope.liveTurns) and asking `interject` before it queues a message.
 */
interface Entry {
  open: boolean
}

export interface TrackedTurn {
  /** Merge into the run's event handler; they open and close the gate. */
  events: AgentEventHandler
  /** The run is over: stop accepting interjections for it. Idempotent. */
  end(): void
}

export class LiveTurns {
  private readonly turns = new Map<Operator, Entry>()

  /**
   * Hand `text` to the turn running on `agent`. False when there is none, it has finished
   * replying, or the operator cannot take a message mid-run -- then the caller queues it.
   */
  interject(agent: Operator, text: string): boolean {
    if (!this.isListening(agent)) return false
    return agent.inject(text)
  }

  /** Whether the turn running on `agent` would take an interjection now. */
  isListening(agent: Operator): boolean {
    return this.turns.get(agent)?.open === true
  }

  /** Start tracking one run on `agent`. */
  track(agent: Operator): TrackedTurn {
    // A second run admitted behind one already in flight waits on the operator's own queue; it
    // starts closed so nothing is injected into the run ahead of it, and opens on its own events.
    const entry: Entry = { open: !this.turns.has(agent) }
    this.turns.set(agent, entry)
    const reopen = (): void => {
      entry.open = true
    }
    return {
      events: {
        onPromptProgress: reopen,
        onThinkingToken: reopen,
        onToken: reopen,
        onToolCallStart: reopen,
        onModelTurn: reopen,
        onResponseComplete: () => {
          entry.open = false
        },
      },
      end: () => {
        entry.open = false
        if (this.turns.get(agent) === entry) this.turns.delete(agent)
      },
    }
  }
}
