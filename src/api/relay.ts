/**
 * The relay scope's one extra right: a POST /chat that says who is speaking.
 *
 * A relay (the Discord switchboard, docs/switchboard.md) talks to this instance for people it
 * has already admitted on its own surface. It names the person in `relay_caller`, and the turn
 * is then treated as that person's on a chat channel: slash commands are checked against their
 * allowed/owner standing, as the Discord channel checks its callers. The assertion is honored
 * only from a request authorized with the relay token; from anyone else it is refused, never
 * silently ignored, so a misconfigured client finds out.
 */

import type { Caller } from '../session/commands'

export interface RelayCaller extends Caller {
  userId: string
  /** Display name on the relay's surface, for logs. */
  name?: string
  /** Where the relay heard them, e.g. "discord". */
  surface: string
}

export type RelayCallerResult =
  | { ok: true; caller?: RelayCaller }
  | { ok: false; status: 400 | 403; error: string }

/** Read `relay_caller` from a /chat body, given the scope the request was authorized with. */
export function readRelayCaller(body: Record<string, unknown>, scope: string): RelayCallerResult {
  const raw = body.relay_caller
  if (raw === undefined) return { ok: true }
  if (scope !== 'relay') {
    return { ok: false, status: 403, error: 'relay_caller is only accepted with the relay token' }
  }
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, status: 400, error: 'relay_caller must be an object' }
  }
  const r = raw as Record<string, unknown>
  if (typeof r.user_id !== 'string' || !r.user_id) {
    return { ok: false, status: 400, error: 'relay_caller.user_id required' }
  }
  if (typeof r.allowed !== 'boolean' || typeof r.owner !== 'boolean') {
    return { ok: false, status: 400, error: 'relay_caller.allowed and .owner must be booleans' }
  }
  if (!r.allowed && !r.owner) {
    // A relay forwards only people it admitted; one that is not allowed has nothing to say here.
    return { ok: false, status: 403, error: 'relay_caller is not allowed' }
  }
  return {
    ok: true,
    caller: {
      userId: r.user_id,
      allowed: r.allowed,
      owner: r.owner,
      surface: typeof r.surface === 'string' && r.surface ? r.surface : 'relay',
      ...(typeof r.name === 'string' && r.name && { name: r.name }),
    },
  }
}
