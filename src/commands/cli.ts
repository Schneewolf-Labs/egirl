import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEventHandler, ModelTurn } from '../agent/events'
import { createCLIChannel } from '../channels'
import { resolveTitleName, terminalTitleFor } from '../channels/cli-title'
import { discordEscalationOutbound } from '../channels/discord-rest'
import { createMatrixOutbound } from '../channels/matrix'
import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import { watchConfigFiles } from '../config/drift'
import { reportDependencies } from '../instances/startup-probe'
import { escalationChannelApprover } from '../permissions/channel-approver'
import { firstAnswer } from '../permissions/first-answer'
import { terminalApprover } from '../permissions/terminal-approver'
import { createReplyBroker } from '../report/broker'
import { parseReportTarget } from '../report/tool'
import type { ToolResult } from '../tools/types'
import { createShadowTutor } from '../tracking/shadow-tutor'
import { applyLogLevel } from '../util/args'
import { errorMessage } from '../util/errors'
import { createBackgroundTasks, createCommandRuntime, onShutdown } from './runtime'

export async function runCLI(config: RuntimeConfig, args: string[]): Promise<void> {
  const configDrift = watchConfigFiles(config.source)
  applyLogLevel(args)

  // Check for single message mode
  const messageIndex = args.indexOf('-m')
  const singleMessage = messageIndex !== -1 ? args[messageIndex + 1] : null
  // --json makes single-message mode machine-readable: one JSON object on stdout and nothing
  // else. Without it the only way to check what egirl did is to scrape ANSI-coloured log lines,
  // which is too lossy to build an eval harness on — you can see the final text but not which
  // tools were called, with what arguments, or whether they succeeded. Those are the things
  // worth measuring about an operator model.
  const asJson = args.includes('--json')
  // --transcript <path> dumps every model round trip of a single-message run as JSONL: the
  // fitted message array the provider saw, the tool definitions, the thinking config, and the
  // raw response. --json says what egirl did; this says what the model was shown when it did
  // it, which is the record a training example is cut from. Appended live so a run killed by a
  // bench timeout still leaves the turns it completed.
  const transcriptIndex = args.indexOf('--transcript')
  const transcriptPath = transcriptIndex !== -1 ? args[transcriptIndex + 1] : undefined
  // --max-turns <n> lifts the one-shot turn cap. The default of 10 is right for a chat reply
  // and wrong for a bench task: an operator that reads, edits, and re-runs the tests on its own
  // hits it with the fix already in place and gets told to stop and summarise, which passes the
  // task but leaves a trajectory that ends in a nudge rather than a report.
  const maxTurnsIndex = args.indexOf('--max-turns')
  const maxTurns = maxTurnsIndex !== -1 ? Number(args[maxTurnsIndex + 1]) : undefined

  // Probed alongside runtime setup, and only for an interactive session: a one-shot run is not
  // long-running, and its stderr belongs to whoever is scripting it.
  const dependencies = singleMessage ? undefined : reportDependencies(config)
  const rt = await createCommandRuntime(config)
  await dependencies
  const { conversations, taskStore, processRegistry, mcpConnections } = rt

  // Shadow tutor labels run concurrently with the operator's next turn and land in the
  // transcript as they resolve; a one-shot run waits for the stragglers before it exits.
  const tutor = transcriptPath && config.tutor ? createShadowTutor(config.tutor) : undefined
  const pendingLabels: Promise<void>[] = []

  // Single-message mode must actually exit once the answer is out. Anything with a live
  // handle -- an MCP streamable-http session, a lingering child -- keeps the event loop alive
  // otherwise, and `egirl cli -m ... --json` hangs until whoever spawned it gives up.
  const exitAfterOneShot = async (code: number): Promise<never> => {
    await Promise.all(pendingLabels)
    await Promise.all(mcpConnections.map((conn) => conn.close()))
    await processRegistry.shutdownAll()
    taskStore?.close()
    conversations?.close()
    // Drain stdout before exiting so a piped JSON line is never truncated.
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()))
    process.exit(code)
  }

  // Create agent loop with conversation persistence and memory
  const agent = rt.agentFactory(singleMessage ? crypto.randomUUID() : 'cli:default')

  // Single message mode — no task runner
  if (singleMessage) {
    // Record every tool call and its outcome. An operator model is judged on what it *did*, not
    // just what it said, and a run that answers correctly by calling the wrong tool is a failure
    // that plain text output cannot show.
    const toolCalls: Array<{
      name: string
      arguments: unknown
      ok?: boolean
      error?: string
      ms?: number
    }> = []
    const startedAt = new Map<string, number>()

    if (transcriptPath) writeFileSync(transcriptPath, '')
    let turnIndex = 0
    const transcriptEvents: AgentEventHandler | undefined = transcriptPath
      ? {
          onModelTurn(turn: ModelTurn) {
            const index = turnIndex++
            appendFileSync(transcriptPath, `${JSON.stringify({ turn: index, ...turn })}\n`)
            if (!tutor) return
            pendingLabels.push(
              tutor.label(turn).then((label) => {
                appendFileSync(transcriptPath, `${JSON.stringify({ turn: index, tutor: label })}\n`)
              }),
            )
          },
        }
      : undefined

    const events: AgentEventHandler | undefined = asJson
      ? {
          ...transcriptEvents,
          onToolCallStart(calls: { id?: string; name: string; arguments?: unknown }[]) {
            for (const call of calls) {
              startedAt.set(call.id ?? call.name, Date.now())
              toolCalls.push({ name: call.name, arguments: call.arguments })
            }
          },
          onToolCallComplete(callId: string, name: string, result: ToolResult) {
            const started = startedAt.get(callId) ?? startedAt.get(name)
            // Match the most recent unresolved entry for this tool: ids are not guaranteed
            // to be present on every provider dialect.
            const entry = [...toolCalls]
              .reverse()
              .find((t) => t.name === name && t.ok === undefined)
            if (entry) {
              entry.ok = result.success
              // A failed tool's output is the error message; keep a short prefix so a bench can
              // tell "wrong arguments" apart from "tool blew up".
              if (!result.success) entry.error = result.output?.slice(0, 500)
              if (started) entry.ms = Date.now() - started
            }
          },
        }
      : transcriptEvents

    const t0 = Date.now()
    try {
      if (rt.halt.isHalted()) throw new Error('the instance is halted: /resume first')
      const response = await agent.run(singleMessage, {
        ...(events && { events }),
        ...(maxTurns && { maxTurns }),
      })

      if (asJson) {
        // Exactly one JSON object on stdout, nothing else — logs go to stderr, so a caller can
        // safely do `egirl cli -m "..." --json 2>/dev/null | jq`.
        process.stdout.write(
          `${JSON.stringify({
            ok: true,
            message: singleMessage,
            response: response.content,
            thinking: response.thinking ?? null,
            tool_calls: toolCalls,
            turns: response.turns,
            provider: response.provider,
            usage: response.usage,
            elapsed_ms: Date.now() - t0,
          })}\n`,
        )
      } else {
        console.log(response.content)
      }
    } catch (error) {
      const message = errorMessage(error)
      if (asJson) {
        process.stdout.write(
          `${JSON.stringify({
            ok: false,
            message: singleMessage,
            error: message,
            tool_calls: toolCalls,
            elapsed_ms: Date.now() - t0,
          })}\n`,
        )
      } else {
        console.error(`Error: ${message}`)
      }
      await exitAfterOneShot(1)
    }
    await exitAfterOneShot(0)
  }

  // Interactive CLI mode
  const title = terminalTitleFor(
    resolveTitleName(config.workspace.path, config.source.instance),
    config.cli.isTerminalTitle,
  )
  const cli = createCLIChannel(agent, {
    showThinking: config.thinking.showThinking,
    skillsDir: config.skills.dirs[0],
    maxTurns: config.conversation.maxTurns,
    ...(taskStore && { taskStore }),
    skills: rt.skills,
    historyPath: join(config.workspace.path, 'cli_history'),
    configDrift,
    ...(title && { title }),
    halt: rt.halt,
  })

  // Gated permission requests: asked at the terminal while the turn runs, and on chat at
  // escalation.to when this process can send there (Matrix, and Discord over its REST API, both
  // send-only as in `egirl api`; serve hears the reply through the shared asks.db, so with serve
  // down the chat ask just times out). The first answer wins. The other chat channels need
  // serve's connection to send, so for them the terminal is all there is.
  const { timeoutMs, to } = config.permissionSupervisor.escalation
  const isMatrixTarget = to !== undefined && parseReportTarget(to)?.channel === 'matrix'
  const matrix =
    isMatrixTarget && config.channels.matrix
      ? createMatrixOutbound(config.channels.matrix)
      : undefined
  const discord = discordEscalationOutbound(config)
  const chatOutbound = new Map<string, OutboundChannel>([
    ...(matrix ? [['matrix', matrix] as const] : []),
    ...(discord ? [['discord', discord] as const] : []),
  ])
  const onChat = chatOutbound.size
    ? escalationChannelApprover(
        config,
        chatOutbound,
        createReplyBroker({ dbPath: join(config.workspace.path, 'asks.db') }),
      )
    : undefined
  const onTerminal =
    process.stdin.isTTY && process.stdout.isTTY ? terminalApprover(cli, timeoutMs) : undefined
  const approvers = [onTerminal, onChat].filter((a) => a !== undefined)
  if (approvers.length) rt.permissionSupervisor.setApprover(firstAnswer(...approvers))

  const tasks = createBackgroundTasks(rt, {
    outbound: new Map<string, OutboundChannel>([['cli', cli]]),
    channel: 'cli',
    channelTarget: 'stdout',
  })
  if (tasks) cli.useTaskRunner(tasks.taskRunner)

  onShutdown(async () => {
    tasks?.discovery?.stop()
    tasks?.taskRunner.stop()
    await cli.stop()
    await matrix?.stop()
    await processRegistry.shutdownAll()
    taskStore?.close()
    conversations?.close()
  })

  await cli.start()

  // Start task runner and discovery after CLI is ready
  tasks?.taskRunner.start()
  tasks?.discovery?.start()
}
