import { describeSource } from '../../principal/register'
import { formatAt, parseAt } from '../../tasks/at-time'
import { formatSchedule, parseScheduleExpression } from '../../tasks/cron'
import { formatInterval, parseInterval } from '../../tasks/parse-interval'
import type { TaskRunner } from '../../tasks/runner'
import { parseBusinessHours } from '../../tasks/schedule'
import type { TaskStore } from '../../tasks/store'
import type { NewTask, TaskKind, TaskNotify } from '../../tasks/types'
import { errorMessage } from '../../util/errors'
import { log } from '../../util/logger'
import type { Tool, ToolCallContext, ToolResult } from '../types'

interface TaskToolContext {
  channel: string
  channelTarget: string
}

export interface TaskToolOptions {
  /** Most `at` tasks pending at once (default 50). */
  maxPendingAt?: number
  /** A `[principal]` is configured: reminders go there. */
  hasPrincipal?: boolean
  /** Whether a channel can be sent to from here: a reminder's fallback is the task channel. */
  canSendTo?: (channel: string) => boolean
  /** Zone `at` is read in; undefined = the machine's (tests set it). */
  timeZone?: string
  now?: () => number
}

const SHARED_SCHEMA_PROPS = {
  name: { type: 'string', description: 'Short identifier for the task (e.g., "watch-ci-main")' },
  description: { type: 'string', description: 'What this task does' },
  prompt: { type: 'string', description: 'The agent prompt to execute each run' },
  kind: { type: 'string', description: 'Task type: scheduled or oneshot' },
  at: {
    type: 'string',
    description:
      'oneshot only: run once at this time instead of now. "2026-12-22 09:00", "2026-12-22T09:00", "in 2h", "in 1h 30m", "in 3d", "tomorrow 09:00", "today 17:00". Wall times are in your local timezone.',
  },
  interval: { type: 'string', description: 'Run interval: "30m", "2h", "1d" (scheduled only)' },
  cron: {
    type: 'string',
    description:
      'Cron expression or time: "0 9 * * MON-FRI", "09:00", "17:30 Mon-Fri" (scheduled only)',
  },
  business_hours: {
    type: 'string',
    description: 'Restrict runs: "9-17 Mon-Fri", "8-22", "business"',
  },
  depends_on: { type: 'string', description: 'Task ID this task depends on' },
  notify: {
    type: 'string',
    description: 'Notification mode: always, on_change, on_failure, never (default: on_change)',
  },
  max_runs: { type: 'number', description: 'Maximum number of runs (null = unlimited)' },
  memory_context: { type: 'array', description: 'Memory keys to pre-load before each run' },
  memory_category: {
    type: 'string',
    description: 'Category filter for proactive memory retrieval',
  },
}

type TaskInput = {
  ok: true
  input: NewTask
  summary: {
    intervalMs?: number
    cronExpression?: string
    businessHours?: string
    dependsOn?: string
    dueAt?: number
  }
}
type TaskInputError = { ok: false; output: string }

/** Shared parsing for task_add and task_propose — validates schedule, hours, dependency, then builds a NewTask. */
function parseTaskInput(
  params: Record<string, unknown>,
  store: TaskStore,
  ctx: TaskToolContext,
  createdBy: NewTask['createdBy'],
  options: TaskToolOptions,
  callCtx?: ToolCallContext,
): TaskInput | TaskInputError {
  const kind = params.kind as TaskKind
  if (!['scheduled', 'oneshot'].includes(kind)) {
    return { ok: false, output: `Invalid kind: ${kind}. Must be scheduled or oneshot.` }
  }

  const timed = parseTimed(params, store, ctx, kind, options)
  if (!timed.ok) return timed
  const { dueAt, remind } = timed
  const prompt = typeof params.prompt === 'string' ? params.prompt : ''
  if (remind === undefined && !prompt.trim()) {
    return { ok: false, output: 'prompt is required (or remind, for a reminder).' }
  }

  let intervalMs: number | undefined
  let cronExpression: string | undefined

  if (kind === 'scheduled') {
    const cron = params.cron as string | undefined
    const interval = params.interval as string | undefined

    if (cron) {
      if (!parseScheduleExpression(cron)) {
        return {
          ok: false,
          output: `Could not parse cron/time expression: "${cron}". Try "0 9 * * MON-FRI", "09:00", or "17:30 Mon-Fri".`,
        }
      }
      cronExpression = cron
    } else if (interval) {
      intervalMs = parseInterval(interval)
      if (!intervalMs) {
        return {
          ok: false,
          output: `Could not parse interval: "${interval}". Try "30m", "2h", "1d".`,
        }
      }
    } else {
      return {
        ok: false,
        output:
          'Scheduled tasks require either interval (e.g., "30m") or cron (e.g., "0 9 * * MON-FRI").',
      }
    }
  }

  const businessHours = params.business_hours as string | undefined
  if (businessHours && !parseBusinessHours(businessHours)) {
    return {
      ok: false,
      output: `Could not parse business_hours: "${businessHours}". Try "9-17 Mon-Fri", "8-22", or "business".`,
    }
  }

  const dependsOn = params.depends_on as string | undefined
  if (dependsOn && !store.get(dependsOn)) {
    return { ok: false, output: `Dependency task ${dependsOn} not found.` }
  }

  if (dueAt !== undefined && (businessHours || dependsOn)) {
    return {
      ok: false,
      output: 'at cannot be combined with business_hours or depends_on: it runs at that time.',
    }
  }

  return {
    ok: true,
    summary: { intervalMs, cronExpression, businessHours, dependsOn, dueAt },
    input: {
      name: params.name as string,
      description: params.description as string,
      prompt,
      kind,
      ...(dueAt !== undefined && {
        dueAt,
        origin: describeSource(callCtx?.sessionId, store),
      }),
      ...(remind !== undefined && { remind }),
      intervalMs,
      cronExpression,
      businessHours,
      dependsOn,
      notify: (params.notify as TaskNotify) ?? 'on_change',
      maxRuns: params.max_runs as number | undefined,
      memoryContext: params.memory_context as string[] | undefined,
      memoryCategory: params.memory_category as string | undefined,
      channel: ctx.channel,
      channelTarget: ctx.channelTarget,
      createdBy,
    },
  }
}

type Timed = { ok: true; dueAt?: number; remind?: string } | TaskInputError

/** `at` and `remind`: when a one-shot is due, and whether it is a reminder rather than a wake-up. */
function parseTimed(
  params: Record<string, unknown>,
  store: TaskStore,
  ctx: TaskToolContext,
  kind: TaskKind,
  options: TaskToolOptions,
): Timed {
  const at = typeof params.at === 'string' && params.at.trim() ? params.at : undefined
  const remind =
    typeof params.remind === 'string' && params.remind.trim() ? params.remind : undefined
  if (remind !== undefined) {
    if (!at) return { ok: false, output: 'remind needs at: when to deliver it.' }
    if (typeof params.prompt === 'string' && params.prompt.trim()) {
      return {
        ok: false,
        output:
          'A reminder has no prompt: remind is delivered verbatim with no model run. Drop prompt, or drop remind for a wake-up that runs the prompt.',
      }
    }
    const hasTarget = options.hasPrincipal || (options.canSendTo?.(ctx.channel) ?? false)
    if (!hasTarget) {
      return {
        ok: false,
        output: `Nowhere to deliver a reminder: no [principal] is configured and this task's channel "${ctx.channel}" cannot be sent to.`,
      }
    }
  }
  if (!at) return { ok: true }
  if (kind !== 'oneshot') {
    return {
      ok: false,
      output:
        'at is only for kind=oneshot. For a repeating time use cron ("09:00", "17:30 Mon-Fri").',
    }
  }
  const maxPending = options.maxPendingAt ?? 50
  if (store.pendingAtCount() >= maxPending) {
    return {
      ok: false,
      output: `Cannot schedule: ${maxPending} timed tasks are already pending (the limit). Cancel some with task_cancel first.`,
    }
  }
  const parsed = parseAt(at, options.now?.() ?? Date.now(), options.timeZone)
  if (!parsed.ok) return { ok: false, output: parsed.error }
  return { ok: true, dueAt: parsed.at, ...(remind !== undefined && { remind }) }
}

export function createTaskTools(
  store: TaskStore,
  runner: TaskRunner,
  maxActiveTasks: number,
  getContext: () => TaskToolContext,
  options: TaskToolOptions = {},
): {
  taskAddTool: Tool
  taskProposeTool: Tool
  taskListTool: Tool
  taskPauseTool: Tool
  taskResumeTool: Tool
  taskCancelTool: Tool
  taskRunNowTool: Tool
  taskHistoryTool: Tool
} {
  const taskAddTool: Tool = {
    definition: {
      name: 'task_add',
      description: `Create a new background task. The task activates immediately.

Schedule types:
- interval: "30m", "2h", "1d" (simple repeating)
- cron: "0 9 * * MON-FRI" (weekdays at 9am), "*/15 * * * *" (every 15 min)
- time: "09:00", "17:30 Mon-Fri" (daily/weekly at specific time)
- oneshot: runs once immediately, or once at a time with at

Once at a specific time (kind=oneshot plus at): use this when someone asks to be reminded, or you need to come back to something at a specific time.
- at: "2026-12-22 09:00", "2026-12-22T09:00", "in 2h", "in 1h 30m", "in 3d", "tomorrow 09:00", "today 17:00" (your local timezone)
- with prompt: a wake-up. You run the prompt at that time.
- with remind instead of prompt: a reminder. At that time the remind text is sent verbatim to your principal (or this conversation if there is no principal), with no model run. Write it as the message they should read.
The result echoes the resolved time with weekday and timezone: check it matches what was meant.

Options:
- business_hours: "9-17 Mon-Fri" restricts runs to business hours
- depends_on: task ID — this task runs after the dependency completes`,
      parameters: {
        type: 'object',
        properties: {
          ...SHARED_SCHEMA_PROPS,
          remind: {
            type: 'string',
            description:
              'Reminder text, delivered verbatim at `at` (needs kind=oneshot and at; no prompt)',
          },
        },
        required: ['name', 'description', 'kind'],
      },
    },

    async execute(
      params: Record<string, unknown>,
      _cwd?: string,
      callCtx?: ToolCallContext,
    ): Promise<ToolResult> {
      if (store.activeCount() >= maxActiveTasks) {
        return {
          success: false,
          output: `Cannot create task: active task limit reached (${maxActiveTasks}). Pause or cancel existing tasks first.`,
        }
      }

      const parsed = parseTaskInput(params, store, getContext(), 'user', options, callCtx)
      if (!parsed.ok) return { success: false, output: parsed.output }

      try {
        const task = store.create(parsed.input)
        runner.activateTask(task.id)

        const { intervalMs, cronExpression, businessHours, dependsOn, dueAt } = parsed.summary
        const parts = [`Created task **${task.name}** (${task.id})`, `Kind: ${task.kind}`]
        if (dueAt !== undefined) {
          parts.push(`Due: ${formatAt(dueAt, options.timeZone)}`)
          parts.push(
            task.remind !== undefined
              ? `Mode: reminder (sent verbatim to ${options.hasPrincipal ? 'your principal' : `${task.channel}:${task.channelTarget}`}, no model run)`
              : 'Mode: wake (you run the prompt then)',
          )
        }
        if (intervalMs) parts.push(`Interval: ${formatInterval(intervalMs)}`)
        if (cronExpression) {
          const schedule = parseScheduleExpression(cronExpression)
          parts.push(`Schedule: ${schedule ? formatSchedule(schedule) : cronExpression}`)
        }
        if (businessHours) parts.push(`Business hours: ${businessHours}`)
        if (dependsOn) parts.push(`Depends on: ${dependsOn}`)
        if (task.maxRuns) parts.push(`Max runs: ${task.maxRuns}`)
        parts.push(`Notify: ${task.notify}`, 'Status: active')

        return { success: true, output: parts.join('\n') }
      } catch (err) {
        const msg = errorMessage(err)
        return { success: false, output: `Failed to create task: ${msg}` }
      }
    },
  }

  const taskProposeTool: Tool = {
    definition: {
      name: 'task_propose',
      description:
        'Propose a background task for user approval. The task stays inactive until approved. Use when you notice an opportunity for useful background work.',
      parameters: {
        type: 'object',
        properties: {
          ...SHARED_SCHEMA_PROPS,
          reason: { type: 'string', description: 'Why you think this task would be useful' },
        },
        required: ['name', 'description', 'prompt', 'kind', 'reason'],
      },
    },

    async execute(
      params: Record<string, unknown>,
      _cwd?: string,
      callCtx?: ToolCallContext,
    ): Promise<ToolResult> {
      const name = params.name as string

      if (store.wasRecentlyRejected(name, 24 * 60 * 60 * 1000)) {
        return {
          success: false,
          output: `Task "${name}" was rejected in the last 24h. Not re-proposing.`,
        }
      }

      if (store.activeCount() >= maxActiveTasks) {
        return {
          success: false,
          output: `Cannot propose task: active task limit reached (${maxActiveTasks}).`,
        }
      }

      const ctx = getContext()
      const parsed = parseTaskInput(params, store, ctx, 'agent', options, callCtx)
      if (!parsed.ok) return { success: false, output: parsed.output }

      try {
        const task = store.create(parsed.input)
        store.createProposal(task.id, ctx.channel, ctx.channelTarget)

        const reason = params.reason as string
        const due =
          task.dueAt !== undefined ? `\nDue: ${formatAt(task.dueAt, options.timeZone)}` : ''
        return {
          success: true,
          output: `Proposed task **${task.name}** (${task.id})\n${task.description}${due}\nReason: ${reason}\n\nAwaiting user approval.`,
        }
      } catch (err) {
        const msg = errorMessage(err)
        return { success: false, output: `Failed to propose task: ${msg}` }
      }
    },
  }

  const taskListTool: Tool = {
    definition: {
      name: 'task_list',
      description: 'List background tasks. Optionally filter by status.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description: 'Filter: active, paused, awaiting, proposed, done, failed',
          },
        },
      },
    },

    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const filter = params.status
        ? {
            status: params.status as
              | 'active'
              | 'paused'
              | 'awaiting'
              | 'proposed'
              | 'done'
              | 'failed',
          }
        : undefined

      const tasks = store.list(filter)
      if (tasks.length === 0) {
        return { success: true, output: filter ? `No ${filter.status} tasks.` : 'No tasks.' }
      }

      const lines = tasks.map((t) => {
        const parts = [`- **${t.name}** (${t.id}) [${t.status}] — ${t.description}`]
        if (t.kind === 'scheduled' && t.intervalMs) {
          parts.push(`  Schedule: every ${formatInterval(t.intervalMs)}`)
        }
        if (t.kind === 'scheduled' && t.cronExpression) {
          const schedule = parseScheduleExpression(t.cronExpression)
          parts.push(`  Schedule: ${schedule ? formatSchedule(schedule) : t.cronExpression}`)
        }
        if (t.dueAt !== undefined) {
          const mode = t.remind !== undefined ? 'reminder' : 'wake'
          parts.push(`  Due: ${formatAt(t.dueAt, options.timeZone)} (${mode})`)
        }
        if (t.businessHours) parts.push(`  Business hours: ${t.businessHours}`)
        if (t.dependsOn) {
          const dep = store.get(t.dependsOn)
          parts.push(`  Depends on: ${dep ? dep.name : t.dependsOn}`)
        }
        parts.push(`  Runs: ${t.runCount}${t.maxRuns ? `/${t.maxRuns}` : ''} | Notify: ${t.notify}`)
        if (t.consecutiveFailures > 0) {
          parts.push(
            `  Failures: ${t.consecutiveFailures} consecutive${t.lastErrorKind ? ` (${t.lastErrorKind})` : ''}`,
          )
        }
        if (t.lastRunAt) {
          const ago = Math.round((Date.now() - t.lastRunAt) / 1000)
          parts.push(`  Last run: ${ago}s ago`)
        }
        return parts.join('\n')
      })

      return { success: true, output: `${tasks.length} task(s):\n\n${lines.join('\n\n')}` }
    },
  }

  const idParam = {
    type: 'object' as const,
    properties: { id: { type: 'string', description: 'Task ID' } },
    required: ['id'],
  }

  const taskPauseTool: Tool = {
    definition: {
      name: 'task_pause',
      description: 'Pause an active background task. It stops running but is not deleted.',
      parameters: idParam,
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const id = params.id as string
      const task = store.get(id)
      if (!task) return { success: false, output: `Task ${id} not found.` }
      if (task.status !== 'active') {
        return { success: false, output: `Task ${id} is not active (status: ${task.status}).` }
      }
      store.update(id, { status: 'paused' })
      return { success: true, output: `Paused task "${task.name}" (${id}).` }
    },
  }

  const taskResumeTool: Tool = {
    definition: {
      name: 'task_resume',
      description: 'Resume a paused background task. Clears failure tracking.',
      parameters: idParam,
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const id = params.id as string
      const task = store.get(id)
      if (!task) return { success: false, output: `Task ${id} not found.` }
      if (task.status !== 'paused' && task.status !== 'awaiting') {
        return {
          success: false,
          output: `Task ${id} is not paused or awaiting (status: ${task.status}).`,
        }
      }
      store.update(id, { status: 'active', consecutiveFailures: 0, lastErrorKind: undefined })
      runner.activateTask(id)
      return {
        success: true,
        output: `Resumed task "${task.name}" (${id}). Failure counter reset.`,
      }
    },
  }

  const taskCancelTool: Tool = {
    definition: {
      name: 'task_cancel',
      description: 'Delete a background task permanently.',
      parameters: idParam,
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const id = params.id as string
      const task = store.get(id)
      if (!task) return { success: false, output: `Task ${id} not found.` }
      store.delete(id)
      return { success: true, output: `Cancelled task "${task.name}" (${id}).` }
    },
  }

  const taskRunNowTool: Tool = {
    definition: {
      name: 'task_run_now',
      description:
        'Start a background task immediately, regardless of its schedule. Returns once it has started; task_history has the result.',
      parameters: idParam,
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const id = params.id as string
      const task = store.get(id)
      if (!task) return { success: false, output: `Task ${id} not found.` }
      if (runner.getRunningTaskIds().includes(id)) {
        return { success: false, output: `Task "${task.name}" (${id}) is already running.` }
      }

      // Started, not awaited. This tool runs under the session mutex and the task run needs
      // that mutex for its own tool calls: awaiting it here held the lock the run was queued
      // on until the acquire timeout failed it. Model: formal/SessionMutex.tla.
      runner
        .runNow(id)
        .catch((err) => log.warn('tasks', `task_run_now ${id} failed: ${errorMessage(err)}`))
      return {
        success: true,
        output: `Started task "${task.name}" (${id}). It runs in the background; use task_history for its result.`,
      }
    },
  }

  const taskHistoryTool: Tool = {
    definition: {
      name: 'task_history',
      description: 'Show recent run history for a background task.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Task ID' },
          limit: { type: 'number', description: 'Number of runs to show (default: 5)' },
        },
        required: ['id'],
      },
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
      const id = params.id as string
      const limit = (params.limit as number) ?? 5
      const task = store.get(id)
      if (!task) return { success: false, output: `Task ${id} not found.` }

      const runs = store.getRecentRuns(id, limit)
      if (runs.length === 0) {
        return { success: true, output: `No runs yet for task "${task.name}".` }
      }

      const lines = runs.map((r) => {
        const duration = r.completedAt
          ? `${Math.round((r.completedAt - r.startedAt) / 1000)}s`
          : 'running'
        const time = new Date(r.startedAt).toISOString()
        let line = `- [${r.status}] ${time} (${duration})`
        if (r.tokensUsed) line += ` ${r.tokensUsed} tokens`
        if (r.errorKind) line += ` [${r.errorKind}]`
        if (r.error) line += `\n  Error: ${r.error.slice(0, 200)}`
        if (r.result) line += `\n  Result: ${r.result.slice(0, 200)}`
        return line
      })

      return {
        success: true,
        output: `Recent runs for "${task.name}" (${task.runCount} total):\n\n${lines.join('\n\n')}`,
      }
    },
  }

  return {
    taskAddTool,
    taskProposeTool,
    taskListTool,
    taskPauseTool,
    taskResumeTool,
    taskCancelTool,
    taskRunNowTool,
    taskHistoryTool,
  }
}
