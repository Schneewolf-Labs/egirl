import type { DrainState } from '../halt/drain'
import { type ApiContext, err, type JSONValue, json, readJson } from './http'

/** The drain as the API shows it: epoch ms, and null for what has not happened. */
function drainView(state: DrainState): JSONValue {
  return {
    active: state.active,
    draining_here: state.here,
    generation: state.generation,
    requested_at: state.requestedAt || null,
    deadline: state.deadline || null,
    by: state.by || null,
    reason: state.reason ?? null,
    outcome: state.outcome ?? null,
    ended_at: state.endedAt ?? null,
    waiting_on: state.waitingOn,
  }
}

/** A week: far past any real drain, and a typo of extra zeros is refused rather than kept. */
const MAX_TIMEOUT_S = 7 * 24 * 60 * 60

/** GET /drain, POST /drain {timeout_s?, reason?}, DELETE /drain: restart when idle (src/halt/drain.ts). */
export async function handleDrainRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { method } = req
  if (url.pathname !== '/drain' || !['GET', 'POST', 'DELETE'].includes(method)) return undefined
  const drain = ctx.deps.halt?.drain
  if (!drain) return err('drain not available on this instance', 503)
  if (method === 'GET') return json(drainView(drain.state()))
  if (method === 'DELETE') return json(drainView(drain.cancel('api')))

  const body = await readJson(req)
  const { reason, timeout_s } = body
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    return err('reason must be a string')
  }
  if (
    timeout_s !== undefined &&
    timeout_s !== null &&
    (typeof timeout_s !== 'number' || !(timeout_s > 0) || timeout_s > MAX_TIMEOUT_S)
  ) {
    return err(`timeout_s must be a number of seconds, more than 0 and at most ${MAX_TIMEOUT_S}`)
  }
  return json(
    drainView(
      drain.request({
        by: 'api',
        ...(typeof reason === 'string' && { reason }),
        ...(typeof timeout_s === 'number' && { timeoutMs: Math.round(timeout_s * 1000) }),
      }),
    ),
  )
}
