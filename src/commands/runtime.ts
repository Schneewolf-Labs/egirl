import { join } from 'node:path'
import { type AgentFactory, createAgentLoop } from '../agent'
import { anyRunning } from '../agent/session-events'
import { SessionMutex } from '../agent/session-mutex'
import { type AppServices, createAppServices } from '../bootstrap'
import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import { exitWhenDrained } from '../halt/drain-exit'
import { enforceHalt } from '../halt/enforce'
import { createHaltSwitch, type HaltSwitch } from '../halt/state'
import type { StatelessAgentFactory } from '../openai-compat'
import { createOperatorBuilder, createOperatorFactory, type OperatorBuilder } from '../operator'
import { MAIL_CHANNEL } from '../peers/mailbox-poll'
import { createMailbox, type Mailbox } from '../peers/mailbox-setup'
import type { PrincipalLine } from '../principal/line'
import { gatherStandup } from '../standup'
import {
  createDiscovery,
  createTaskRunner,
  type Discovery,
  seedHeartbeatTask,
  type Task,
  type TaskRunner,
  taskRunnerEnabled,
  taskRunnerOffReason,
} from '../tasks'
import { seedMailboxTask } from '../tasks/mailbox-task'
import { createTaskTools } from '../tools/builtin/tasks'
import { log } from '../util/logger'

/**
 * Everything a command entrypoint needs before it can wire a channel: the app services, the
 * workspace standup, the mutex that serializes agent runs across channels and background tasks,
 * and a factory for per-session agent loops that already carries all of the above.
 */
export interface CommandRuntime extends AppServices {
  sessionMutex: SessionMutex
  agentFactory: AgentFactory
  statelessAgentFactory: StatelessAgentFactory
  /** Builds an operator of this instance's kind; background tasks build theirs through it. */
  buildOperator: OperatorBuilder
  /** The halt ripcord, shared through the workspace with the instance's other processes. */
  halt: HaltSwitch
}

export async function createCommandRuntime(config: RuntimeConfig): Promise<CommandRuntime> {
  const [services, standup, buildOperator] = await Promise.all([
    createAppServices(config),
    gatherStandup(config.workspace.path),
    createOperatorBuilder(config),
  ])
  const sessionMutex = new SessionMutex()
  // Read before anything can run: a respawned process comes back as halted as it went down.
  const halt = createHaltSwitch({ dbPath: join(config.workspace.path, 'halt.db') })
  enforceHalt(halt)
  const haltNow = halt.state()
  if (haltNow.halted) {
    log.warn(
      'halt',
      `Starting HALTED (since ${new Date(haltNow.at).toISOString()} by ${haltNow.by}${haltNow.reason ? `: ${haltNow.reason}` : ''}); /resume to continue`,
    )
  }

  // The operator this instance runs on, chosen once from [operator]: the local loop, or a
  // hosted harness driving egirl's tools (src/operator). One builder for the process, so chat
  // and background tasks share it.
  const agentFactory: AgentFactory = createOperatorFactory(
    {
      config,
      toolExecutor: services.toolExecutor,
      localProvider: services.providers.local,
      auxProvider: services.providers.auxiliary,
      memory: services.memory,
      conversationStore: services.conversations,
      skills: services.skills,
      additionalContext: standup || undefined,
      sessionMutex,
    },
    buildOperator,
  )

  // One throwaway loop per OpenAI-compatible request: the client owns the transcript, so there
  // is no conversation store. Recall stays wired -- memory is instance-wide, not a property of
  // the thread. Learning from these turns is off unless `openai_extract` says otherwise: a chat
  // shaped by someone else's frontend (a roleplay card, a persona) is the last place to mine
  // facts into the store that holds the real ones. A unique id keeps concurrent requests apart
  // on the session bus.
  const statelessAgentFactory: StatelessAgentFactory = ({ history, note }) =>
    createAgentLoop({
      config,
      toolExecutor: services.toolExecutor,
      localProvider: services.providers.local,
      auxProvider: services.providers.auxiliary,
      sessionId: `openai:${crypto.randomUUID()}`,
      memory: services.memory,
      skills: services.skills,
      additionalContext: [standup, note].filter(Boolean).join('\n\n') || undefined,
      sessionMutex,
      seedMessages: history,
      isMemoryReadOnly: !config.channels.api?.openaiExtract,
    })

  return { ...services, sessionMutex, agentFactory, statelessAgentFactory, buildOperator, halt }
}

export interface BackgroundTasksOptions {
  /** Where task output and reports go, keyed by channel name. */
  outbound: Map<string, OutboundChannel>
  /** Default destination for tasks created by the task tools and the heartbeat. */
  channel: string
  channelTarget: string
  onAwaitingInput?: (task: Task) => void
  /** Run the discovery loop (when enabled in config) and seed the heartbeat task. Default true. */
  schedule?: boolean
  /** The `[principal]` line, for reminders. Absent = they go to the task's channel. */
  principal?: PrincipalLine
}

export interface BackgroundTasks {
  taskRunner: TaskRunner
  discovery: Discovery | undefined
}

/**
 * Wire the background task system onto a runtime: runner, task tools on the shared executor,
 * discovery and the heartbeat seed. Returns undefined -- after saying why -- when tasks are off.
 * The runner and discovery are created but not started; callers start them once their channel
 * is up so the first task does not race the connection.
 */
export function createBackgroundTasks(
  rt: CommandRuntime,
  opts: BackgroundTasksOptions,
): BackgroundTasks | undefined {
  const { config, taskStore } = rt
  if (!taskRunnerEnabled(config, !!taskStore) || !taskStore) {
    // Say WHY, naming the flag. A bare silence here means a populated [tasks] section that
    // simply never runs, which is exactly what happened in practice.
    const why = taskRunnerOffReason(config, !!taskStore)
    if (config.source.tasksConfiguredButGated) {
      log.warn('tasks', `[tasks] is configured but INERT: ${why}`)
    } else if (why) {
      log.info('tasks', `Background tasks off: ${why}`)
    }
    return undefined
  }

  const shared = {
    config,
    tasksConfig: config.tasks,
    store: taskStore,
    toolExecutor: rt.toolExecutor,
    localProvider: rt.providers.local,
    auxProvider: rt.providers.auxiliary,
    memory: rt.memory,
    buildOperator: rt.buildOperator,
  }

  // The poll closes over the mailbox, which needs the runner to exist first.
  let mailbox: Mailbox | undefined
  const taskRunner = createTaskRunner({
    ...shared,
    outbound: opts.outbound,
    conversationStore: rt.conversations,
    sessionMutex: rt.sessionMutex,
    onAwaitingInput: opts.onAwaitingInput,
    pollMailbox: async () => (mailbox ? mailbox.poll() : 'Mailbox is not enabled'),
    hasMailbox: () => mailbox !== undefined,
    halt: rt.halt,
    ...(opts.principal && { principal: opts.principal }),
  })

  const taskTools = createTaskTools(
    taskStore,
    taskRunner,
    config.tasks.maxActiveTasks,
    () => ({ channel: opts.channel, channelTarget: opts.channelTarget }),
    {
      maxPendingAt: config.tasks.maxPendingAt,
      hasPrincipal: opts.principal !== undefined,
      canSendTo: (channel) => opts.outbound.has(channel),
    },
  )
  rt.toolExecutor.registerAll(Object.values(taskTools))

  mailbox = createMailbox({
    config,
    toolExecutor: rt.toolExecutor,
    tasks: taskStore,
    runner: taskRunner,
    conversations: rt.conversations,
    outbound: opts.outbound,
    channel: opts.channel,
    channelTarget: opts.channelTarget,
    // Draining reads nothing either: the messages stay unread for the restarted process.
    isHalted: () => rt.halt.isHalted() || rt.halt.drain.isDraining(),
  })
  if (mailbox && config.mailbox) {
    opts.outbound.set(MAIL_CHANNEL, mailbox.outbound)
    rt.toolExecutor.register(mailbox.delegateTool)
    // Seeded in every process that runs tasks, unlike the heartbeat: an API-only instance
    // still has an inbox, and the seed is idempotent.
    seedMailboxTask({
      store: taskStore,
      runner: taskRunner,
      schedule: config.mailbox.schedule,
      channel: opts.channel,
      channelTarget: opts.channelTarget,
    })
  }

  let discovery: Discovery | undefined
  if (opts.schedule !== false) {
    if (config.tasks.discoveryEnabled) {
      discovery = createDiscovery({ ...shared, runner: taskRunner })
    }
    seedHeartbeatTask({
      store: taskStore,
      runner: taskRunner,
      tasksConfig: config.tasks,
      heartbeatConfig: config.tasks.heartbeat,
      workspacePath: config.workspace.path,
      channel: opts.channel,
      channelTarget: opts.channelTarget,
    })
  }

  log.debug('main', 'Background task system initialized')
  return { taskRunner, discovery }
}

/** Run `fn` once on SIGINT/SIGTERM, then exit. Returns that shutdown, for a drain to run. */
export function onShutdown(fn: () => Promise<void>): () => Promise<void> {
  const shutdown = async (): Promise<void> => {
    log.info('main', 'Shutting down...')
    await fn()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return shutdown
}

/**
 * Exit 0 through `shutdown` when a drain finds this process idle (src/halt/drain-exit.ts), for
 * the supervisor to restart it on new code. Idle: no agent run (a code agent runs inside one),
 * no task run, and the run lock free.
 */
export function exitWhenDrainedIdle(
  rt: CommandRuntime,
  taskRunner: TaskRunner | undefined,
  shutdown: () => Promise<void>,
): void {
  exitWhenDrained(rt.halt.drain, {
    isIdle: () => !anyRunning() && (taskRunner?.isIdle() ?? true) && !rt.sessionMutex.isBusy(),
    exit: () => void shutdown(),
  })
}
