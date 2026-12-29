import { subscribeAll } from '../agent/session-events'
import type { SessionMutex } from '../agent/session-mutex'
import { placeholderLimitName } from '../agent/turn-limit'
import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import type { ConversationStore } from '../conversation'
import type { HaltSwitch } from '../halt/state'
import type { MemoryManager } from '../memory'
import type { OperatorBuilder } from '../operator'
import type { PrincipalLine } from '../principal/line'
import { providerPolicyError } from '../providers/provider-failure'
import type { LLMProvider } from '../providers/types'
import type { ToolExecutor } from '../tools'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { lateBy, wakeLateNote } from './at-time'
import { parseScheduleExpression } from './cron'
import { RunDeadline } from './deadline'
import { classifyError, getRetryPolicy } from './error-classify'
import { type ExecutionOutcome, executeTaskBody, formatStateBrief } from './execute'
import { MAILBOX_TASK_NAME } from './mailbox-task'
import { hashTaskResult, notifyTask, shouldNotifyTask } from './notify'
import { canDeliverReminder, REMINDER_RETRY_MS, runReminder } from './reminder'
import { calculateNextRun, isWithinBusinessHours, parseBusinessHours } from './schedule'
import type { TaskStore } from './store'
import {
  createTaskControls,
  type EndRequest,
  endContent,
  type TaskControls,
  timeoutResumeNudge,
  turnLimitResumeNudge,
} from './task-controls'
import type { Task, TaskRun, TasksConfig } from './types'

export { formatStateBrief }
// Re-exported from the canonical definition in channels/types so tasks can deliver cards too.
export type { OutboundChannel }

/** How long past its hard timeout a claimed run holds the task before another process may take it. */
const CLAIM_LEASE_MARGIN_MS = 10 * 60_000

/**
 * How soon a run interrupted by shutdown is due again. Not immediately: the dying process's
 * aborted execution may still be winding down (persisting its transcript) until it exits, and
 * another live process on this tasks.db must not start the task beside it.
 */
const SHUTDOWN_REARM_DELAY_MS = 30_000

/**
 * Built-in tasks that run every few minutes and usually find nothing to do. Their start is
 * logged at debug; the task logs at info itself when a run does something.
 */
const QUIET_TASK_NAMES: ReadonlySet<string> = new Set([MAILBOX_TASK_NAME])

/**
 * A run stopped at its cap before a reply is booked with this error; resume reads it back. The
 * limit is named as the stand-in named it: "N-turn limit", or "N-tool-call limit" on Codex.
 */
const TURN_LIMIT_ERROR = /^Stopped at the (\d+-(?:turn|tool-call) limit) before writing a reply/

function turnLimitError(outcome: ExecutionOutcome): string {
  const limit = placeholderLimitName(outcome.content) ?? `${outcome.turns ?? 0}-turn limit`
  return `Stopped at the ${limit} before writing a reply`
}

export interface TaskRunnerDeps {
  config: RuntimeConfig
  tasksConfig: TasksConfig
  store: TaskStore
  toolExecutor: ToolExecutor
  localProvider: LLMProvider
  auxProvider?: LLMProvider
  memory: MemoryManager | undefined
  outbound: Map<string, OutboundChannel>
  /** Conversation store for tasks with persist_conversation enabled */
  conversationStore?: ConversationStore
  /** Shared mutex to serialize agent runs across entry points */
  sessionMutex?: SessionMutex
  /**
   * Called when a run parks waiting on a human. This is the one moment where the difference
   * between a console and a notification matters: the agent has stopped, and nothing will move
   * until somebody answers -- which they cannot do if they do not know.
   */
  onAwaitingInput?: (task: Task) => void
  /** One pass over the Wald mailbox, for the seeded `mailbox` task. Absent = mailbox off here. */
  pollMailbox?: () => Promise<string>
  /**
   * Whether this process has a mailbox now (it is built after the runner). False = the
   * `mailbox` task is left for another process on the same tasks.db. Absent = pollMailbox decides.
   */
  hasMailbox?: () => boolean
  /** Builds the operator a run drives: the instance's own kind. Absent = the local loop. */
  buildOperator?: OperatorBuilder
  /**
   * The instance's halt switch (src/halt). While halted nothing starts: due tasks stay due and
   * run once on resume. A halt aborts the runs in flight, booked like a shutdown: interrupted,
   * re-armed, the task left active.
   */
  halt?: HaltSwitch
  /** The `[principal]` line reminders are delivered on. Absent = reminders go to the task channel. */
  principal?: PrincipalLine
}

/** Abort reasons that end a run without it counting against the task (see recordInterrupted). */
type Interruption = 'shutdown' | 'halt'

function interruption(reason: unknown): Interruption | undefined {
  return reason === 'shutdown' || reason === 'halt' ? reason : undefined
}

export class TaskRunner {
  private deps: TaskRunnerDeps
  private tickTimer: ReturnType<typeof setInterval> | undefined
  private runningCount = 0
  private runningTasks: Map<string, { controller: AbortController }> = new Map()
  /** Leases this process holds on the shared store (task id → the lease_until it claimed). */
  private leases: Map<string, number> = new Map()
  /** Running tasks whose session got a reply mid-run; see noteReply(). */
  private repliedDuringRun = new Set<string>()
  private lastInteractionAt: number = Date.now()
  private unsubscribeBus: (() => void) | undefined
  private unsubscribeHalt: (() => void) | undefined
  private hasLoggedMailboxSkip = false

  constructor(deps: TaskRunnerDeps) {
    this.deps = deps
  }

  start(): void {
    // Re-arm active scheduled tasks left with no nextRunAt. A process restart that killed a
    // run mid-flight skipped the completion path that reschedules, leaving the task active
    // but permanently unscheduled — it then sat parked until someone triggered it by hand.
    for (const task of this.deps.store.list({ status: 'active' })) {
      if (
        task.kind === 'scheduled' &&
        !task.nextRunAt &&
        (task.intervalMs || task.cronExpression)
      ) {
        this.deps.store.update(
          task.id,
          { nextRunAt: Date.now() },
          'Re-armed on startup: active with no scheduled run',
        )
        log.info('tasks', `Re-armed ${task.name} (${task.id}): active with no nextRunAt`)
      }
    }
    // Presence, for discovery's idle check: any run that is not a task's own is a human talking
    // to the agent on some channel.
    this.unsubscribeBus = subscribeAll((sessionId, event) => {
      if (event.t === 'run_start' && !sessionId.startsWith('task:')) this.recordInteraction()
    })
    this.unsubscribeHalt = this.deps.halt?.onChange((state) => {
      if (!state.halted) return
      for (const [, entry] of this.runningTasks) entry.controller.abort('halt')
    })
    const { tickIntervalMs } = this.deps.tasksConfig
    this.tickTimer = setInterval(() => this.tick(), tickIntervalMs)
    log.debug('tasks', `Task runner started (tick=${tickIntervalMs}ms)`)
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.tickTimer = undefined
    this.unsubscribeBus?.()
    this.unsubscribeBus = undefined
    this.unsubscribeHalt?.()
    this.unsubscribeHalt = undefined

    for (const [, entry] of this.runningTasks) {
      entry.controller.abort('shutdown')
    }
    this.runningTasks.clear()
    for (const taskId of [...this.leases.keys()]) this.releaseLeaseOf(taskId)

    log.info('tasks', 'Task runner stopped')
  }

  /** Record user interaction for idle detection (used by discovery) */
  recordInteraction(): void {
    this.lastInteractionAt = Date.now()
  }

  getLastInteractionAt(): number {
    return this.lastInteractionAt
  }

  isRunning(): boolean {
    return this.tickTimer !== undefined
  }

  isIdle(): boolean {
    return this.runningCount === 0
  }

  /** The instance is halted: nothing autonomous may start. */
  isHalted(): boolean {
    return this.deps.halt?.isHalted() ?? false
  }

  /** This process is draining for a restart (src/halt/drain.ts): nothing new may start. */
  isDraining(): boolean {
    return this.deps.halt?.drain.isDraining() ?? false
  }

  getCurrentTaskId(): string | undefined {
    const first = this.runningTasks.keys().next()
    return first.done ? undefined : first.value
  }

  /** All currently executing task IDs */
  getRunningTaskIds(): string[] {
    return [...this.runningTasks.keys()]
  }

  /**
   * Abort a task's in-flight run. Returns false if the task is not currently executing.
   * The run ends the same way a timeout does — through the AbortController the run was
   * started with — so cleanup and run bookkeeping are identical to every other abort.
   */
  abortTask(taskId: string): boolean {
    const entry = this.runningTasks.get(taskId)
    if (!entry) return false
    entry.controller.abort('user')
    return true
  }

  /** Activate a task — set next_run for scheduled/oneshot */
  activateTask(taskId: string): void {
    const task = this.deps.store.get(taskId)
    if (!task) return

    if (task.kind === 'scheduled') {
      const nextRunAt = this.calculateTaskNextRun(task)
      this.deps.store.update(taskId, { nextRunAt })
    }
    if (task.kind === 'oneshot') {
      this.deps.store.update(taskId, { nextRunAt: task.dueAt ?? Date.now() })
    }
  }

  /**
   * A reply landed on the task's session while it was not parked. If the task is running, the
   * run cannot see it (its loop loaded the transcript before the reply was written), so when
   * the run then parks on an unanswered ask it runs again instead: nothing else would wake it.
   * Model: formal/TaskRunner.tla (NoLostWakeup).
   */
  noteReply(taskId: string): void {
    if (this.runningTasks.has(taskId)) this.repliedDuringRun.add(taskId)
  }

  /**
   * Trigger a task immediately regardless of schedule. Refuses a task that is already running:
   * two executions would share its transcript and workspace. Model: formal/TaskRunner.tla.
   */
  async runNow(taskId: string): Promise<TaskRun | undefined> {
    const task = this.deps.store.get(taskId)
    if (!task) return undefined
    if (this.runningTasks.has(taskId)) throw new Error(`Task ${taskId} is already running`)
    if (this.deps.halt?.isHalted()) throw new Error('The instance is halted: /resume first')
    if (this.isDraining()) throw new Error('Restarting for an update: try again in a moment')
    if (task.remind !== undefined) return runReminder(this.deps, task)
    return this.executeTask(task)
  }

  private calculateTaskNextRun(task: Task, now?: Date): number {
    const currentTime = now ?? new Date()
    const businessHours = task.businessHours ? parseBusinessHours(task.businessHours) : undefined

    if (task.cronExpression) {
      const schedule = parseScheduleExpression(task.cronExpression)
      if (schedule) {
        return calculateNextRun({
          cronSchedule: schedule,
          businessHours,
          now: currentTime,
        })
      }
    }

    return calculateNextRun({
      intervalMs: task.intervalMs,
      businessHours,
      now: currentTime,
    })
  }

  private async tick(): Promise<void> {
    // Due tasks stay due through a drain and run after the restart.
    if (this.deps.halt?.isHalted() || this.isDraining()) return
    const due = this.deps.store.getDueTasks(Date.now())
    // Reminders run no model, so they do not wait for a free run slot.
    for (const task of due) if (task.remind !== undefined) this.dispatchReminder(task)

    const maxConcurrent = this.deps.tasksConfig.maxConcurrentTasks
    for (const task of due) {
      if (this.runningCount >= maxConcurrent) return
      if (task.remind !== undefined) continue
      if (this.runningTasks.has(task.id)) continue
      if (task.name === MAILBOX_TASK_NAME && !this.canRunMailbox()) continue

      if (task.dependsOn) {
        const dep = this.deps.store.get(task.dependsOn)
        if (dep) {
          const lastRun = this.deps.store.getLastSuccessfulRun(dep.id)
          if (
            !lastRun ||
            (task.lastRunAt && lastRun.completedAt && lastRun.completedAt <= task.lastRunAt)
          ) {
            continue
          }
        }
      }

      if (task.businessHours) {
        const hours = parseBusinessHours(task.businessHours)
        if (hours && !isWithinBusinessHours(new Date(), hours)) {
          const nextRunAt = this.calculateTaskNextRun(task)
          this.deps.store.update(task.id, { nextRunAt })
          continue
        }
      }

      const leaseUntil = Date.now() + this.maxRunMs() + CLAIM_LEASE_MARGIN_MS
      if (
        task.nextRunAt === undefined ||
        !this.deps.store.claimDue(task.id, task.nextRunAt, leaseUntil, {
          now: Date.now(),
          maxConcurrent,
        })
      ) {
        continue
      }
      this.leases.set(task.id, leaseUntil)

      this.executeTask(task).catch((err) =>
        log.error('tasks', `Scheduled task ${task.id} failed: ${err}`),
      )
    }
  }

  /** Claim a due reminder and send it; one this process cannot send is left for another. */
  private dispatchReminder(task: Task): void {
    if (task.nextRunAt === undefined || !canDeliverReminder(this.deps, task)) return
    const leaseUntil = Date.now() + REMINDER_RETRY_MS
    if (!this.deps.store.claimDue(task.id, task.nextRunAt, leaseUntil)) return
    this.leases.set(task.id, leaseUntil)
    runReminder(this.deps, task)
      .catch((err) => log.error('tasks', `Reminder ${task.id} failed: ${errorMessage(err)}`))
      .finally(() => this.releaseLeaseOf(task.id))
  }

  /**
   * A process without a mailbox must not claim the mailbox task: its run would succeed with
   * nothing done, and the process that can read the inbox would never get it.
   */
  private canRunMailbox(): boolean {
    const { pollMailbox, hasMailbox } = this.deps
    if (pollMailbox && (hasMailbox?.() ?? true)) return true
    if (!this.hasLoggedMailboxSkip) {
      this.hasLoggedMailboxSkip = true
      log.debug('tasks', 'No mailbox in this process: leaving the mailbox task to another process')
    }
    return false
  }

  /** Release the shared-store lease this process claimed for `taskId`, if any. Never throws. */
  private releaseLeaseOf(taskId: string): void {
    const leaseUntil = this.leases.get(taskId)
    if (leaseUntil === undefined) return
    this.leases.delete(taskId)
    try {
      this.deps.store.releaseLease(taskId, leaseUntil)
    } catch (err) {
      log.warn('tasks', `Could not release the lease on ${taskId} (it expires on its own): ${err}`)
    }
  }

  /** Longest a run can last: its budget plus every extension it could be granted. */
  private maxRunMs(): number {
    const { taskTimeoutMs, extensions, maxExtensionRatio } = this.deps.tasksConfig
    return taskTimeoutMs * (1 + (extensions ? Math.max(0, maxExtensionRatio) : 0))
  }

  private async executeTask(task: Task): Promise<TaskRun> {
    this.runningCount++
    const abortController = new AbortController()
    this.runningTasks.set(task.id, { controller: abortController })

    const resume = this.stoppedRunToResume(task)
    // A wake-up set for a time (`at`) that starts late is told so, and by how much.
    const late = task.kind === 'oneshot' ? lateBy(task.dueAt, Date.now()) : undefined
    const run = this.deps.store.createRun(task.id)
    const timeoutMs = this.deps.tasksConfig.taskTimeoutMs
    const signal = abortController.signal
    const deadline = new RunDeadline(timeoutMs, () => abortController.abort('timeout'))
    const wrapupMarginMs = Math.min(Math.round(timeoutMs * 0.15), 10 * 60_000)
    const controls = this.createControls(task, deadline)

    const startLevel = QUIET_TASK_NAMES.has(task.name) ? 'debug' : 'info'
    log[startLevel]('tasks', `Executing task: ${task.name} (${task.id})`)

    const execution = executeTaskBody(this.deps, task, {
      signal,
      deadline: () => deadline.at,
      wrapupMarginMs,
      extraTools: controls?.tools,
      resume,
      ...(late !== undefined &&
        task.dueAt !== undefined && {
          lateNote: wakeLateNote(task.dueAt, late),
        }),
      ended: () => controls?.endRequest() !== undefined,
    })
    try {
      const outcome = await Promise.race([execution, deadline.expired])
      const stopped = interruption(signal.reason)
      if (outcome.aborted && stopped) return this.recordInterrupted(task, run, stopped)
      const ended = controls?.endRequest()
      if (ended) return await this.recordEnded(task, run, ended, outcome.tokensUsed)
      if (outcome.aborted && signal.reason === 'timeout') {
        throw new Error(`Task timed out after ${timeoutMs + deadline.extended}ms`)
      }
      if (outcome.noReply && !outcome.aborted && !outcome.awaitingInput) {
        return await this.recordTurnLimitStop(task, run, outcome)
      }
      if (task.kind === 'oneshot' && !outcome.awaitingInput && !outcome.content.trim()) {
        throw new Error('Run ended without a final answer (empty result)')
      }
      return await this.recordSuccess(task, run, outcome)
    } catch (err) {
      const stopped = interruption(signal.reason)
      if (stopped) return this.recordInterrupted(task, run, stopped)
      const ended = controls?.endRequest()
      if (ended) return await this.recordEnded(task, run, ended)
      const errorMsg = errorMessage(err)
      const policyMessage = errorMessage(providerPolicyError(err))

      if (task.unbounded && /timed out after/.test(policyMessage)) {
        log.info('tasks', `Task ${task.name}: reached its time budget — wrapped up (not a failure)`)
        this.deps.store.update(task.id, {
          lastRunAt: Date.now(),
          runCount: task.runCount + 1,
          consecutiveFailures: 0,
          lastErrorKind: undefined,
        })
        if (task.kind === 'scheduled') {
          this.deps.store.update(task.id, { nextRunAt: this.calculateTaskNextRun(task) })
        }
        const note = '[Reached the round time budget and wrapped up — continues next run.]'
        this.deps.store.completeRun(run.id, { status: 'success', result: note })
        await this.triggerDependents(task.id)
        return { ...run, status: 'success', result: note, completedAt: Date.now() }
      }

      log.warn('tasks', `Task ${task.name} failed: ${errorMsg}`)

      const errorKind = classifyError(policyMessage)
      const failures = task.consecutiveFailures + 1
      const policy = getRetryPolicy(errorKind, failures)

      log.info('tasks', `Task ${task.name}: error classified as ${errorKind} — ${policy.reason}`)

      this.deps.store.update(task.id, {
        lastRunAt: Date.now(),
        consecutiveFailures: failures,
        lastErrorKind: errorKind,
      })

      if (policy.shouldPause) {
        this.deps.store.update(
          task.id,
          { status: 'paused' },
          `${policy.reason} (${errorKind}: ${errorMsg.slice(0, 100)})`,
        )
        await notifyTask(
          this.deps.outbound,
          task,
          `Task "${task.name}" paused: ${policy.reason}\nLast error (${errorKind}): ${errorMsg}`,
        )
      } else if (policy.shouldRetry && task.kind === 'scheduled') {
        const nextRunAt = Date.now() + policy.backoffMs
        this.deps.store.update(task.id, { nextRunAt })
        log.info('tasks', `Task ${task.name}: retrying in ${Math.round(policy.backoffMs / 1000)}s`)
      }

      if (task.notify === 'on_failure' || task.notify === 'always') {
        await notifyTask(
          this.deps.outbound,
          task,
          `Task "${task.name}" failed (${errorKind}): ${errorMsg}`,
        )
      }

      this.deps.store.completeRun(run.id, { status: 'failure', error: errorMsg, errorKind })
      return { ...run, status: 'failure', error: errorMsg, errorKind, completedAt: Date.now() }
    } finally {
      deadline.clear()
      // The slot is freed when the execution ends, not when this stops waiting for it.
      // Model: formal/TaskRunner.tla (OneLiveExecution).
      const release = () => {
        controls?.dispose()
        this.runningCount--
        this.runningTasks.delete(task.id)
        this.repliedDuringRun.delete(task.id)
        this.releaseLeaseOf(task.id)
      }
      execution.then(release, release)
    }
  }

  /** Book a run that finished: reschedule, park, or retire the task as its kind and answer call for. */
  private async recordSuccess(
    task: Task,
    run: TaskRun,
    outcome: Pick<
      ExecutionOutcome,
      'content' | 'awaitingInput' | 'tokensUsed' | 'turnLimitReached' | 'turns'
    >,
  ): Promise<TaskRun> {
    const { awaitingInput, tokensUsed, turnLimitReached } = outcome
    // It replied, so it is booked as done, but whoever reads the result is told it was cut short.
    const result = turnLimitReached
      ? `[Stopped at its turn/tool-call limit: the reply below is where the run got to.]\n\n${outcome.content}`
      : outcome.content
    if (!outcome.content.trim()) {
      log.warn(
        'tasks',
        `Task ${task.name} finished with an empty result (${tokensUsed ?? 0} tokens)`,
      )
    }
    const resultHash = await hashTaskResult(result)
    const shouldNotify = shouldNotifyTask(task, resultHash)

    this.deps.store.update(task.id, {
      lastRunAt: Date.now(),
      runCount: task.runCount + 1,
      consecutiveFailures: 0,
      lastErrorKind: undefined,
      lastResultHash: resultHash,
    })

    if (awaitingInput && this.repliedDuringRun.has(task.id)) {
      this.deps.store.update(
        task.id,
        { nextRunAt: Date.now() },
        'Reply arrived during the run — running again instead of parking',
      )
    } else if (awaitingInput) {
      if (this.deps.store.get(task.id)?.status === 'active') {
        this.deps.store.update(
          task.id,
          { status: 'awaiting' },
          'Parked: report ask went unanswered — awaiting supervisor input',
        )
        try {
          this.deps.onAwaitingInput?.(task)
        } catch {}
      }
    } else if (task.kind === 'scheduled') {
      const nextRunAt = this.calculateTaskNextRun(task)
      this.deps.store.update(task.id, { nextRunAt })
    } else if (task.kind === 'oneshot') {
      const done = this.deps.store.get(task.id)?.status === 'active'
      this.deps.store.update(
        task.id,
        done ? { nextRunAt: undefined, status: 'done' } : { nextRunAt: undefined },
        done ? 'Oneshot finished' : undefined,
      )
    }

    if (task.maxRuns && task.runCount + 1 >= task.maxRuns) {
      this.deps.store.update(task.id, { status: 'done' }, `Reached max runs (${task.maxRuns})`)
    }

    this.deps.store.completeRun(run.id, {
      status: 'success',
      result,
      tokensUsed,
      ...(turnLimitReached && { turnLimitReached: true }),
    })

    if (shouldNotify && result) {
      await notifyTask(this.deps.outbound, task, result)
    }

    await this.triggerDependents(task.id)

    return {
      ...run,
      status: 'success',
      result,
      tokensUsed: tokensUsed ?? 0,
      completedAt: Date.now(),
      ...(turnLimitReached && { turnLimitReached: true }),
    }
  }

  /**
   * Book a run its turn cap stopped before it wrote a reply. Not a success: nothing was
   * delivered. A oneshot stays active and runs again; a scheduled task keeps its schedule. Either
   * way the next run continues this one's conversation, as after a time limit.
   */
  private async recordTurnLimitStop(
    task: Task,
    run: TaskRun,
    outcome: ExecutionOutcome,
  ): Promise<TaskRun> {
    const error = turnLimitError(outcome)
    const failures = task.consecutiveFailures + 1
    const policy = getRetryPolicy('turn_limit', failures)
    log.warn('tasks', `Task ${task.name}: ${error} — ${policy.reason}`)

    this.deps.store.update(task.id, {
      lastRunAt: Date.now(),
      consecutiveFailures: failures,
      lastErrorKind: 'turn_limit',
      nextRunAt:
        task.kind === 'scheduled' ? this.calculateTaskNextRun(task) : Date.now() + policy.backoffMs,
    })
    if (policy.shouldPause) {
      this.deps.store.update(task.id, { status: 'paused' }, `${policy.reason} (${error})`)
      await notifyTask(this.deps.outbound, task, `Task "${task.name}" paused: ${policy.reason}`)
    } else if (task.notify === 'on_failure' || task.notify === 'always') {
      await notifyTask(
        this.deps.outbound,
        task,
        `Task "${task.name}" ${error.toLowerCase()}; its next run continues from where it stopped.`,
      )
    }

    const booked = {
      status: 'failure' as const,
      result: outcome.content,
      error,
      errorKind: 'turn_limit' as const,
      tokensUsed: outcome.tokensUsed,
      turnLimitReached: true,
    }
    this.deps.store.completeRun(run.id, booked)
    return { ...run, ...booked, tokensUsed: booked.tokensUsed ?? 0, completedAt: Date.now() }
  }

  private async recordEnded(
    task: Task,
    run: TaskRun,
    ended: EndRequest,
    tokensUsed?: number,
  ): Promise<TaskRun> {
    if (ended.status === 'done') {
      return this.recordSuccess(task, run, {
        content: ended.summary,
        awaitingInput: false,
        tokensUsed,
      })
    }

    const isActive = this.deps.store.get(task.id)?.status === 'active'
    const nextRunAt = task.kind === 'scheduled' ? this.calculateTaskNextRun(task) : undefined
    const reason = `${ended.status === 'blocked' ? 'Blocked' : 'Abandoned'}: ${ended.summary.slice(0, 200)}`

    if (ended.status === 'blocked') {
      const result = endContent(ended)
      this.deps.store.update(task.id, {
        lastRunAt: Date.now(),
        runCount: task.runCount + 1,
        consecutiveFailures: 0,
        lastErrorKind: undefined,
        nextRunAt,
      })
      if (task.kind === 'oneshot' && isActive) {
        this.deps.store.update(task.id, { status: 'paused' }, reason)
      }
      this.deps.store.completeRun(run.id, { status: 'success', result, tokensUsed })
      if (task.notify !== 'never') {
        await notifyTask(this.deps.outbound, task, `Task "${task.name}" ${result}`)
      }
      return {
        ...run,
        status: 'success',
        result,
        tokensUsed: tokensUsed ?? 0,
        completedAt: Date.now(),
      }
    }

    const error = `Abandoned: ${ended.summary}`
    log.warn('tasks', `Task ${task.name}: abandoned by the agent — not retrying`)
    this.deps.store.update(task.id, {
      lastRunAt: Date.now(),
      consecutiveFailures: task.consecutiveFailures + 1,
      lastErrorKind: undefined,
      nextRunAt,
    })
    if (task.kind === 'oneshot' && isActive) {
      this.deps.store.update(task.id, { status: 'failed' }, reason)
    }
    this.deps.store.completeRun(run.id, { status: 'failure', error })
    if (task.notify === 'on_failure' || task.notify === 'always') {
      await notifyTask(this.deps.outbound, task, `Task "${task.name}" ${error}`)
    }
    return { ...run, status: 'failure', error, completedAt: Date.now() }
  }

  /** request_extension / end_task for this run: bounded agent runs only. */
  private createControls(task: Task, deadline: RunDeadline): TaskControls | undefined {
    if (task.unbounded || task.name === MAILBOX_TASK_NAME) return undefined
    const cfg = this.deps.tasksConfig
    return createTaskControls({
      sessionId: `task:${task.id}`,
      taskName: task.name,
      deadline,
      extensions: cfg.extensions,
      policy: {
        budgetMs: cfg.taskTimeoutMs,
        maxExtensions: cfg.maxExtensions,
        maxExtensionRatio: cfg.maxExtensionRatio,
      },
      canReport: this.deps.toolExecutor.getDefinitions().some((d) => d.name === 'report'),
    })
  }

  /**
   * The message that opens a run continuing the last one, when that one was stopped at its time
   * or turn limit and its conversation is kept. Undefined: the run starts fresh.
   */
  private stoppedRunToResume(task: Task): string | undefined {
    const conversations = this.deps.conversationStore
    const kind = task.lastErrorKind
    if (task.unbounded || !conversations || (kind !== 'timeout' && kind !== 'turn_limit')) {
      return undefined
    }
    const last = this.deps.store.getRecentRuns(task.id, 1)[0]
    if (!last || last.status !== 'failure') return undefined
    const error = last.error ?? ''
    const turnLimit = kind === 'turn_limit' ? TURN_LIMIT_ERROR.exec(error) : null
    if (!turnLimit && !(kind === 'timeout' && /^Task timed out after/.test(error))) return undefined
    if (conversations.loadMessages(`task:${task.id}`).length === 0) return undefined
    if (turnLimit?.[1]) return turnLimitResumeNudge(turnLimit[1])
    const ranMs = (last.completedAt ?? Date.now()) - last.startedAt
    return timeoutResumeNudge(Math.max(1, Math.round(ranMs / 60_000)))
  }

  private recordInterrupted(task: Task, run: TaskRun, why: Interruption): TaskRun {
    const error = `Interrupted by ${why}`
    log.warn(
      'tasks',
      `Task ${task.name}: interrupted by ${why} — will run again on ${why === 'halt' ? 'resume' : 'restart'}`,
    )
    if (this.deps.store.get(task.id)?.status === 'active') {
      this.deps.store.update(
        task.id,
        { nextRunAt: Date.now() + SHUTDOWN_REARM_DELAY_MS },
        `Re-armed: run interrupted by ${why}`,
      )
    }
    this.deps.store.completeRun(run.id, { status: 'failure', error })
    return { ...run, status: 'failure', error, completedAt: Date.now() }
  }

  /** Trigger tasks that depend on the completed task */
  private async triggerDependents(completedTaskId: string): Promise<void> {
    const dependents = this.deps.store.getDependents(completedTaskId)
    for (const dep of dependents) {
      log.info('tasks', `Triggering dependent task: ${dep.name} (depends on ${completedTaskId})`)
      this.deps.store.update(dep.id, { nextRunAt: Date.now() })
    }
  }
}

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  return new TaskRunner(deps)
}
