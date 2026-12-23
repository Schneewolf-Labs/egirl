import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEventHandler, ModelTurn } from '../agent/events'
import { type CLIReady, createCLIChannel } from '../channels/cli'
import { resolveTitleName, terminalTitleFor } from '../channels/cli-title'
import type { OutboundChannel } from '../channels/types'
import type { RuntimeConfig } from '../config'
import { watchConfigFiles } from '../config/drift'
import type { ToolResult } from '../tools/types'
import { applyLogLevel } from '../util/args'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { BackgroundTasks, CommandRuntime } from './runtime'

export interface RunCLIOptions {
  markTiming?: (phase: string) => void
}

export async function runCLI(
  config: RuntimeConfig,
  args: string[],
  opts?: RunCLIOptions,
): Promise<void> {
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

  // Single message mode — no interactive prompt or task runner
  if (singleMessage) {
    const [{ bootstrapWorkspace }, { createCommandRuntime }] = await Promise.all([
      import('../workspace/bootstrap'),
      import('./runtime'),
    ])
    try {
      await bootstrapWorkspace(config.workspace.path)
    } catch (error) {
      log.warn('main', 'Failed to bootstrap workspace:', error)
    }
    const rt = await createCommandRuntime(config)
    const { conversations, taskStore, processRegistry, mcpConnections } = rt

    // Shadow tutor labels run concurrently with the operator's next turn and land in the
    // transcript as they resolve; a one-shot run waits for the stragglers before it exits.
    const tutor =
      transcriptPath && config.tutor
        ? (await import('../tracking/shadow-tutor')).createShadowTutor(config.tutor)
        : undefined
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

    const agent = rt.agentFactory(crypto.randomUUID())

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

  // Interactive CLI mode: render the banner and prompt immediately, and warm up the runtime
  // (SQLite stores, skills, server props, MCP, dependency probes) in the background so the
  // terminal is ready for typing right away.
  let resolveReady!: (ready: CLIReady) => void
  let rejectReady!: (error: unknown) => void
  const readyPromise = new Promise<CLIReady>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  const title = terminalTitleFor(
    resolveTitleName(config.workspace.path, config.source.instance),
    config.cli.isTerminalTitle,
  )
  const cli = createCLIChannel(readyPromise, {
    showThinking: config.thinking.showThinking,
    skillsDir: config.skills.dirs[0],
    maxTurns: config.conversation.maxTurns,
    historyPath: join(config.workspace.path, 'cli_history'),
    configDrift,
    ...(title && { title }),
  })

  let runtime: CommandRuntime | undefined
  let tasks: BackgroundTasks | undefined
  let matrixStop: (() => Promise<void>) | undefined
  let shuttingDown = false

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    log.info('main', 'Shutting down...')
    tasks?.discovery?.stop()
    tasks?.taskRunner.stop()
    await cli.stop()
    await matrixStop?.()
    if (runtime) {
      await runtime.processRegistry.shutdownAll()
      runtime.taskStore?.close()
      runtime.conversations?.close()
    }
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  await cli.start()
  opts?.markTiming?.('prompt-ready')

  // Warm up runtime, dependency probes, permission approvers and background tasks asynchronously.
  void (async () => {
    try {
      const [
        { bootstrapWorkspace },
        { createBackgroundTasks, createCommandRuntime },
        { reportDependencies },
      ] = await Promise.all([
        import('../workspace/bootstrap'),
        import('./runtime'),
        import('../instances/startup-probe'),
      ])
      try {
        await bootstrapWorkspace(config.workspace.path)
      } catch (error) {
        log.warn('main', 'Failed to bootstrap workspace:', error)
      }
      if (shuttingDown) return

      // Probed in the background: warnings surface cleanly above the live prompt without
      // delaying startup or the first turn.
      void reportDependencies(config)

      const rt = await createCommandRuntime(config)
      if (shuttingDown) {
        await rt.processRegistry.shutdownAll()
        rt.taskStore?.close()
        rt.conversations?.close()
        return
      }
      runtime = rt

      const agent = rt.agentFactory('cli:default')
      resolveReady({
        agent,
        taskStore: rt.taskStore,
        skills: rt.skills,
        halt: rt.halt,
      })
      opts?.markTiming?.('runtime-ready')

      // Gated permission requests: asked at the terminal while the turn runs, and on chat at
      // escalation.to when this process can send there (Matrix, and Discord over its REST API,
      // both send-only as in `egirl api`; serve hears the reply through the shared asks.db, so
      // with serve down the chat ask just times out). The first answer wins.
      const { timeoutMs, to } = config.permissionSupervisor.escalation
      const [{ firstAnswer }, { terminalApprover }] = await Promise.all([
        import('../permissions/first-answer'),
        import('../permissions/terminal-approver'),
      ])
      const chatOutbound = new Map<string, OutboundChannel>()
      if (to !== undefined) {
        const [{ parseReportTarget }, { discordEscalationOutbound }] = await Promise.all([
          import('../report/tool'),
          import('../channels/discord-rest'),
        ])
        if (parseReportTarget(to)?.channel === 'matrix' && config.channels.matrix) {
          const { createMatrixOutbound } = await import('../channels/matrix')
          const matrix = createMatrixOutbound(config.channels.matrix)
          matrixStop = () => matrix.stop()
          chatOutbound.set('matrix', matrix)
        }
        const discord = discordEscalationOutbound(config)
        if (discord) chatOutbound.set('discord', discord)
      }
      const onChat = chatOutbound.size
        ? (await import('../permissions/channel-approver')).escalationChannelApprover(
            config,
            chatOutbound,
            (await import('../report/broker')).createReplyBroker({
              dbPath: join(config.workspace.path, 'asks.db'),
            }),
          )
        : undefined
      const onTerminal =
        process.stdin.isTTY && process.stdout.isTTY ? terminalApprover(cli, timeoutMs) : undefined
      const approvers = [onTerminal, onChat].filter((a) => a !== undefined)
      if (approvers.length) rt.permissionSupervisor.setApprover(firstAnswer(...approvers))

      tasks = createBackgroundTasks(rt, {
        outbound: new Map<string, OutboundChannel>([['cli', cli]]),
        channel: 'cli',
        channelTarget: 'stdout',
      })
      if (tasks) {
        cli.useTaskRunner(tasks.taskRunner)
        tasks.taskRunner.start()
        tasks.discovery?.start()
      }
    } catch (error) {
      rejectReady(error)
      log.error('main', 'Failed to initialize CLI runtime:', error)
    }
  })()
}
