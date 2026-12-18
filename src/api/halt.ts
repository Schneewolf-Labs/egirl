import type { HaltState } from '../halt/state'
import { TASK_ASK_PREFIX } from '../report/asks-view'
import { type ApiContext, err, type JSONValue, json, readJson } from './http'

/** The halt switch as the API shows it: epoch ms, and null for what has never been set. */
function haltView(state: HaltState): JSONValue {
  return {
    halted: state.halted,
    at: state.at || null,
    by: state.by || null,
    reason: state.reason ?? null,
    source: state.source,
  }
}

/** GET /halt, POST /halt {reason?}, POST /resume {reason?}: the ripcord (src/halt) over HTTP. */
export async function handleHaltRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { method } = req
  const path = url.pathname
  const isRoute =
    (method === 'GET' && path === '/halt') ||
    (method === 'POST' && (path === '/halt' || path === '/resume'))
  if (!isRoute) return undefined
  const halt = ctx.deps.halt
  if (!halt) return err('halt not available on this instance', 503)
  if (method === 'GET') return json(haltView(halt.state()))

  const reason = (await readJson(req)).reason
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    return err('reason must be a string')
  }
  const change = { by: 'api', ...(typeof reason === 'string' && { reason }) }
  const before = halt.state()
  if (path === '/halt') return json(haltView(before.halted ? before : halt.halt(change)))
  return json(haltView(before.halted ? halt.resume(change) : before))
}

/**
 * Why a request that would start an agent run is refused, or undefined to let it through. While
 * the instance is halted or this process is draining nothing new runs: a chat turn, an
 * OpenAI-compatible completion, a peer message, a task run, or a reply that resumes a parked task.
 */
export function haltRefusal(method: string, path: string, ctx: ApiContext): string | undefined {
  if (method !== 'POST' || !ctx.deps.halt) return undefined
  const startsRun =
    path === '/chat' ||
    path === '/v1/chat/completions' ||
    path === '/peer/message' ||
    /^\/tasks\/[^/]+\/run$/.test(path) ||
    (path.startsWith(`/asks/${TASK_ASK_PREFIX}`) && path.endsWith('/reply'))
  if (!startsRun) return undefined
  const state = ctx.deps.halt.state()
  // Draining (src/halt/drain.ts) closes the same doors, without stopping what is already running.
  if (!state.halted) {
    return ctx.deps.halt.drain.isDraining()
      ? `${ctx.selfName} is restarting for an update: try again in a moment`
      : undefined
  }
  return `${ctx.selfName} is halted${state.reason ? ` (${state.reason})` : ''}: not running anything until it is resumed (POST /resume)`
}
