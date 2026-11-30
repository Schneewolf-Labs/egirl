/**
 * The console as a report target.
 *
 * `report` already treats a human as a slow peer: send on some outbound channel, park on the
 * ReplyBroker, resume when they answer. That worked for Discord and XMPP and left the console —
 * the surface actually being used — unable to receive an escalation at all. An instance with no
 * chat channel configured had nowhere to put "this one is yours", so the question died in a tool
 * error and the agent went back to guessing.
 *
 * This is an outbound channel whose "send" is simply "hold it where the console can see it".
 * Answering in the browser resolves the same promise a Discord reply would have.
 *
 * Deliberately in memory: an ask only exists while a run is parked on it, and that run does not
 * survive a restart either. Persisting the question would just resurrect a prompt whose asker is
 * already gone.
 */

import { errorMessage } from '../util/errors'
import { log } from '../util/logger'

export interface ConsoleAsk {
  id: string
  /** Who is asking: the instance that raised the escalation. */
  from: string
  /** Report target the answer must be delivered back through. */
  target: string
  question: string
  askedAt: number
  /**
   * 'ask' blocks an agent on your answer; 'notice' is one-way and just wants dismissing;
   * 'suggestion' is a non-blocking proposal the principal can act on or ignore;
   * 'permission' is a code agent's escalated permission request, answered allow or deny.
   */
  kind: 'ask' | 'notice' | 'permission' | 'suggestion'
  /** The egirl session that is waiting, when known. */
  sessionId?: string
  /** For kind 'permission': what the code agent wants to do and why. */
  permission?: PermissionAskDetails
}

export interface PermissionAskDetails {
  /** Which code agent is asking: claude, codex, opencode, acp. */
  backend: string
  tool?: string
  /** The shell command, when the request is to run one. */
  command?: string
  input?: unknown
  /** The agent's own description of the request. */
  reason: string
  /** Why the supervisor sent it up instead of deciding. */
  supervisorReason: string
  workingDir: string
}

export type PermissionAnswer = 'allow' | 'deny'

interface WaitingPermission {
  resolve: (answer: PermissionAnswer | undefined) => void
  timer: ReturnType<typeof setTimeout>
}

export class ConsoleInbox {
  private asks = new Map<string, ConsoleAsk>()
  private waiting = new Map<string, WaitingPermission>()
  private listeners: Array<(ask: ConsoleAsk) => void> = []
  private seq = 0

  /**
   * @param selfName the instance doing the asking. Every ask in this inbox comes from it, and
   *   labelling a card with the *target* instead would caption it with the name of the person
   *   reading it — "nick is asking you" — which is nonsense.
   */
  constructor(private readonly selfName: string) {}

  /** Called with every new ask or permission request (not notices): the push hook. */
  onAsk(listener: (ask: ConsoleAsk) => void): void {
    this.listeners.push(listener)
  }

  private announce(ask: ConsoleAsk): void {
    for (const listener of this.listeners) {
      try {
        listener(ask)
      } catch (e) {
        log.warn('report', `ask listener failed: ${errorMessage(e)}`)
      }
    }
  }

  /** The outbound half: called by the report tool when the target channel is `console`. */
  send = async (target: string, message: string): Promise<void> => {
    this.add(target, message)
  }

  /** A blocking `report` ask: like `send`, plus the session that waits and a push. */
  ask = async (target: string, message: string, sessionId?: string): Promise<void> => {
    this.announce(this.add(target, message, sessionId))
  }

  private add(target: string, message: string, sessionId?: string): ConsoleAsk {
    this.seq++
    const id = `ask${this.seq}`
    const ask: ConsoleAsk = {
      id,
      from: this.selfName,
      // The channel target is who the answer routes back through, not who is asking.
      target,
      question: message,
      askedAt: Date.now(),
      kind: 'ask',
      ...(sessionId && { sessionId }),
    }
    this.asks.set(id, ask)
    return ask
  }

  /**
   * Hold a code agent's escalated permission request until a human answers it, or `timeoutMs`
   * passes (undefined: nobody answered, and the agent halts as it would have without this).
   */
  askPermission(
    details: PermissionAskDetails,
    timeoutMs: number,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<PermissionAnswer | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    this.seq++
    const id = `ask${this.seq}`
    const tool = details.command ?? details.tool ?? details.backend
    const ask: ConsoleAsk = {
      id,
      from: this.selfName,
      target: 'permission',
      question: `${details.backend} wants to use ${tool}. ${details.reason}`,
      askedAt: Date.now(),
      kind: 'permission',
      ...(sessionId && { sessionId }),
      permission: details,
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(id, undefined), timeoutMs)
      this.waiting.set(id, { resolve, timer })
      this.asks.set(id, ask)
      this.announce(ask)
      // Answered elsewhere (a chat reply): withdrawn, so it leaves /asks.
      signal?.addEventListener('abort', () => this.settle(id, undefined), { once: true })
    })
  }

  /** Answer a waiting permission request. False when nothing is waiting on it any more. */
  answerPermission(id: string, answer: PermissionAnswer): boolean {
    return this.settle(id, answer)
  }

  private settle(id: string, answer: PermissionAnswer | undefined): boolean {
    const waiting = this.waiting.get(id)
    this.asks.delete(id)
    if (!waiting) return false
    this.waiting.delete(id)
    clearTimeout(waiting.timer)
    waiting.resolve(answer)
    return true
  }

  /**
   * A one-way notification card: task run results, milestones. Nothing awaits an answer —
   * the console shows it until dismissed. Without this, a task whose channel has no outbound
   * sender logs a warning and its reports are never seen at all.
   */
  notice = async (target: string, message: string): Promise<void> => {
    this.seq++
    const id = `ask${this.seq}`
    this.asks.set(id, {
      id,
      from: this.selfName,
      target,
      question: message,
      askedAt: Date.now(),
      kind: 'notice',
    })
  }

  /**
   * A non-blocking suggestion from the agent: a proposed follow-up action the principal may act
   * on or ignore. Does not trigger push/ask listeners and stays visible until dismissed or pruned.
   */
  suggest = async (target: string, message: string, sessionId?: string): Promise<void> => {
    this.seq++
    const id = `ask${this.seq}`
    this.asks.set(id, {
      id,
      from: this.selfName,
      target,
      question: message,
      askedAt: Date.now(),
      kind: 'suggestion',
      ...(sessionId && { sessionId }),
    })
  }

  list(): ConsoleAsk[] {
    return [...this.asks.values()].sort((a, b) => a.askedAt - b.askedAt)
  }

  get(id: string): ConsoleAsk | undefined {
    return this.asks.get(id)
  }

  /**
   * Remove an ask once it has been answered — or abandoned when its asker timed out. A dismissed
   * permission request counts as unanswered: the agent halts, as if nobody had looked.
   */
  resolve(id: string): boolean {
    if (this.waiting.has(id)) return this.settle(id, undefined)
    return this.asks.delete(id)
  }

  /**
   * Drop asks whose asker has certainly stopped waiting. The broker resolves a timed-out ask on
   * its own, but nothing tells the inbox — without this, the console would keep showing
   * questions that nobody is listening for an answer to, which is worse than showing none.
   */
  prune(maxAgeMs: number, now = Date.now()): number {
    let dropped = 0
    for (const [id, ask] of this.asks) {
      // A permission request has its own timer, which also tells the waiting agent.
      if (this.waiting.has(id)) continue
      // Notices and suggestions have no waiting asker to outlive — keep them a full day so an
      // overnight run's update or proposal is still there in the morning.
      const limit =
        ask.kind === 'notice' || ask.kind === 'suggestion'
          ? Math.max(maxAgeMs, 24 * 60 * 60 * 1000)
          : maxAgeMs
      if (now - ask.askedAt > limit) {
        this.asks.delete(id)
        dropped++
      }
    }
    return dropped
  }
}
