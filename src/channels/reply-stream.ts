import type { AgentEventHandler } from '../agent/events'
import { log } from '../util/logger'
import { createParagraphBuffer, type Paragraph, splitParagraphs } from './paragraphs'

/**
 * A reply sent while it is being written, a paragraph at a time, instead of all at once when the
 * run ends. Only the answer text (onToken) is streamed, never the reasoning. Text written in a
 * step that ends in tool calls ("let me check the repo…") goes out when the step ends.
 *
 * When the run returns, finish() says what is left to deliver: the reply minus what already went
 * out. The usual case is that the final reply is the last step's text, so the rest is its unsent
 * tail; when the reply is something else (a retried answer, an end_task summary) the paragraphs
 * already sent are dropped from it. Nothing streamed at all (an operator that does not emit
 * tokens) means the whole reply, as without streaming.
 *
 * Transport-agnostic: a surface opts in by giving runTurn a `stream` sender (Surface.stream).
 */

export interface ReplyStream {
  /** Merge into the run's event handler. */
  events: AgentEventHandler
  /** Wait for paragraphs already on their way out. Never throws. */
  idle(): Promise<void>
  /** The run returned `content`: what of it is left to deliver (maybe ''). */
  finish(content: string): Promise<string>
  /**
   * After finish(): which send (0-based, in order) the final reply began in, or undefined when it
   * begins in what finish() returned. For pinning the reply's first message (pin-reply.ts).
   */
  replyStart(): number | undefined
}

export interface ReplyStreamOptions {
  /** Send one paragraph (or merged few). A rejection stops the streaming; finish() covers the rest. */
  send(text: string): Promise<void>
  minChars?: number
}

export function startReplyStream(opts: ReplyStreamOptions): ReplyStream {
  const buffer = createParagraphBuffer({ minChars: opts.minChars })
  let step = 0
  let tokenCount = 0
  let sentCount = 0
  let isBroken = false
  // The raw text of the current step that has gone out, a prefix of what the step streamed.
  let sentStepRaw = ''
  // The first send of the current step, and each send's paragraphs, for replyStart().
  let stepFirstSend: number | undefined
  const partsBySend: string[][] = []
  let start: number | undefined
  const sentParts = new Set<string>()
  let queue: Promise<void> = Promise.resolve()

  const enqueue = (paragraph: Paragraph): void => {
    const at = step
    queue = queue.then(async () => {
      if (isBroken) return
      try {
        await opts.send(paragraph.text)
      } catch (error) {
        isBroken = true
        log.warn('stream', 'Streamed paragraph not sent; the rest goes out with the reply:', error)
        return
      }
      partsBySend.push(paragraph.parts)
      if (at === step && stepFirstSend === undefined) stepFirstSend = sentCount
      sentCount++
      for (const part of paragraph.parts) sentParts.add(part)
      if (at === step) sentStepRaw += paragraph.raw
    })
  }

  // A step is over: what it wrote goes out now, finished paragraph or not.
  const endStep = (): void => {
    const rest = buffer.drain()
    if (rest) enqueue(rest)
    step++
    sentStepRaw = ''
    stepFirstSend = undefined
  }

  const events: AgentEventHandler = {
    onToken(token) {
      tokenCount++
      for (const paragraph of buffer.push(token)) enqueue(paragraph)
    },
    onToolCallStart: endStep,
    // A new message starts (Codex commentary, then its answer): the previous one is finished.
    onModelActivity(activity) {
      if (activity.kind === 'writing') endStep()
    },
  }

  const idle = (): Promise<void> => queue

  const finish = async (content: string): Promise<string> => {
    await queue
    buffer.drain()
    if (tokenCount === 0 || sentCount === 0) return content
    const reply = content.trim()
    const sent = sentStepRaw.trim()
    if (sent && reply.startsWith(sent)) {
      start = stepFirstSend
      return reply.slice(sent.length).trim()
    }
    // Not a continuation of what went out: send the reply's paragraphs that have not.
    const first = splitParagraphs(reply)[0]
    start = undefined
    for (let i = partsBySend.length - 1; first !== undefined && i >= 0; i--) {
      if (partsBySend[i]?.includes(first)) {
        start = i
        break
      }
    }
    return splitParagraphs(reply)
      .filter((part) => !sentParts.has(part))
      .join('\n\n')
  }

  return { events, idle, finish, replyStart: () => start }
}
