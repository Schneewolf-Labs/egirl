/**
 * Who may call which route: the admin token, a device token and its scope, or nobody.
 *
 * - EGIRL_API_TOKEN is the admin token, as it always was.
 * - A device token (`egd_...`, from POST /pair) carries a scope. `admin` reaches everything the
 *   admin token does; `chat` reaches what a chat client needs and nothing that changes the
 *   instance itself (CHAT_ROUTES below).
 * - With no EGIRL_API_TOKEN and no device ever paired, the API is open, as it was before pairing
 *   existed. Pairing a device closes it: from then on every route needs a token, except the few
 *   that carry no data (the console page, its manifest and worker) and POST /pair itself.
 * - EGIRL_RELAY_TOKEN, when set, is the relay token (docs/switchboard.md): held by a process that
 *   speaks for people on another surface, such as the Discord switchboard. It reaches only the
 *   routes the switchboard calls (RELAY_ROUTES below: POST /chat), and only a request carrying
 *   it may assert who is speaking (`relay_caller` on POST /chat). Every other route, open ones
 *   included, is 403 for it. It never turns auth on by itself.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import type { DeviceScope, DeviceStore } from './store'

export type AuthDecision =
  | { ok: true; scope: DeviceScope | 'open' | 'relay' }
  | { ok: false; status: 401 | 403; error: string }

/**
 * What a `chat` device may call. Reading sessions, running and steering a turn, answering asks
 * (but not allowing a code agent's permission request: the /asks reply route refuses `allow`
 * from a chat device, so it can only deny), push and the OpenAI-compatible routes. Not: forgetting a session (DELETE /sessions/:id) or
 * compacting one -- both destroy history the owner may want -- nor memory, tasks, peers, the
 * system prompt, traces or growth, which reconfigure the instance or expose its internals.
 */
const CHAT_ROUTES: ReadonlyArray<[method: string, path: RegExp]> = [
  ['GET', /^\/$/],
  ['GET', /^\/info$/],
  ['POST', /^\/chat$/],
  ['GET', /^\/sessions$/],
  ['GET', /^\/sessions\/.+$/],
  ['POST', /^\/sessions\/.+\/interrupt$/],
  ['POST', /^\/sessions\/.+\/thinking$/],
  ['GET', /^\/asks$/],
  ['POST', /^\/asks\/[^/]+\/reply$/],
  ['POST', /^\/asks\/[^/]+\/dismiss$/],
  ['GET', /^\/push\/key$/],
  ['POST', /^\/push\/subscribe$/],
  ['DELETE', /^\/push\/subscribe$/],
  ['POST', /^\/push\/test$/],
  ['GET', /^\/v1\/models$/],
  ['POST', /^\/v1\/chat\/completions$/],
]

/**
 * What the relay token may call: exactly the routes src/switchboard/ uses, and nothing else.
 * Not CHAT_ROUTES: a relay holder speaks for other people, so it gets no session, ask or push
 * routes it doesn't need. Add a route here only when the switchboard starts calling it.
 */
const RELAY_ROUTES: ReadonlyArray<[method: string, path: RegExp]> = [['POST', /^\/chat$/]]

export function relayScopeAllows(method: string, path: string): boolean {
  return RELAY_ROUTES.some(([m, re]) => m === method && re.test(path))
}

/**
 * Who may answer `allow` to a code agent's permission request: an admin (token or device), or
 * anyone on an API with auth off (`open`), as before pairing existed. An allow-list, so every
 * other scope -- `chat`, `relay`, or one added later -- is refused and can only deny.
 */
export function scopeMayAllowPermission(scope: string | undefined): boolean {
  return scope === 'admin' || scope === 'open'
}

export function chatScopeAllows(method: string, path: string): boolean {
  // The GET /sessions/ pattern covers a session, its events and its context. It is GET only, so
  // POST .../compact and DELETE /sessions/:id match nothing and are refused.
  return CHAT_ROUTES.some(([m, re]) => m === method && re.test(path))
}

/** Routes that never need a token: they carry no data, or (POST /pair) are how a token is got. */
export function isOpenRoute(req: Request, path: string): boolean {
  if (req.method === 'POST' && path === '/pair') return true
  if (req.method !== 'GET') return false
  if (path === '/manifest.webmanifest' || path === '/sw.js') return true
  return path === '/' && (req.headers.get('accept') ?? '').includes('text/html')
}

/** Constant-time string equality. Hashing first makes both sides one length, so length leaks nothing. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

/** Whether this instance requires a token on its non-open routes right now. */
export function authRequired(adminToken: string | undefined, devices?: DeviceStore): boolean {
  return Boolean(adminToken) || (devices?.hasDevices() ?? false)
}

export function authorize(
  req: Request,
  path: string,
  adminToken: string | undefined,
  devices?: DeviceStore,
  relayToken?: string,
): AuthDecision {
  const header = req.headers.get('authorization') ?? ''
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  // Checked before isOpenRoute and the open-API shortcut, deliberately: on an open API a relay
  // request still has to be known as one, or its asserted caller could not be honored; and the
  // relay token is held to RELAY_ROUTES even on routes that need no token, so it never comes
  // back as `open` (which may allow a permission request) or reaches anything else.
  if (relayToken && presented && safeEqual(presented, relayToken)) {
    if (relayScopeAllows(req.method, path)) return { ok: true, scope: 'relay' }
    return { ok: false, status: 403, error: "the relay token can't use this route" }
  }
  if (isOpenRoute(req, path)) return { ok: true, scope: 'open' }
  if (!authRequired(adminToken, devices)) return { ok: true, scope: 'open' }

  if (!presented) return { ok: false, status: 401, error: 'unauthorized' }
  if (adminToken && safeEqual(presented, adminToken)) return { ok: true, scope: 'admin' }

  const device = devices?.verify(presented)
  if (!device) return { ok: false, status: 401, error: 'unauthorized' }
  if (device.scope === 'admin' || chatScopeAllows(req.method, path)) {
    return { ok: true, scope: device.scope }
  }
  return {
    ok: false,
    status: 403,
    error: `this device's "${device.scope}" scope can't use this route`,
  }
}
