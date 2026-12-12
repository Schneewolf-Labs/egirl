import { capPlaceholder } from '../operator/run-cap'

/**
 * The stand-ins a run returns when its turn cap ended it before it wrote a reply. They fill the
 * reply slot so a chat never shows nothing, but they are not an answer: a task run that ends on
 * one has not delivered anything, and is booked as stopped, not finished.
 */

/** The local loop's, when even the forced summary turn produced nothing. */
export const NO_FINAL_RESPONSE = '[Agent reached maximum turns without producing a final response]'

/**
 * A hosted operator's stand-in for a run with no cap of egirl's own to name. Built by
 * `capPlaceholder` (src/operator/run-cap.ts), which also writes the capped one, so the two agree.
 */
export function turnLimitPlaceholder(turns: number): string {
  return capPlaceholder({ max: turns, unit: 'step' })
}

/** Either hosted stand-in: "N-turn limit" (Claude, a step cap) or "N-tool-call limit" (Codex). */
const PLACEHOLDER = /^\(Stopped at the (\d+-(?:turn|tool-call) limit) before writing a reply\.\)/

/**
 * Whether a reply is only a stand-in (or nothing). Image notes and footers the run appends after
 * the stand-in don't make it a reply.
 */
export function isNoReply(content: string): boolean {
  const text = content.trim()
  return !text || text.startsWith(NO_FINAL_RESPONSE) || PLACEHOLDER.test(text)
}

/** The limit a hosted stand-in names ("30-tool-call limit"), or undefined if it isn't one. */
export function placeholderLimitName(content: string): string | undefined {
  return PLACEHOLDER.exec(content.trim())?.[1]
}
