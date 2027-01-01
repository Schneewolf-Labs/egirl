import type { AgentFactory } from '../agent'
import type { RuntimeConfig } from '../config'
import type { SessionInfo } from '../conversation'
import type { HaltSwitch } from '../halt/state'
import type { MemoryManager } from '../memory'
import type { StatelessAgentFactory } from '../openai-compat'
import type { Operator, SessionOptions } from '../operator/types'
import type { FailureLimiter } from '../pairing/route'
import type { DeviceStore } from '../pairing/store'
import type { ChatMessage } from '../providers/types'
import type { PushNotifier, PushStore } from '../push'
import type { ConsoleInbox } from '../report/console-channel'
import type { TaskRunner, TaskStore } from '../tasks'

export interface APIConfig {
  host: string
  port: number
  /** If set, requests must include `Authorization: Bearer <token>` */
  bearerToken?: string
  /**
   * The relay token (EGIRL_RELAY_TOKEN): chat routes, plus the one right to assert who is speaking
   * (`relay_caller` on POST /chat). See docs/switchboard.md#the-relay-scope.
   */
  relayToken?: string
  /** Most sessions kept in memory; least recently used idle ones are dropped past it. */
  maxSessions?: number
  /** /v1/chat/completions streams reasoning and tool activity as reasoning_content. */
  exposeProgress?: boolean
  /** Quiet time before a `?follow=1` events stream sends a keepalive. Tests shorten it. */
  followKeepaliveMs?: number
  /** Exact browser origins allowed cross-origin (docs/api.md#cors). Empty: no CORS headers. */
  corsOrigins?: string[]
}

export interface APIDeps {
  /** Build an agent for a given session ID. Sessions are persisted if conversations is enabled. */
  agentFactory: AgentFactory
  /** In-process cache of per-session agents so each POST /chat reuses the same context. */
  agents: Map<string, Operator>
  memory?: MemoryManager
  taskStore?: TaskStore
  taskRunner?: TaskRunner
  /** why the runner is absent, so a 503 can name the flag instead of just saying "disabled" */
  taskOffReason?: string
  /** Identity announced to peer agents on /peer/identity and in /peer/message replies. */
  selfName?: string
  /** Read-only view of what this process is running, for GET /info. */
  config?: RuntimeConfig
  /** One throwaway loop per OpenAI-compatible request (see ../openai-compat.ts). */
  statelessAgentFactory?: StatelessAgentFactory
  /** Escalations addressed to `console:` — questions waiting for a human in the browser. */
  consoleInbox?: ConsoleInbox
  /** Delivers a console answer back to the run parked on it. */
  replyBroker?: { tryDeliver(channel: string, target: string, message: string): boolean }
  /** Web Push, when configured: how an agent reaches a device that is not looking at the console. */
  push?: PushNotifier
  pushStore?: PushStore
  /** Device pairing (POST /pair) and per-device tokens; see src/pairing/. */
  devices?: DeviceStore
  /** Failed-pairing limiter; tests pass one with a fake clock. Default: 5 per minute per address. */
  pairLimiter?: FailureLimiter
  /** The halt ripcord (src/halt): GET/POST /halt, POST /resume, and no new runs while halted. */
  halt?: HaltSwitch
  /**
   * Session listing for GET /sessions. The in-process agents map only knows sessions this
   * server has touched; the store knows every conversation from every channel, which is what
   * a session picker actually wants to show.
   */
  conversationStore?: {
    listSessions(): SessionInfo[]
    /**
     * Read a session straight from disk. Needed because the agents map only reflects runs made
     * through *this* process's agent instances: a background task builds its own agent, so its
     * conversation grows somewhere the API's cached agent never sees.
     */
    loadMessages(sessionId: string): ChatMessage[]
    loadSummary(sessionId: string): string | undefined
    /** Forget a session on disk; true when there was one. */
    deleteSession(sessionId: string): boolean
  }
}

export interface ApiContext {
  config: APIConfig
  deps: APIDeps
  selfName: string
  agentFor: (sessionId: string, opts?: SessionOptions) => Operator
  enqueueRun: <T>(
    sessionId: string,
    run: () => Promise<T>,
  ) => { done: Promise<T>; position: number }
  instanceBusy: () => boolean
}

export type JSONValue = string | number | boolean | null | JSONValue[] | { [k: string]: JSONValue }

export function json(body: JSONValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function err(message: string, status = 400): Response {
  return json({ error: message }, status)
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** Every method a route here answers, announced to a CORS preflight. */
const CORS_ALLOW_METHODS = 'GET, POST, DELETE'
const CORS_ALLOW_HEADERS = 'authorization, content-type, last-event-id'

/**
 * Let the browser hand an allowlisted origin's page what this server sends it. Headers only:
 * auth is a bearer header, never a cookie, so there is no Allow-Credentials. An origin off the
 * list gets the response exactly as before, which the browser then withholds from the page; a
 * preflight from it gets a bare 204 that grants nothing. With no origins configured, nothing
 * here runs, OPTIONS included.
 */
export function withCors<S>(
  origins: readonly string[],
  handle: (req: Request, server: S) => Promise<Response>,
): (req: Request, server: S) => Promise<Response> {
  if (origins.length === 0) return handle
  return async (req, server) => {
    const origin = req.headers.get('origin') ?? ''
    const isAllowed = origins.includes(origin)
    if (req.method === 'OPTIONS') {
      const headers = new Headers({ vary: 'Origin' })
      if (isAllowed) {
        headers.set('access-control-allow-origin', origin)
        headers.set('access-control-allow-methods', CORS_ALLOW_METHODS)
        headers.set('access-control-allow-headers', CORS_ALLOW_HEADERS)
        headers.set('access-control-max-age', '600')
      }
      return new Response(null, { status: 204, headers })
    }
    const res = await handle(req, server)
    // Vary on every response, allowed or not, so a cache never hands one origin's answer to
    // another.
    res.headers.append('vary', 'Origin')
    if (isAllowed) res.headers.set('access-control-allow-origin', origin)
    return res
  }
}
