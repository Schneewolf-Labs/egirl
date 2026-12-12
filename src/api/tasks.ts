import { finishPage, pageOf, readPageParams } from '../pagination'
import type { Task } from '../tasks'
import { type ApiContext, err, type JSONValue, json, readJson } from './http'

function taskToJson(t: Task): JSONValue {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    kind: t.kind,
    status: t.status,
    prompt: t.prompt,
    max_turns: t.maxTurns ?? null,
    unbounded: t.unbounded,
    persist_conversation: t.persistConversation,
    deliverables: t.deliverables ?? null,
    interval_ms: t.intervalMs ?? null,
    cron: t.cronExpression ?? null,
    next_run_at: t.nextRunAt ?? null,
    last_run_at: t.lastRunAt ?? null,
    run_count: t.runCount,
    consecutive_failures: t.consecutiveFailures,
    created_at: t.createdAt,
  }
}

export async function handleTaskRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { deps } = ctx
  const method = req.method
  const path = url.pathname

  if (method === 'GET' && path === '/tasks') {
    if (!deps.taskStore) return err('tasks disabled', 503)
    const page = readPageParams(url)
    if (!page.ok) return err(page.error)
    const status = url.searchParams.get('status') as Task['status'] | null
    const { items: tasks, nextCursor } = pageOf(
      deps.taskStore.list(status ? { status } : undefined),
      (t) => ({ t: t.createdAt, id: t.id }),
      page.params,
      'desc',
    )
    const running = new Set(deps.taskRunner?.getRunningTaskIds() ?? [])
    return json({
      tasks: tasks.map((t) => ({
        ...(taskToJson(t) as Record<string, JSONValue>),
        running: running.has(t.id),
      })),
      next_cursor: nextCursor,
    })
  }

  if (method === 'POST' && path === '/tasks') {
    if (!deps.taskStore || !deps.taskRunner) {
      return err(`tasks disabled: ${deps.taskOffReason ?? 'no task runner'}`, 503)
    }
    const body = await readJson(req)
    if (typeof body.name !== 'string' || typeof body.prompt !== 'string') {
      return err('name and prompt required')
    }
    const deliverables = body.deliverables
    if (
      deliverables !== undefined &&
      (!Array.isArray(deliverables) ||
        !deliverables.every((d) => typeof d === 'string' && d.trim() !== ''))
    ) {
      return err('deliverables must be an array of non-empty paths')
    }
    const task = deps.taskStore.create({
      name: body.name,
      description: (body.description as string) ?? body.name,
      prompt: body.prompt,
      kind: ((body.kind as string) ?? 'oneshot') as Task['kind'],
      intervalMs: body.interval_ms as number | undefined,
      cronExpression: body.cron as string | undefined,
      maxTurns: body.max_turns as number | undefined,
      unbounded: body.unbounded === true,
      persistConversation: body.persist_conversation === true,
      ...(deliverables !== undefined && { deliverables: deliverables as string[] }),
      notify: 'always',
      channel: 'api',
      channelTarget: (body.session_id as string) ?? 'api:default',
      createdBy: 'user',
    })
    deps.taskRunner.activateTask(task.id)
    return json(taskToJson(task))
  }

  const taskRoute = path.match(/^\/tasks\/([^/]+)(?:\/(history|pause|resume|run))?$/)
  const taskAction = taskRoute ? `${method} ${taskRoute[2] ?? ''}`.trim() : ''
  if (taskRoute && taskAction === 'POST run') {
    if (!deps.taskRunner) {
      return err(`tasks disabled: ${deps.taskOffReason ?? 'no task runner'}`, 503)
    }
    if (deps.taskRunner.getRunningTaskIds().includes(taskRoute[1] as string)) {
      return err('task is already running', 409)
    }
    const run = await deps.taskRunner.runNow(taskRoute[1] as string)
    if (!run) return err('task not found', 404)
    return json({
      status: run.status,
      result: run.result ?? null,
      error: run.error ?? null,
    })
  }
  if (taskRoute && ['GET history', 'POST pause', 'POST resume', 'DELETE'].includes(taskAction)) {
    if (!deps.taskStore) return err('tasks disabled', 503)
    const id = taskRoute[1] as string
    const task = deps.taskStore.get(id)
    if (!task) return err('task not found', 404)

    if (taskAction === 'GET history') {
      const page = readPageParams(url, 8)
      if (!page.ok) return err(page.error)
      const { limit, after } = page.params
      const { items: runs, nextCursor } = finishPage(
        deps.taskStore.getRunsBefore(id, limit + 1, after),
        limit,
        (r) => ({ t: r.startedAt, id: r.id }),
      )
      const running = new Set(deps.taskRunner?.getRunningTaskIds() ?? [])
      return json({
        task: {
          ...(taskToJson(task) as Record<string, JSONValue>),
          running: running.has(task.id),
        },
        runs: runs.map((r) => ({
          id: r.id,
          status: r.status,
          started_at: r.startedAt,
          completed_at: r.completedAt ?? null,
          result: r.result ?? null,
          error: r.error ?? null,
          error_kind: r.errorKind ?? null,
          tokens_used: r.tokensUsed,
          ...(r.turnLimitReached && { turn_limit_reached: true }),
        })),
        next_cursor: nextCursor,
      })
    }
    if (taskAction === 'POST pause') {
      deps.taskStore.update(id, { status: 'paused' }, 'paused via API')
      return json({ ok: true, id, status: 'paused' })
    }
    if (taskAction === 'POST resume') {
      deps.taskStore.update(
        id,
        { status: 'active', consecutiveFailures: 0, lastErrorKind: undefined },
        'resumed via API',
      )
      deps.taskRunner?.activateTask(id)
      return json({ ok: true, id, status: 'active' })
    }
    const aborted = deps.taskRunner?.abortTask(id) ?? false
    deps.taskStore.delete(id)
    return json({ ok: true, id, aborted_running: aborted })
  }

  return undefined
}
