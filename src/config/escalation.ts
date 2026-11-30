import { parseReportTarget } from '../report/tool'
import { log } from '../util/logger'

/**
 * Who answers a gated permission request on chat: `[permission_supervisor.escalation] to`, else
 * `report.to` when that is a human chat channel. Never a peer: only a human may approve a gated
 * request, so a `peer:` value is refused (and a peer `report.to` is no default). The console
 * needs no target; `egirl api` asks it anyway.
 */
export function resolveEscalationTo(
  explicit: string | undefined,
  reportTo: string | undefined,
): string | undefined {
  if (explicit !== undefined) {
    const parsed = parseReportTarget(explicit)
    if (parsed?.kind === 'channel') return explicit
    log.warn(
      'config',
      parsed?.kind === 'peer'
        ? `[permission_supervisor.escalation] to = "${explicit}" names a peer; only a human may approve a gated request, so it is ignored`
        : `[permission_supervisor.escalation] to = "${explicit}" is not a "<channel>:<target>" target; ignored`,
    )
  }
  if (!reportTo) return undefined
  const parsed = parseReportTarget(reportTo)
  return parsed?.kind === 'channel' && parsed.channel !== 'console' ? reportTo : undefined
}
