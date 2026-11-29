/**
 * POST /pair: a device trades a pairing code for its own token. Needs no bearer token -- the
 * code is the credential -- so failures are rate-limited per remote address.
 */

import { cleanDeviceName, type DeviceStore } from './store'

export interface FailureLimiter {
  /** Whether this address has used up its failures for now. */
  isLimited(key: string): boolean
  recordFailure(key: string): void
}

/**
 * At most `max` failures per key in any `windowMs`. A limited address is refused before its code
 * is looked at, so a correct guess made while limited still gets nothing.
 */
export function createFailureLimiter(
  opts: { max?: number; windowMs?: number; now?: () => number } = {},
): FailureLimiter {
  const max = opts.max ?? 5
  const windowMs = opts.windowMs ?? 60_000
  const now = opts.now ?? Date.now
  const failures = new Map<string, number[]>()

  const recent = (key: string): number[] => {
    const cutoff = now() - windowMs
    const kept = (failures.get(key) ?? []).filter((t) => t > cutoff)
    if (kept.length) failures.set(key, kept)
    else failures.delete(key)
    return kept
  }

  return {
    isLimited: (key) => recent(key).length >= max,
    recordFailure(key) {
      // Sweep every key now and then, so addresses that failed once and left don't pile up.
      if (failures.size > 1000) for (const k of [...failures.keys()]) recent(k)
      failures.set(key, [...recent(key), now()])
    },
  }
}

function json(body: Record<string, string>, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

export async function handlePair(
  req: Request,
  remote: string,
  devices: DeviceStore,
  limiter: FailureLimiter,
): Promise<Response> {
  if (limiter.isLimited(remote)) {
    return json({ error: 'too many failed pairing attempts; wait a minute' }, 429, {
      'retry-after': '60',
    })
  }
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await req.json()
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>
  } catch {}
  const code = typeof body.code === 'string' ? body.code : ''
  const result = code
    ? devices.redeem(code, cleanDeviceName(body.device_name))
    : ({ ok: false } as const)
  if (!result.ok) {
    limiter.recordFailure(remote)
    return json({ error: 'invalid, expired or already used pairing code' }, 401)
  }
  return json({ token: result.token, token_id: result.tokenId, scope: result.scope })
}
