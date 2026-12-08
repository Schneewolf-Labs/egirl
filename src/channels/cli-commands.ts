import { managerName } from '../agent/status'
import type { Operator } from '../operator/types'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { createCLIEventHandler, printReply } from './cli-events'
import { logCommand } from './cli-log'
import { themeCommand } from './cli-theme'

export interface CommandContext {
  agent: Operator
  showThinking: boolean
  askApproval: () => Promise<boolean>
}

export async function handlePlanCommand(message: string, ctx: CommandContext): Promise<void> {
  const c = colors()
  try {
    console.log()
    const { handler, state } = createCLIEventHandler(ctx.showThinking)
    const response = await ctx.agent.run(message, {
      events: handler,
      planningMode: true,
    })

    printReply(state, response.content)

    if (!response.isPlan) return

    const approved = await ctx.askApproval()
    if (approved) {
      console.log(`\n${c.success}Plan approved.${RESET} Executing...\n`)

      const { handler: execHandler, state: execState } = createCLIEventHandler(ctx.showThinking)
      const execResponse = await ctx.agent.run('Approved. Execute the plan above step by step.', {
        events: execHandler,
        maxTurns: 20,
        isHarnessTurn: true,
      })

      printReply(execState, execResponse.content)
    } else {
      console.log(
        `\n${c.warning}Plan rejected.${RESET} You can modify your request and try again.\n`,
      )
      ctx.agent
        .run('[User rejected the plan. Awaiting new instructions.]', {
          maxTurns: 1,
          isHarnessTurn: true,
        })
        .catch(() => {})
    }
  } catch (error) {
    console.error(`\n${c.error}Error:${RESET} ${errorMessage(error)}\n`)
  }
}

export async function handleCompactCommand(ctx: CommandContext): Promise<void> {
  const c = colors()
  if (!ctx.agent.compactNow) {
    const managedBy = (await ctx.agent.contextStatus().catch(() => undefined))?.managedBy
    const owner = managedBy ? `${managerName(managedBy)} manages` : "This operator's harness owns"
    console.log(
      `\n${c.muted}${owner} its context window and compacts it automatically; nothing to compact here.${RESET}\n`,
    )
    return
  }
  try {
    const result = await ctx.agent.compactNow()
    if (result.messagesBefore === result.messagesAfter) {
      console.log(`\n${c.muted}Nothing to compact (${result.messagesBefore} messages).${RESET}\n`)
    } else {
      const dropped = result.messagesBefore - result.messagesAfter
      console.log(
        `\n${c.success}Compacted:${RESET} ${dropped} messages summarized, ${result.messagesAfter} kept.\n`,
      )
    }
  } catch (error) {
    const msg = errorMessage(error)
    console.error(`${c.error}Compaction failed:${RESET} ${msg}\n`)
  }
}

export function handlePromptCommand(ctx: CommandContext): void {
  const c = colors()
  const agentCtx = ctx.agent.getContext()
  console.log(
    `\n${c.primary}System Prompt${RESET} ${DIM}(${agentCtx.systemPrompt.length} chars)${RESET}\n`,
  )
  console.log(`${DIM}${'─'.repeat(60)}${RESET}`)
  console.log(agentCtx.systemPrompt)
  console.log(`${DIM}${'─'.repeat(60)}${RESET}\n`)
}

export function handleDebugCommand(ctx: CommandContext): void {
  const c = colors()
  const agentCtx = ctx.agent.getContext()

  console.log(`\n${c.primary}Debug Info${RESET}\n`)
  console.log(`${c.accent}Session${RESET}`)
  console.log(`${DIM}  id:       ${agentCtx.sessionId}${RESET}`)
  console.log(`${DIM}  messages: ${agentCtx.messages.length}${RESET}`)
  console.log(`${DIM}  prompt:   ${agentCtx.systemPrompt.length} chars${RESET}`)

  console.log(`\n${c.accent}Messages${RESET}`)
  for (const [i, msg] of agentCtx.messages.entries()) {
    const content =
      typeof msg.content === 'string'
        ? msg.content.slice(0, 80).replace(/\n/g, ' ')
        : JSON.stringify(msg.content).slice(0, 80)
    console.log(
      `${DIM}  [${i}] ${msg.role}: ${content}${content.length >= 80 ? '...' : ''}${RESET}`,
    )
  }
  console.log()
}

export function handleWipeCommand(ctx: CommandContext): void {
  const c = colors()
  ctx.agent.resetSession()
  console.clear()
  console.log(`${c.muted}Session wiped.${RESET}\n`)
}

/** The terminal-only commands. True when `input` was one of them and has been answered. */
export async function handleCLICommand(input: string, ctx: CommandContext): Promise<boolean> {
  // `/clear` is shared (src/session/commands.ts), so it says what is still queued.
  if (input.toLowerCase() === 'clear') {
    console.clear()
    return true
  }
  if (input === '/log' || input.startsWith('/log ')) {
    console.log(`${logCommand(input.slice('/log'.length))}\n`)
    return true
  }
  if (input === '/theme' || input.startsWith('/theme ')) {
    console.log(`${themeCommand(input.slice('/theme'.length))}\n`)
    return true
  }
  if (input === '/plan' || input.startsWith('/plan ')) {
    const message = input.slice(5).trim()
    if (!message) console.log(`${DIM}Usage: /plan <your request>${RESET}\n`)
    else await handlePlanCommand(message, ctx)
    return true
  }
  const simple: Record<string, () => void | Promise<void>> = {
    '/compact': () => handleCompactCommand(ctx),
    '/wipe': () => handleWipeCommand(ctx),
    '/prompt': () => handlePromptCommand(ctx),
    '/debug': () => handleDebugCommand(ctx),
  }
  const run = simple[input]
  if (!run) return false
  await run()
  return true
}
