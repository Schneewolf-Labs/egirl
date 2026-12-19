import { join } from 'node:path'
import type { RuntimeConfig } from '../config'
import { MAIL_CHANNEL, parseMailTarget } from '../peers/mailbox-poll'
import type { ReplyBroker } from '../report/broker'
import { parseReportTarget, type ReportChannel } from '../report/tool'
import type { TaskStore } from '../tasks/store'
import type { ToolExecutor } from '../tools'
import { log } from '../util/logger'
import { createPrincipalLine, type PrincipalLine } from './line'
import { PrincipalRateLimit } from './rate-limit'
import { createPrincipalTool, type PrincipalAddress } from './tool'

/** Where a run came from, as the principal reads it: a task, a mailbox thread, a session. */
export function describeSource(
  sessionId: string | undefined,
  tasks?: Pick<TaskStore, 'get'>,
): string {
  if (!sessionId) return 'an unnamed run'
  if (!sessionId.startsWith('task:')) return `session ${sessionId}`
  const task = tasks?.get(sessionId.slice('task:'.length))
  if (!task) return `task ${sessionId.slice('task:'.length)}`
  if (task.channel === MAIL_CHANNEL) {
    const mail = parseMailTarget(task.channelTarget)
    if (mail) return `mailbox: ${mail.agent}, thread ${mail.threadId}`
  }
  return `task "${task.name}"`
}

function address(raw: string): PrincipalAddress | undefined {
  const target = parseReportTarget(raw)
  return target?.kind === 'channel' ? { target, raw } : undefined
}

export interface PrincipalToolOptions {
  broker?: ReplyBroker
  halt?: { isHalted(): boolean }
  tasks?: Pick<TaskStore, 'get'>
}

/**
 * Register message_principal from [principal] config, if present. Called by each entry point
 * after its channels exist, like registerReportTool. The rate limit is kept in the workspace's
 * principal.db, shared with the instance's other processes. Returns the same line for reminders
 * to deliver on (src/tasks/reminder.ts); undefined when there is no principal.
 */
export function registerPrincipalTool(
  config: RuntimeConfig,
  toolExecutor: ToolExecutor,
  outbound: Map<string, ReportChannel>,
  options: PrincipalToolOptions = {},
): PrincipalLine | undefined {
  if (!config.principal) return undefined
  const to = address(config.principal.to)
  if (!to) return undefined
  const fallback = config.principal.fallback ? address(config.principal.fallback) : undefined
  for (const a of [to, ...(fallback ? [fallback] : [])]) {
    if (!outbound.has(a.target.channel)) {
      log.warn(
        'principal',
        `[principal] ${a.raw}: channel "${a.target.channel}" is not connected in this process, so message_principal cannot send there from here`,
      )
    }
  }
  const selfName = config.source.instance ?? 'egirl'
  const rateLimit = new PrincipalRateLimit(
    join(config.workspace.path, 'principal.db'),
    config.principal.maxPerHour,
  )
  toolExecutor.register(
    createPrincipalTool({
      to,
      ...(fallback && { fallback }),
      selfName,
      outbound,
      ...(options.broker && { broker: options.broker }),
      askTimeoutMs: config.report?.askTimeoutMs ?? 1_800_000,
      rateLimit,
      ...(options.halt && { halt: options.halt }),
      describeSource: (sessionId) => describeSource(sessionId, options.tasks),
    }),
  )
  log.info(
    'principal',
    `message_principal registered → ${to.raw}${fallback ? ` (fallback ${fallback.raw})` : ''}`,
  )
  return createPrincipalLine({
    to,
    ...(fallback && { fallback }),
    selfName,
    outbound,
    rateLimit,
    ...(options.halt && { halt: options.halt }),
  })
}
