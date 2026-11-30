/**
 * One-time approvals the operator gives a paused code agent.
 *
 * When the judge escalates a request (`ask_user`), the run stops and the operator gets an
 * approval id tied to that code-agent session and that exact request. Resuming the session with
 * `approve: <id>` lets the matching request through once, without the judge. Ids for gated
 * requests are issued too, so the operator who tries one gets a clear refusal: only a human may
 * approve those. In-process only: a restart forgets them, and the operator re-runs the request.
 */

import { randomBytes } from 'crypto'
import { commandOf } from './console-approver'
import type { PermissionRequest } from './supervisor'

export type ApprovalKind = 'gated' | 'operator'

export interface Approval {
  id: string
  /** The code-agent session it was issued for, as `resume_session` names it ("claude:<id>"). */
  session: string
  fingerprint: string
  kind: ApprovalKind
  issuedAt: number
}

/** A claimed approval, carried by the resumed run's supervisor until one request uses it. */
export interface ApprovalGrant {
  id: string
  fingerprint: string
  isUsed: boolean
}

export type ClaimResult = { ok: true; grant: ApprovalGrant } | { ok: false; error: string }

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

function field(input: unknown, key: string): unknown {
  return input && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined
}

/** Ids that change every time an agent re-issues the same request. */
const VOLATILE_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'callId',
  'callID',
  'approvalId',
  'sessionID',
  'messageID',
  'toolUseID',
])

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => !VOLATILE_KEYS.has(key) && record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * What the request is about, independent of how the agent phrased it: the command for a shell
 * request, the file for a file tool, the url or query for web tools, else the whole input. So a
 * Claude Bash call re-issued with a different `description` is still the same request.
 */
export function requestSubject(input: unknown): string {
  const command = commandOf(input)
  if (command !== undefined) return `command:${command.trim()}`
  for (const key of ['file_path', 'notebook_path', 'filePath', 'url', 'query']) {
    const value = field(input, key)
    if (typeof value === 'string' && value.trim()) return `${key}:${value.trim()}`
  }
  return `input:${stableJson(input)}`
}

export function requestFingerprint(request: PermissionRequest): string {
  return [request.backend, request.toolName ?? '', requestSubject(request.toolInput)].join('\n')
}

export class ApprovalStore {
  private readonly approvals = new Map<string, Approval>()

  constructor(
    private readonly ttlMs = APPROVAL_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  issue(session: string, request: PermissionRequest, kind: ApprovalKind): string {
    this.prune()
    const id = `apr-${randomBytes(4).toString('hex')}`
    this.approvals.set(id, {
      id,
      session,
      fingerprint: requestFingerprint(request),
      kind,
      issuedAt: this.now(),
    })
    return id
  }

  /** Use an approval for `session`. Single use: a claimed id is gone, whatever the run does. */
  claim(id: string, session: string): ClaimResult {
    this.prune()
    const approval = this.approvals.get(id.trim())
    if (!approval) {
      return {
        ok: false,
        error: `Unknown or expired approval id "${id}". Approval ids are single use and expire after 24h.`,
      }
    }
    if (approval.session !== session) {
      return {
        ok: false,
        error: `Approval ${approval.id} was issued for session ${approval.session}, not ${session}.`,
      }
    }
    if (approval.kind === 'gated') {
      return {
        ok: false,
        error: `Approval ${approval.id} is for a request only the user can approve; you cannot approve it. Resume without approve to send it to the user again, or continue without it.`,
      }
    }
    this.approvals.delete(approval.id)
    return {
      ok: true,
      grant: { id: approval.id, fingerprint: approval.fingerprint, isUsed: false },
    }
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [id, approval] of this.approvals) {
      if (approval.issuedAt < cutoff) this.approvals.delete(id)
    }
  }
}
