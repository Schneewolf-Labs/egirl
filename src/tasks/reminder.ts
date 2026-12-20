import { sendCardOrText } from '../channels/rich'
import type { OutboundChannel, RichCard } from '../channels/types'
import type { PrincipalLine } from '../principal/line'
import { log } from '../util/logger'
import { formatAt, formatLateness, lateBy } from './at-time'
import type { TaskStore } from './store'
import type { Task, TaskRun } from './types'

/**
 * Reminders: a one-shot task with `remind` text and a due time. At that time the text goes to
 * the principal verbatim, with no model run: cheaper, and nothing can paraphrase it wrong.
 *
 * Where it goes: the `[principal]` line message_principal uses (its fixed address, mention and
 * fallback, and its hourly limit). With no principal, or when every principal address fails to
 * send, the task's own channel and target, as a task notification would go.
 *
 * Over the hourly limit a reminder waits REMINDER_RETRY_MS and tries again, so it is late but
 * never dropped. The wait is just its nextRunAt moved on: the scheduler already runs an overdue
 * task once when it can, so a delay is the same as a missed time, and the card says how late.
 */

/** How long a reminder waits before trying again, over the limit or when no channel would take it. */
export const REMINDER_RETRY_MS = 10 * 60_000

/** Past this, a reminder that still cannot be sent anywhere is failed instead of retried. */
export const REMINDER_GIVE_UP_MS = 24 * 3_600_000

export interface ReminderDeps {
  store: TaskStore
  outbound: Map<string, OutboundChannel>
  principal?: PrincipalLine
  /** Zone for the times on the card; undefined = the machine's. */
  timeZone?: string
}

/** Whether this process can send `task`'s reminder; if not, another process on the store will. */
export function canDeliverReminder(deps: ReminderDeps, task: Task): boolean {
  return (deps.principal?.isReachable() ?? false) || deps.outbound.has(task.channel)
}

/** The card: "[reminder] name" (or "[reminder, 2h late] name"), the text verbatim, who set it and when. */
export function reminderCard(
  task: Task,
  now: number,
  selfName: string,
  timeZone?: string,
): RichCard {
  const late = lateBy(task.dueAt, now)
  const label = late ? `[reminder, ${formatLateness(late)} late]` : '[reminder]'
  const due = task.dueAt ?? task.createdAt
  return {
    title: `${label} ${task.name}`,
    text: task.remind ?? '',
    status: 'info',
    footer: `set by ${selfName}${task.origin ? ` from ${task.origin}` : ''} on ${formatAt(task.createdAt, timeZone)} · due ${formatAt(due, timeZone)}`,
  }
}

type Delivery = { kind: 'sent'; to: string } | { kind: 'retry'; why: string }

async function send(deps: ReminderDeps, task: Task, card: RichCard): Promise<Delivery> {
  const errors: string[] = []
  if (deps.principal) {
    const result = await deps.principal.deliver(card)
    if (result.kind === 'sent') return { kind: 'sent', to: result.address }
    // Over the limit it waits; it does not go around the limit on another channel.
    if (result.kind === 'limited') {
      return {
        kind: 'retry',
        why: `principal message limit reached (${result.sent} in the last hour)`,
      }
    }
    if (result.kind === 'halted') return { kind: 'retry', why: 'the instance is halted' }
    errors.push(...result.errors)
  }
  const channel = deps.outbound.get(task.channel)
  if (!channel) {
    errors.push(`task channel "${task.channel}" is not connected here`)
    return { kind: 'retry', why: errors.join('; ') }
  }
  try {
    await sendCardOrText(channel, task.channelTarget, card)
    return { kind: 'sent', to: `${task.channel}:${task.channelTarget}` }
  } catch (err) {
    errors.push(`${task.channel}:${task.channelTarget}: ${err}`)
    return { kind: 'retry', why: errors.join('; ') }
  }
}

/**
 * Deliver a due reminder and book it: done with a run on success; on a refusal, due again in
 * REMINDER_RETRY_MS (no run booked, it has not happened yet); failed once it is a day overdue
 * and still undeliverable. Returns the booked run, or undefined when it was put off.
 */
export async function runReminder(
  deps: ReminderDeps,
  task: Task,
  now: () => number = Date.now,
): Promise<TaskRun | undefined> {
  const card = reminderCard(task, now(), deps.principal?.selfName ?? 'egirl', deps.timeZone)
  const delivery = await send(deps, task, card)
  const at = now()

  if (delivery.kind === 'retry' && at - (task.dueAt ?? task.createdAt) < REMINDER_GIVE_UP_MS) {
    log.warn(
      'tasks',
      `Reminder ${task.name} (${task.id}) not sent: ${delivery.why}; trying again in ${REMINDER_RETRY_MS / 60_000} min`,
    )
    deps.store.update(task.id, { nextRunAt: at + REMINDER_RETRY_MS })
    return undefined
  }

  const run = deps.store.createRun(task.id)
  if (delivery.kind === 'retry') {
    const error = `Reminder undeliverable for a day: ${delivery.why}`
    log.error('tasks', `Reminder ${task.name} (${task.id}): ${error}`)
    deps.store.update(task.id, { nextRunAt: undefined, lastRunAt: at, status: 'failed' }, error)
    deps.store.completeRun(run.id, { status: 'failure', error })
    return { ...run, status: 'failure', error, completedAt: at }
  }

  const result = `${card.title} delivered to ${delivery.to}`
  log.info('tasks', `Reminder ${task.name} (${task.id}) delivered to ${delivery.to}`)
  deps.store.update(
    task.id,
    { nextRunAt: undefined, lastRunAt: at, runCount: task.runCount + 1, status: 'done' },
    'Reminder delivered',
  )
  deps.store.completeRun(run.id, { status: 'success', result })
  return { ...run, status: 'success', result, completedAt: at }
}
