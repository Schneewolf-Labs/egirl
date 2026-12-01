import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

/**
 * One Claude turn's input stream. The SDK reads the turn's prompt from it, and a message sent
 * while the turn runs goes down the same stream, so Claude Code reads it at its next step
 * instead of after the reply. Closed when the turn's result arrives: from then on a message
 * waits for the next turn, which is what `push` returning false tells the caller.
 *
 * The message goes in as the user wrote it, unlike the local loop's interjection nudge. Claude
 * Code delivers a message queued mid-turn alongside the step's tool results, in its own framing
 * that says the user sent it while Claude worked, and Claude trusts that framing. A wrapper of
 * ours ("[System: the operator interjected...]") lands in the same place and reads to Claude as
 * a prompt injection inside a tool result, which it refuses (seen live with Haiku).
 */
export class TurnInput {
  private queue: SDKUserMessage[] = []
  private wake: (() => void) | undefined
  private isClosed = false

  constructor(first: SDKUserMessage) {
    this.queue.push(first)
  }

  get closed(): boolean {
    return this.isClosed
  }

  /** Slip a message into the running turn; Claude Code reads it at the next step. */
  push(message: string): boolean {
    if (this.isClosed) return false
    this.queue.push({ ...textTurn(message), priority: 'next' })
    this.notify()
    return true
  }

  close(): void {
    this.isClosed = true
    this.notify()
  }

  async *stream(): AsyncIterable<SDKUserMessage> {
    while (true) {
      const next = this.queue.shift()
      if (next) {
        yield next
        continue
      }
      if (this.isClosed) return
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
    }
  }

  private notify(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

/** A plain-text user turn, as the stream's first message. */
export function textTurn(text: string): SDKUserMessage {
  return { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: text } }
}
