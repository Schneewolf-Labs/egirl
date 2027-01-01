import type { Server } from 'bun'
import { anyRunning, isRunning } from './agent/session-events'
import { CHAT_MAX_TURNS_LIMIT, handleChat } from './api/chat'
import { handleConsoleRoutes } from './api/console'
import { handleDrainRoutes } from './api/drain'
import { haltRefusal, handleHaltRoutes } from './api/halt'
import { type APIConfig, type APIDeps, type ApiContext, err, readJson, withCors } from './api/http'
import { API_VERSION, apiFeatures, handleIntrospectionRoutes } from './api/introspection'
import { handleMemoryRoutes } from './api/memory'
import { FOLLOW_KEEPALIVE_MS, handleSessionRoutes } from './api/sessions'
import { handleTaskRoutes } from './api/tasks'
import { handleChatCompletions, modelsResponse, openaiError } from './openai-compat'
import type { Operator, SessionOptions } from './operator/types'
import { authorize } from './pairing/auth'
import { createFailureLimiter, handlePair } from './pairing/route'
import { errorMessage } from './util/errors'
import { log } from './util/logger'

export { API_VERSION, apiFeatures, CHAT_MAX_TURNS_LIMIT, FOLLOW_KEEPALIVE_MS }
export type { APIConfig, APIDeps }

/**
 * Look up or build a session's agent, keeping the map in least-recently-used order. Past
 * `maxSessions`, the oldest idle agents are dropped -- an instance serving many visitors
 * would otherwise hold every one of them forever. The conversation stays in the store, so a
 * returning session is rebuilt from it. A session that is running or has a turn queued is
 * never dropped: its queued turn would finish on an agent the map no longer knows.
 */
function getOrCreateAgent(
  sessionId: string,
  deps: APIDeps,
  maxSessions?: number,
  isIdle?: (sessionId: string) => boolean,
  opts?: SessionOptions,
): Operator {
  const agent = deps.agents.get(sessionId) ?? deps.agentFactory(sessionId, opts)
  deps.agents.delete(sessionId)
  deps.agents.set(sessionId, agent)
  if (!maxSessions || !isIdle) return agent

  for (const id of deps.agents.keys()) {
    if (deps.agents.size <= maxSessions) break
    if (id !== sessionId && isIdle(id)) deps.agents.delete(id)
  }
  return agent
}

export function startAPIServer(config: APIConfig, deps: APIDeps) {
  const { host, port, bearerToken, corsOrigins = [] } = config

  // Per-session run chains: two POST /chat requests on the same session queue instead of
  // interleaving their turns into one context.
  const chains = new Map<string, { tail: Promise<unknown>; pending: number }>()
  const instanceBusy = () => anyRunning()

  function enqueueRun<T>(
    sessionId: string,
    run: () => Promise<T>,
  ): { done: Promise<T>; position: number } {
    const chain = chains.get(sessionId) ?? { tail: Promise.resolve(), pending: 0 }
    const position = chain.pending
    chain.pending++
    const done = chain.tail.then(run)
    // Swallow rejection on the tail so one failed turn never poisons queued turns behind it.
    chain.tail = done
      .then(
        () => {},
        () => {},
      )
      .then(() => {
        chain.pending--
        if (chain.pending <= 0) chains.delete(sessionId)
      })
    chains.set(sessionId, chain)
    return { done, position }
  }

  const agentFor = (sessionId: string, opts?: SessionOptions): Operator =>
    getOrCreateAgent(
      sessionId,
      deps,
      config.maxSessions,
      (id) => !isRunning(id) && !chains.has(id),
      opts,
    )

  const selfName = deps.selfName ?? 'egirl'
  const pairLimiter = deps.pairLimiter ?? createFailureLimiter()
  const ctx: ApiContext = { config, deps, selfName, agentFor, enqueueRun, instanceBusy }

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 255,
    fetch: withCors(corsOrigins, async (req, srv: Server<unknown>) => {
      const url = new URL(req.url)
      const decision = authorize(req, url.pathname, bearerToken, deps.devices, config.relayToken)
      if (!decision.ok) {
        return url.pathname.startsWith('/v1/')
          ? openaiError(decision.error, decision.status)
          : err(decision.error, decision.status)
      }

      const path = url.pathname
      const method = req.method

      try {
        const halted = haltRefusal(method, path, ctx)
        if (halted) {
          return path.startsWith('/v1/')
            ? openaiError(halted, 503, 'server_error')
            : err(halted, 503)
        }
        if (method === 'POST' && path === '/pair') {
          if (!deps.devices) return err('pairing not available on this instance', 503)
          const remote = srv.requestIP(req)?.address ?? 'unknown'
          return handlePair(req, remote, deps.devices, pairLimiter)
        }
        if (method === 'POST' && path === '/chat') return await handleChat(req, ctx, decision.scope)
        if (method === 'GET' && path === '/v1/models') return modelsResponse(selfName)
        if (method === 'POST' && path === '/v1/chat/completions') {
          if (!deps.statelessAgentFactory) {
            return openaiError('chat completions not available', 503, 'server_error')
          }
          return handleChatCompletions(req, await readJson(req), deps.statelessAgentFactory, {
            model: selfName,
            exposeProgress: config.exposeProgress === true,
            verifyDatedClaims: deps.config?.tools.webSearch === true,
          })
        }

        const handled =
          (await handleHaltRoutes(req, url, ctx)) ??
          (await handleDrainRoutes(req, url, ctx)) ??
          (await handleConsoleRoutes(req, url, ctx, decision.scope)) ??
          (await handleIntrospectionRoutes(req, url, ctx)) ??
          (await handleSessionRoutes(req, url, ctx)) ??
          (await handleMemoryRoutes(req, url, ctx)) ??
          (await handleTaskRoutes(req, url, ctx))

        return handled ?? err('not found', 404)
      } catch (error) {
        const message = errorMessage(error)
        log.error('api', `Handler error: ${message}`, error)
        return err(message, 500)
      }
    }),
  })

  log.info(
    'api',
    `HTTP API listening on http://${host}:${port}${bearerToken ? ' (bearer auth enabled)' : ''}`,
  )
  if (!bearerToken && deps.devices?.hasDevices()) {
    log.warn(
      'api',
      'Devices are paired, so every route now needs a token, and EGIRL_API_TOKEN is unset: only device tokens can get in. Set EGIRL_API_TOKEN to keep admin access.',
    )
  }
  return server
}
