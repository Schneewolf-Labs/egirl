import type { EgirlConfig } from './schema'

/**
 * Deprecated config keys. Policy for 1.x: each one still loads, and each one says so once --
 * never silently. Ignored keys warn at startup. The `[channels.claude_code]` fallback still
 * works, so it warns where config health is reported (doctor, status) instead: doctor loads the
 * config first, and a startup warning too would print it twice there.
 */

export const CLAUDE_CODE_FALLBACK_WARNING =
  '[channels.claude_code] as the code_agent config is deprecated: still works through 1.x; rename to [channels.code_agent]'

export const THINKING_DIRECTIVE_WARNING =
  '[local] thinking_directive is ignored since 1.0.0; remove it (thinking is switched with [thinking] / /think)'

export const TRANSCRIPT_WARNING =
  '[transcript] is ignored since 1.0.0; remove it (runs are journaled in the trace store, [tracing])'

/** One startup warning per ignored deprecated key present in the resolved config. */
export function deprecationWarnings(toml: EgirlConfig): string[] {
  const warnings: string[] = []
  if (toml.local?.thinking_directive !== undefined) warnings.push(THINKING_DIRECTIVE_WARNING)
  if (toml.transcript !== undefined) warnings.push(TRANSCRIPT_WARNING)
  return warnings
}
