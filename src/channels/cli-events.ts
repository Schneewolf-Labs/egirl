import type { AgentEventHandler, ModelActivity } from '../agent/events'
import type { PromptProgress, ToolCall } from '../providers/types'
import type { ToolResult } from '../tools/types'
import { colors, DIM, RESET } from '../ui/theme'
import { previewToolOutput } from '../util/image-preview'
import { createEditDiffs } from './cli-edit-diffs'
import { truncateVisible, visibleWidth } from './cli-line'
import { renderMarkdown } from './cli-markdown'
import { createMarkdownStream, type MarkdownStream } from './cli-md-stream'
import { createPrefillRate, renderPrefill } from './cli-stats'
import type { StatusLine } from './cli-status'

/** Print the reply unless it already streamed to the terminal. */
export function printReply(state: CLIEventState, content: string | undefined): void {
  if (state.streamed || !content) return
  const body = state.markdown ? renderMarkdown(content, columns()) : content
  console.log(`\n${colors().secondary}✦ egirl${RESET} ${body}\n`)
}

const columns = (): number => process.stdout.columns || 80

export interface CLIEventState {
  streamed: boolean
  showThinking: boolean
  /** Reasoning was already printed live, so the block that arrives at the end is a duplicate. */
  streamedThinking: boolean
  /** Render the reply's markdown (only ever true when stdout is a terminal). */
  markdown: boolean
}

/**
 * A turn reads as a list of events, each opened by a bullet, with a tool's output hanging off
 * its call rather than floating loose in the scrollback. The glyphs do the structural work so
 * the text itself needs no prefixes.
 *
 * The shapes are Claude Code's -- bullet per event, elbow for attached output -- because that
 * layout survives long sessions. The dressing is ours: vapor palette, a sparkle where the
 * answer starts, a heart on messages the user slipped in mid-turn.
 */
const BULLET = '✦'
const ELBOW = '⎿'
const SPARK = '✧'
const HEART = '♡'

/** Result lines shown before the rest is summarized away. */
const MAX_RESULT_LINES = 4

/**
 * Trim output to a few lines and say how many were withheld.
 *
 * By line rather than by character: a character cap cuts mid-token and leaves output that
 * looks corrupted rather than shortened, and "+18 lines" tells you how much you are not
 * seeing, which a trailing ellipsis does not.
 */
export function previewLines(
  output: string,
  maxLines: number = MAX_RESULT_LINES,
): { lines: string[]; hidden: number } {
  const trimmed = output.trim()
  if (!trimmed) return { lines: [], hidden: 0 }
  const all = trimmed.split('\n')
  if (all.length <= maxLines) return { lines: all, hidden: 0 }
  return { lines: all.slice(0, maxLines), hidden: all.length - maxLines }
}

/**
 * A tool call's arguments, short enough to scan. A multi-line value (a file body, an edit's
 * old and new text) collapses to its size: `write_file` used to print the whole file it was
 * writing, which buried the rest of the turn. Long single-line values are cut.
 */
export function formatArgs(args: Record<string, unknown>): string {
  const parts = Object.entries(args).map(([key, val]) => `${key}: ${formatValue(val)}`)
  const oneLine = parts.join(', ')
  return oneLine.length <= ARGS_LINE_CHARS ? oneLine : parts.map((p) => `    ${p}`).join('\n')
}

const ARGS_LINE_CHARS = 100
const ARG_VALUE_CHARS = 80

function formatValue(val: unknown): string {
  if (typeof val === 'string') {
    const lines = val.split('\n').length
    if (lines > 1) return `‹${lines} lines›`
    return val.length > ARG_VALUE_CHARS ? `${val.slice(0, ARG_VALUE_CHARS - 1)}…` : val
  }
  const json = JSON.stringify(val) ?? String(val)
  return json.length > ARG_VALUE_CHARS ? `${json.slice(0, ARG_VALUE_CHARS - 1)}…` : json
}

/** "code_agent call · 1.2k chars": a tool call the model is still writing, and how far along. */
export function toolInputDetail(name: string, chars: number): string {
  if (chars <= 0) return `${name} call`
  const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : String(chars)
  return `${name} call · ${size} chars`
}

/**
 * Build the per-run event handler that prints thinking text, tool calls,
 * streamed tokens, and completion markers to stdout.
 * Returns the handler and a state object the caller checks to see whether
 * streaming actually happened (so it can print the response directly if not).
 */
export function createCLIEventHandler(
  showThinking: boolean,
  status?: StatusLine,
  opts: { markdown?: boolean; cwd?: string } = {},
): {
  handler: AgentEventHandler
  state: CLIEventState
} {
  const state: CLIEventState = {
    streamed: false,
    showThinking,
    streamedThinking: false,
    // A pipe gets the markdown as written: escape codes in a log or a script's input are noise.
    markdown: (opts.markdown ?? false) && Boolean(process.stdout.isTTY),
  }
  // The reply's text between tool calls, rendered as it streams. Started at the first token
  // after the header (or after a tool call), ended before anything else is written.
  let md: MarkdownStream | undefined
  const endMarkdown = (): void => {
    md?.end()
    md = undefined
  }

  // Per-turn tallies for the summary line (hermes-agent's turn_summary): what she actually
  // did, in one dim line, gathered purely from the tool events — no loop coupling.
  const runStart = Date.now()
  const startedAt = new Map<string, number>()
  const diffs = createEditDiffs(opts.cwd)
  const tallies = new Map<string, number>()
  let failures = 0
  const tallyVerb = (name: string): string => {
    if (name === 'execute_command') return 'ran'
    if (name === 'write_file' || name === 'edit_file') return 'edited'
    if (name === 'read_file' || name === 'glob_files') return 'read'
    if (name.startsWith('memory_') || name === 'working_memory') return 'memory'
    if (name.startsWith('git_')) return 'git'
    return 'other'
  }

  // Reasoning is printing and the cursor is still on its last line: a spinner on the same
  // screen would repaint over it. Anything that starts a new line ends it.
  let isMidThinking = false

  const prefillRate = createPrefillRate()
  const markdownStream = (startColumn: number): MarkdownStream =>
    createMarkdownStream({
      write: (text) => process.stdout.write(text),
      columns,
      startColumn,
      isTerminal: true,
    })
  const handler: AgentEventHandler = {
    onPhase(phase: 'compacting' | 'waiting') {
      status?.set(phase)
    },

    // The server's own count through the prompt: during a long prefill, the one number that
    // moves. Ignored once the prompt is done -- the next phase comes from the tokens.
    onPromptProgress(progress: PromptProgress) {
      if (progress.processed >= progress.total) return
      status?.set('prefill', renderPrefill(progress, prefillRate(progress)))
    },

    // Reasoning as it happens. On a reasoning model this is most of the turn, so printing it
    // live is the difference between watching the model work and staring at a blank terminal
    // for a minute. Dimmed and unprefixed per token: it is context, not the answer.
    onThinkingToken(token: string) {
      // Reasoning arriving means prefill is over and the model is genuinely deliberating.
      // With the reasoning hidden, the spinner is the only sign of that; with it shown, the
      // text is its own progress and an animation repainting over it would corrupt the output.
      if (!state.showThinking) {
        status?.set('thinking')
        return
      }
      status?.set('idle')
      if (!state.streamedThinking) {
        const c = colors()
        process.stdout.write(`\n${c.info}${SPARK} thinking${RESET}${DIM}\n`)
        state.streamedThinking = true
      }
      process.stdout.write(`${DIM}${token}${RESET}`)
      isMidThinking = true
    },

    // What a hosted operator is producing before any of it is text we can show: a thinking
    // block whose reasoning lands all at once at its end, or a tool call being written (a long
    // code_agent brief is a minute of this). The reply itself is announced by its tokens.
    onModelActivity(activity: ModelActivity) {
      if (activity.kind === 'writing') return
      if (activity.kind === 'thinking') {
        // As onThinkingToken: reasoning printing live is its own progress.
        if (state.showThinking && isMidThinking) return
        status?.set('thinking')
        return
      }
      if (isMidThinking) {
        process.stdout.write(`${RESET}\n`)
        isMidThinking = false
      }
      status?.set('writing', toolInputDetail(activity.name, activity.chars))
    },

    onThinking(text: string) {
      status?.clear()
      // Already shown token by token; reprinting the assembled block would double it.
      if (state.streamedThinking) return
      if (!state.showThinking || !text.trim()) return
      const c = colors()
      const { lines, hidden } = previewLines(text, 20)
      const display = hidden
        ? [...lines, `${DIM}… +${hidden} lines${RESET}`].join('\n')
        : lines.join('\n')
      process.stdout.write(`\n${c.info}${SPARK} thinking${RESET}\n${DIM}${display}${RESET}\n`)
    },

    onToolCallStart(calls: ToolCall[]) {
      endMarkdown()
      status?.clear()
      isMidThinking = false
      const c = colors()
      for (const call of calls) {
        startedAt.set(call.id ?? call.name, Date.now())
        diffs.start(call)
        const args = formatArgs(call.arguments)
        // Bullet in the accent, name carrying its own weight, args dimmed: at a glance the
        // scrollback reads as a list of what she did, not a wall of grey.
        if (args.includes('\n')) {
          process.stdout.write(
            `\n${c.accent}${BULLET}${RESET} ${c.primary}${call.name}${RESET}${DIM}(\n${args}\n  )${RESET}\n`,
          )
        } else {
          process.stdout.write(
            `\n${c.accent}${BULLET}${RESET} ${c.primary}${call.name}${RESET}${DIM}(${args})${RESET}\n`,
          )
        }
      }
      // Now the wait is the tool, not the model — say which one is running.
      status?.set('tool', calls.map((call) => call.name).join(', '))
    },

    // A long tool's running account (each action the code agent takes) hangs off the call in
    // the scrollback, and the newest is on the status line: minutes of "running code_agent"
    // with nothing else looked exactly like a hang.
    onToolProgress(_callId: string, name: string, text: string) {
      status?.clear()
      const width = columns() - 1
      const flat = text.replace(/\s+/g, ' ').trim()
      process.stdout.write(`${DIM}${truncateVisible(`    · ${flat}`, width)}${RESET}\n`)
      status?.set('tool', truncateVisible(`${name} · ${flat}`, Math.max(20, width - 24)))
    },

    onToolCallComplete(callId: string, name: string, result: ToolResult) {
      status?.clear()
      const c = colors()
      const { lines, hidden } = previewLines(previewToolOutput(result.output, result.isImage))
      // Tally for the turn summary; time the call for the elbow line.
      const verb = tallyVerb(name)
      tallies.set(verb, (tallies.get(verb) ?? 0) + 1)
      if (!result.success) failures++
      const started = startedAt.get(callId) ?? startedAt.get(name)
      const elapsed = started ? Date.now() - started : 0
      // Sub-second calls stay quiet; a slow tool earns its duration in the scrollback.
      const took = elapsed >= 1000 ? ` ${DIM}${(elapsed / 1000).toFixed(1)}s${RESET}` : ''
      // Output hangs off the call it belongs to. Success needs no announcement -- the output
      // is the announcement -- but a failure gets named in the error color.
      const head = (result.success ? '' : ` ${c.error}${name} failed${RESET}`) + took
      if (lines.length === 0) {
        process.stdout.write(
          `  ${c.muted}${ELBOW}${RESET}${head}${head ? '' : ` ${DIM}(no output)${RESET}`}\n`,
        )
      } else {
        process.stdout.write(`  ${c.muted}${ELBOW}${RESET}${head}${head ? '\n' : ''}`)
        for (const [i, line] of lines.entries()) {
          const pad = i === 0 && !head ? ' ' : '    '
          process.stdout.write(`${pad}${DIM}${line}${RESET}\n`)
        }
        if (hidden) process.stdout.write(`    ${c.muted}… +${hidden} lines${RESET}\n`)
      }
      // A file edit shows what it changed, not just that it happened.
      const diff = diffs.finish(callId, result.success, process.stdout.columns || 80)
      if (diff) process.stdout.write(`${diff.map((l) => `    ${l}`).join('\n')}\n`)
      // Control returns to the model, which will deliberate again before its next move.
      status?.set('waiting')
    },

    onToken(token: string) {
      if (!state.streamed) {
        // First content token: the answer has started, and the answer streaming in is better
        // feedback than any spinner. Stop it rather than let it repaint over the text.
        status?.set('idle')
        isMidThinking = false
        const c = colors()
        // Close the reasoning block so the answer does not run on from the last thought.
        if (state.streamedThinking) process.stdout.write('\n')
        process.stdout.write(`\n${c.secondary}${BULLET} egirl${RESET} `)
        state.streamed = true
        if (state.markdown) md = markdownStream(visibleWidth(`${BULLET} egirl `))
      } else if (state.markdown && !md) {
        md = markdownStream(0)
      }
      if (md) md.push(token)
      else process.stdout.write(token)
    },

    onResponseComplete() {
      endMarkdown()
      if (state.streamed) {
        process.stdout.write('\n\n')
      }
      // One dim line of what the turn actually did (hermes-agent's turn summary). Suppressed
      // for tool-less turns — a plain answer needs no ledger.
      if (tallies.size > 0) {
        const c = colors()
        const noun: Record<string, [string, string]> = {
          ran: ['command', 'commands'],
          edited: ['file', 'files'],
          read: ['file', 'files'],
          memory: ['update', 'updates'],
          git: ['op', 'ops'],
          other: ['tool', 'tools'],
        }
        const parts: string[] = []
        for (const [verb, count] of tallies) {
          const n = noun[verb] ?? ['tool', 'tools']
          parts.push(`${verb === 'memory' ? 'memory' : verb} ${count} ${count === 1 ? n[0] : n[1]}`)
        }
        const secs = ((Date.now() - runStart) / 1000).toFixed(1)
        const fail = failures > 0 ? ` · ${c.error}${failures} failed${RESET}${DIM}` : ''
        process.stdout.write(`${DIM}⋯ ${secs}s · ${parts.join(' · ')}${fail}${RESET}\n\n`)
        tallies.clear()
        failures = 0
      }
    },
  }

  return { handler, state }
}

/**
 * A message the user typed while the turn was still running.
 *
 * Rendered inside the turn with a heart, the way Claude Code surfaces mid-turn input --
 * acknowledged where it happened, picked up when the turn ends. The heart is not decoration:
 * it marks the one line in the event stream that came from the user.
 */
/**
 * The header for messages typed during the last turn, now being sent as the next one.
 *
 * Deliberately not the `✦ you` prompt: echoing it there made a turn that was already running
 * look like a prompt waiting for input, and whatever was typed next seemed to vanish (it was
 * queued again). The hint says so outright instead of leaving it to be discovered.
 */
export function renderDrained(text: string, count: number): string {
  const c = colors()
  const what = count === 1 ? 'queued message' : `${count} queued messages`
  const lines = text.split('\n').map((line) => `  ${DIM}│${RESET} ${line}`)
  return [
    `${c.secondary}${HEART}${RESET} ${c.primary}sending ${what}${RESET}`,
    ...lines,
    `${DIM}  typing now queues for after this turn · esc interrupts${RESET}`,
  ].join('\n')
}

/**
 * A run stopped at its turn cap. Said every time it happens, because the cap is invisible until
 * then and the ways past it (/continue, /maxturns, /auto) are not things anyone guesses.
 */
export function renderTurnCap(maxTurns: number, isContinuing: boolean): string {
  const c = colors()
  const head = `${c.warning}⚑ stopped at the ${maxTurns}-turn cap${RESET}`
  if (isContinuing) return `${head} ${DIM}· /auto is on, continuing · esc interrupts${RESET}\n`
  const raise = Math.min(500, maxTurns * 3)
  return (
    `${head} ${DIM}· /continue keeps going · /maxturns ${raise} raises the cap · ` +
    `/auto continues without asking${RESET}\n`
  )
}

export function renderQueuedMessage(text: string): string {
  const c = colors()
  const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text
  return `  ${c.secondary}${HEART}${RESET} ${DIM}queued:${RESET} ${shown}`
}
