import type { EgirlConfig } from './schema'

/**
 * Deprecated config keys. Policy for 1.x: each one still loads, and each one says so once --
 * never silently. Ignored keys warn at startup.
 */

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
