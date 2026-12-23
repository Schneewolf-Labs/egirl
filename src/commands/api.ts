import { join } from 'node:path'
import { startAPIServer } from '../api'
import { discordRestOutbound, principalDiscordOutbound } from '../channels/discord-rest'
import { createMatrixOutbound } from '../channels/matrix'
import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import { reportDependencies } from '../instances/startup-probe'
import type { Operator } from '../operator/types'
import { DeviceStore } from '../pairing/store'
import { escalationChannelApprover } from '../permissions/channel-approver'
import { consoleApprover } from '../permissions/console-approver'
import { firstAnswer } from '../permissions/first-answer'
import { registerPrincipalTool } from '../principal/register'
import {
  createPushNotifier,
  PushStore,
  pushNewAsks,
  resolveVapidKeys,
  taskPushPayload,
} from '../push'
import { createReplyBroker } from '../report/broker'
import { ConsoleInbox } from '../report/console-channel'
import { registerReportTool } from '../report/register'
import type { ReportChannel } from '../report/tool'
import { registerRoomsTool } from '../rooms/register'
import { taskRunnerOffReason } from '../tasks'
import { applyLogLevel } from '../util/args'
import {
  createBackgroundTasks,
  createCommandRuntime,
  exitWhenDrainedIdle,
  onShutdown,
} from './runtime'

export async function runAPI(config: RuntimeConfig, args: string[]): Promise<void> {
  applyLogLevel(args)

  if (!config.channels.api) {
    console.error(
      'Error: API not configured. Add [channels.api] to egirl.toml (and optionally EGIRL_API_TOKEN to .env).',
    )
    process.exit(1)
  }

  const dependencies = reportDependencies(config)
  const rt = await createCommandRuntime(config)
  await dependencies
  const {
    memory,
    conversations,
    taskStore,
    toolExecutor,
    processRegistry,
    agentFactory,
    statelessAgentFactory,
  } = rt

  const agents = new Map<string, Operator>()

  // The console is a real report target. Without this, an instance whose only surface is the
  // browser had nowhere to escalate to -- a peer supervisor worked, but "this one is the
  // human's call" died in a tool error, and the agent went back to guessing.
  const consoleInbox = new ConsoleInbox(config.source.instance ?? 'egirl')
  // Shared with the other processes on this workspace, so a reply heard here can answer an ask
  // parked by a task running in another one (serve hears chat; api runs tasks).
  const replyBroker = createReplyBroker({ dbPath: join(config.workspace.path, 'asks.db') })
  // Matrix is send-only here: serve owns the room conversation, but a task or a report that
  // runs in this process still has to reach the room the human actually reads.
  const outbound = new Map<string, OutboundChannel & ReportChannel>([
    ['console', { send: consoleInbox.send, ask: consoleInbox.ask }],
  ])
  const matrix = config.channels.matrix ? createMatrixOutbound(config.channels.matrix) : undefined
  if (matrix) outbound.set('matrix', matrix)
  // Discord likewise, over its REST API with the bot token (serve holds the gateway and hears the
  // replies, which reach an ask parked here through asks.db; with serve down an ask times out).
  const discord = discordRestOutbound(config)
  if (discord) outbound.set('discord', discord)
  registerReportTool(config, toolExecutor, outbound, replyBroker)
  // The principal's own Discord instance: the only sender here that may ping (`[principal] mention`).
  const principalDiscord = principalDiscordOutbound(config)
  const principal = registerPrincipalTool(
    config,
    toolExecutor,
    principalDiscord
      ? new Map<string, OutboundChannel & ReportChannel>([
          ...outbound,
          ['discord', principalDiscord],
        ])
      : outbound,
    {
      broker: replyBroker,
      halt: rt.halt,
      ...(taskStore && { tasks: taskStore }),
    },
  )
  // Shared rooms, for tasks and mailbox jobs that run here: the same send-only Discord.
  registerRoomsTool(config, toolExecutor, discord, { halt: rt.halt })

  // Web Push. Subscriptions live in the workspace beside the other state, and so does the
  // VAPID pair unless [push] configures one shared across instances. Changing the pair
  // invalidates every subscription a browser bound to the old key; resolveVapidKeys drops them.
  const pushStore = new PushStore(join(config.workspace.path, 'push.db'))
  const push = createPushNotifier(
    pushStore,
    resolveVapidKeys(pushStore, config.push?.vapid),
    config.push?.subject ?? `mailto:egirl@${config.source.instance ?? 'localhost'}`,
  )
  const instance = config.source.instance ?? 'egirl'
  const includeText = config.push?.includeText ?? false
  pushNewAsks(consoleInbox, push, instance, includeText)
  // A gated permission request waits in /asks for allow or deny, for escalation.timeout_ms (the
  // code agent's clocks pause meanwhile), and on chat at escalation.to when this process can send
  // there; the first answer wins. Unanswered, escalation.on_unanswered applies. Discord goes out
  // over its REST API (serve holds the gateway and hears the reply; with serve down it times out).
  const onConsole = consoleApprover(consoleInbox, config.permissionSupervisor.escalation.timeoutMs)
  const onChat = escalationChannelApprover(config, outbound, replyBroker)
  rt.permissionSupervisor.setApprover(onChat ? firstAnswer(onConsole, onChat) : onConsole)

  // Paired devices and their tokens (`egirl pair`, `egirl tokens`). Shared with those commands,
  // which run as separate processes, so the server reads it on every request.
  const devices = new DeviceStore(join(config.workspace.path, 'devices.db'))

  // Background tasks are optional but naturally pair with the API —
  // POST /tasks doesn't do much without a runner. No discovery or heartbeat here: the API has
  // no chat surface for them to report into.
  const tasks = createBackgroundTasks(rt, {
    // Task notifications for api-channel tasks land in the console inbox as dismissable
    // notices — without a sender here they were warn-logged and never seen. A task created
    // from the room reports back to the room.
    outbound: new Map<string, OutboundChannel>([
      ['api', { send: consoleInbox.notice }],
      ...(matrix ? [['matrix', matrix] as const] : []),
      ...(discord ? [['discord', discord] as const] : []),
    ]),
    channel: 'api',
    channelTarget: 'api:default',
    // A parked task is the one thing worth interrupting someone for: the agent has stopped
    // and nothing moves until a human answers.
    onAwaitingInput: (task) => {
      void push.notify(
        `task "${task.name}" is awaiting input`,
        taskPushPayload(task, instance, includeText),
      )
    },
    schedule: false,
    ...(principal && { principal }),
  })
  const taskRunner = tasks?.taskRunner
  taskRunner?.start()

  const server = startAPIServer(config.channels.api, {
    consoleInbox,
    replyBroker,
    push,
    pushStore,
    devices,
    agentFactory,
    statelessAgentFactory,
    agents,
    memory,
    taskStore,
    taskRunner,
    ...(taskRunner ? {} : { taskOffReason: taskRunnerOffReason(config, !!taskStore) }),
    config,
    halt: rt.halt,
    selfName: config.source.instance ?? 'egirl',
    ...(conversations ? { conversationStore: conversations } : {}),
  })

  const shutdown = onShutdown(async () => {
    taskRunner?.stop()
    server.stop()
    pushStore.close()
    devices.close()
    await matrix?.stop()
    await processRegistry.shutdownAll()
    taskStore?.close()
    conversations?.close()
  })
  exitWhenDrainedIdle(rt, taskRunner, shutdown)
}
