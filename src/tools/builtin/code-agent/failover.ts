import type { ToolResult } from '../../types'
import { PAUSED_PREFIX } from './approval'
import { ABORT_PREFIX, TIMEOUT_PREFIX } from './timeout-report'

/**
 * Should the next provider be tried?
 *
 * The distinction that matters is between *the provider could not run the task* and *the agent
 * ran and did not solve it*. Failing over on the first is free reliability. Failing over on the
 * second burns every configured provider on one impossible task, triples the cost, and can leave
 * three agents' partial edits layered on the same working tree.
 *
 * Both halves were observed in one afternoon: codex exited 0 in 0.1s with an empty transcript
 * having done nothing, and opencode returned 401 "Model glm-4.7-free is not supported" because the
 * account was signed out. In both cases another backend was installed, configured, and idle.
 *
 * The rule is conservative: retry only on signals that the backend never got to work. Anything
 * that produced a real transcript is treated as the agent's answer, even when it is a failure.
 */

const INFRASTRUCTURE_SIGNALS = [
  /produced no output/i, // our own empty-transcript detection
  /\bENOENT\b/,
  /not found on PATH/i,
  /command not found/i,
  /is not recognized as an internal or external command/i, // cmd.exe's ENOENT
  /\b401\b|\b403\b/,
  /unauthor(i[sz])?ed/i,
  /api[_ ]?key/i,
  /not authenticated/i,
  /\bcredit(s)?\b.*\b(exhaust\w*|insufficient|out of)/i, // 'exhausted', not just 'exhaust'
  /\bquota\b/i,
  /rate[- ]limit/i,
  /\b429\b/,
  /failed to (start|spawn)/i,
  /connection refused/i,
  /did not start within/i, // backend server never came up
]

/** A transcript long enough that the agent plainly did work worth not repeating. */
const SUBSTANTIVE_OUTPUT_CHARS = 400

export function shouldFailover(result: ToolResult): boolean {
  if (
    result.success ||
    result.codex?.actions ||
    result.codex?.reviews.length ||
    result.codex?.status === 'cancelled'
  )
    return false
  const output = result.output ?? ''

  // A timeout means the agent ran — for up to timeout_ms — and left partial work in the tree.
  // Starting another agent over that tree is the conflict this rule exists to avoid; the timeout
  // report tells the caller how to inspect and resume instead.
  if (output.startsWith(TIMEOUT_PREFIX) || output.startsWith(ABORT_PREFIX)) return false
  // Interrupted turns can leave edits even when a short progress message looks like an auth error.
  if (output.startsWith('Codex turn interrupted') || output.startsWith('BLOCKED')) return false
  // Paused on a permission request: the session is the operator's to approve or redirect.
  if (output.startsWith(PAUSED_PREFIX)) return false

  // An agent that wrote a real transcript ran. Whatever it concluded is its answer, and running
  // a second agent over the same tree is more likely to conflict than to help.
  if (output.length > SUBSTANTIVE_OUTPUT_CHARS && !/produced no output/i.test(output)) {
    return false
  }

  return INFRASTRUCTURE_SIGNALS.some((re) => re.test(output))
}

/**
 * The provider order to attempt. `providers` wins when set; `provider` stays supported so existing
 * configs keep working, and a single provider means the old behaviour exactly — one attempt.
 */
export function resolveProviderChain<T extends string>(
  providers: T[] | undefined,
  provider: T | undefined,
  fallback: T,
): T[] {
  const chain = providers?.length ? providers : provider ? [provider] : [fallback]
  return [...new Set(chain)] // a repeated provider would retry an identical failure
}

export type ProviderSelection<T extends string> =
  | { ok: true; chain: T[] }
  | { ok: false; error: string }

/**
 * Narrow the configured provider chain to a single explicitly-requested provider.
 * When `requested` is omitted, the full failover chain is kept. When specified, only that
 * backend runs (no silent failover to a different agent than the caller asked for).
 */
export function selectProviderChain<T extends string>(
  configured: T[],
  requested: string | undefined,
): ProviderSelection<T> {
  const trimmed = requested?.trim()
  if (!trimmed) return { ok: true, chain: configured }
  const match = configured.find((p) => p === trimmed)
  if (!match) {
    return {
      ok: false,
      error: `Unknown or unconfigured code_agent provider "${trimmed}". Configured providers: ${configured.join(', ')}.`,
    }
  }
  return { ok: true, chain: [match] }
}
