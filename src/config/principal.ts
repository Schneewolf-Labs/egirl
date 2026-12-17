import { parseReportTarget } from '../report/tool'
import { log } from '../util/logger'
import type { RuntimeConfig } from './schema'

export const DEFAULT_PRINCIPAL_MAX_PER_HOUR = 6

interface PrincipalToml {
  to?: string
  fallback?: string
  max_per_hour?: number
  mention?: string
}

/** A human chat target, or undefined with a warning naming why (a peer, or not a target at all). */
function humanTarget(key: string, value: string): string | undefined {
  const parsed = parseReportTarget(value)
  if (parsed?.kind === 'channel') return value
  log.warn(
    'config',
    parsed?.kind === 'peer'
      ? `[principal] ${key} = "${value}" names a peer; the principal is a human on chat, so it is ignored`
      : `[principal] ${key} = "${value}" is not a "<channel>:<target>" target; ignored`,
  )
  return undefined
}

/**
 * `[principal]`: the human the instance works for, on a fixed chat address. Like
 * resolveEscalationTo (escalation.ts), a `peer:` value is refused: this line is for a person.
 * An unusable `to` leaves the section unset (no tool); an unusable `fallback` is dropped.
 */
export function resolvePrincipal(toml: PrincipalToml | undefined): RuntimeConfig['principal'] {
  if (!toml?.to) return undefined
  const to = humanTarget('to', toml.to)
  if (!to) return undefined
  const fallback = toml.fallback ? humanTarget('fallback', toml.fallback) : undefined
  const mention = toml.mention?.trim()
  const isSnowflake = mention !== undefined && /^\d{1,20}$/.test(mention)
  if (mention !== undefined && !isSnowflake) {
    log.warn(
      'config',
      `[principal] mention = "${toml.mention}" is not a Discord user id (digits only); ignored`,
    )
  }
  return {
    to,
    ...(fallback && fallback !== to && { fallback }),
    maxPerHour: toml.max_per_hour ?? DEFAULT_PRINCIPAL_MAX_PER_HOUR,
    ...(isSnowflake && { mention }),
  }
}
