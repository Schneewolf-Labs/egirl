import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Server } from 'bun'
import type { AgentFactory } from './agent'
import type { AgentContext } from './agent/context'
import { buildLearnPrompt } from './agent/learn-prompt'
import {
  anyRunning,
  currentEventId,
  eventsSince,
  forgetSessionEvents,
  isRunning,
  runningLoop,
  runningSessions,
  type SessionEvent,
  subscribe,
} from './agent/session-events'
import { getBuild } from './build'
import type { RuntimeConfig } from './config'
import type { SessionInfo } from './conversation'
import type { MemoryCategory, MemoryManager } from './memory'
import {
  handleChatCompletions,
  modelsResponse,
  openaiError,
  type StatelessAgentFactory,
} from './openai-compat'
import type { Operator } from './operator/types'
import { finishPage, MAX_PAGE_LIMIT, pageOf, readPageParams } from './pagination'
import { authorize, authRequired } from './pairing/auth'
import { createFailureLimiter, type FailureLimiter, handlePair } from './pairing/route'
import type { DeviceStore } from './pairing/store'
import {
  formatInboundPeerMessage,
  formatOperatorMessage,
  PEER_PROTOCOL,
  peerSessionId,
} from './peers/protocol'
import type { ChatMessage, ThinkingConfig } from './providers/types'
import type { PushNotifier, PushStore } from './push'
import { renderManifest, renderServiceWorker } from './push/assets'
import {
  consoleAskEntry,
  parsePermissionReply,
  TASK_ASK_PREFIX,
  taskAskEntry,
} from './report/asks-view'
import type { ConsoleInbox } from './report/console-channel'
import { isThinkingLevel, THINKING_LEVELS } from './session/commands'
import { readLedger } from './skills/ledger'
import { lintSkill } from './skills/linter'
import { loadSkillsFromDirectories } from './skills/loader'
import { sseResponse } from './sse'
import type { Task, TaskRunner, TaskStore } from './tasks'
import { resumeParkedTask } from './tasks/resume'
import { WORKING_MEMORY_MAX_CHARS } from './tools/builtin/working-memory'
import { traceStore } from './tracking/traces'
import { getTheme } from './ui/theme'
import { errorMessage } from './util/errors'
import { log } from './util/logger'
import { VERSION } from './version'
import { ansiToHex, renderChatPage } from './web-ui'

/**
 * Ceiling on a /chat request's `max_turns`. A /chat run holds its session's queue and, on the
 * JSON path, an open HTTP request for its whole length; 100 turns of local inference is already
 * an hour or more. Work that needs longer belongs in a task (POST /tasks, `unbounded`), which
 * has a timeout, a wrap-up warning and checkpointing instead of a client waiting on a socket.
 */
export const CHAT_MAX_TURNS_LIMIT = 100

export interface APIConfig {
  host: string
  port: number
  /** If set, requests must include `Authorization: Bearer <token>` */
  bearerToken?: string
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
  /**
   * Session listing for GET /sessions. The in-process agents map only knows sessions this
   * server has touched; the store knows every conversation from every channel, which is what
   * a session picker actually wants to show.
   */
  /** One throwaway loop per OpenAI-compatible request (see ./openai-compat.ts). */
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

type JSONValue = string | number | boolean | null | JSONValue[] | { [k: string]: JSONValue }

interface SessionRow {
  [k: string]: JSONValue
  id: string
  channel: string
  message_count: number
  last_active_at: number | null
  busy: boolean
}

function json(body: JSONValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function err(message: string, status = 400): Response {
  return json({ error: message }, status)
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
function withCors<S>(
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

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** The session's own thinking level, or null when it follows config. */
function thinkingOverride(agent: Operator): ThinkingConfig['level'] | null {
  const t = agent.getThinking()
  return t.source === 'session' ? t.level : null
}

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
): Operator {
  const agent = deps.agents.get(sessionId) ?? deps.agentFactory(sessionId)
  deps.agents.delete(sessionId)
  deps.agents.set(sessionId, agent)
  if (!maxSessions || !isIdle) return agent

  for (const id of deps.agents.keys()) {
    if (deps.agents.size <= maxSessions) break
    if (id !== sessionId && isIdle(id)) deps.agents.delete(id)
  }
  return agent
}

function sessionView(ctx: AgentContext, busy: boolean): JSONValue {
  return {
    session_id: ctx.sessionId,
    message_count: ctx.messages.length,
    has_summary: !!ctx.conversationSummary,
    busy,
    messages: ctx.messages.map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    })),
  }
}

function taskToJson(t: Task): JSONValue {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    kind: t.kind,
    status: t.status,
    prompt: t.prompt,
    max_turns: t.maxTurns ?? null,
    unbounded: t.unbounded,
    persist_conversation: t.persistConversation,
    deliverables: t.deliverables ?? null,
    interval_ms: t.intervalMs ?? null,
    cron: t.cronExpression ?? null,
    next_run_at: t.nextRunAt ?? null,
    last_run_at: t.lastRunAt ?? null,
    run_count: t.runCount,
    consecutive_failures: t.consecutiveFailures,
    created_at: t.createdAt,
  }
}

/** The HTTP API's major version, in GET /info `api.version` (docs/api.md#conventions). */
export const API_VERSION = 1

/**
 * What a client can use on this instance, for GET /info `api.features`. A feature is listed
 * only when its routes work here; absent means unavailable.
 */
export function apiFeatures(deps: APIDeps): string[] {
  return [
    'chat.stream',
    'sessions',
    'sessions.events',
    'sessions.events.follow',
    'sessions.events.resume',
    ...(deps.consoleInbox && deps.replyBroker ? ['asks'] : []),
    ...(deps.taskStore && deps.taskRunner ? ['tasks'] : []),
    ...(deps.memory ? ['memory'] : []),
    ...(deps.statelessAgentFactory ? ['openai'] : []),
    'peer',
    ...(deps.push && deps.pushStore ? ['push'] : []),
    'pagination',
    ...(deps.devices ? ['pairing'] : []),
  ]
}

/** How long a `?follow=1` events stream may be quiet before it sends `: keepalive`. */
export const FOLLOW_KEEPALIVE_MS = 15_000
/** The same for a one-run events stream: the /chat stream's interval (src/sse.ts). */
const EVENTS_KEEPALIVE_MS = 4000

/**
 * GET /sessions/:id/events. Its own writer rather than sseResponse, because its frames can carry
 * SSE `id:` lines (the session bus's resume ids) and a follow stream has its own keepalive.
 * Ids are opt-in (`withIds`: follow or resume asked for): naive readers that split on a blank
 * line and keep only blocks starting with `data:` would drop every frame with an `id:` first.
 *
 * Subscribing, replaying and the idle check all happen in one synchronous stretch, so no
 * event can be published between them: nothing is sent twice and nothing falls in between.
 * Without `follow` the stream ends with the live run (`run_end` / `error`), or at once with
 * `idle`; with it, the stream stays open until the client goes away.
 */
function sessionEventsResponse(
  sessionId: string,
  opts: {
    follow: boolean
    withIds: boolean
    lastEventId?: string
    keepaliveMs: number
    signal: AbortSignal
  },
): Response {
  const enc = new TextEncoder()
  let close = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let isClosed = false
      let wroteSinceTick = false
      const write = (s: string) => {
        if (isClosed) return
        try {
          controller.enqueue(enc.encode(s))
          wroteSinceTick = true
        } catch {}
      }
      const send = (frame: SessionEvent | { t: 'idle' | 'gap'; v: null }, id: string) =>
        write(`${opts.withIds ? `id: ${id}\n` : ''}data: ${JSON.stringify(frame)}\n\n`)
      // Only when a whole interval went by with nothing on the wire: real frames never wait.
      const keepalive = setInterval(() => {
        if (!wroteSinceTick) write(': keepalive\n\n')
        wroteSinceTick = false
      }, opts.keepaliveMs)
      let unsubscribe = () => {}
      close = () => {
        if (isClosed) return
        isClosed = true
        unsubscribe()
        clearInterval(keepalive)
        try {
          controller.close()
        } catch {}
      }
      // Headers leave with the first byte; a comment opens the stream at once (as sseResponse).
      write(': open\n\n')
      unsubscribe = subscribe(sessionId, (ev, id) => {
        send(ev, id)
        if (!opts.follow && (ev.t === 'run_end' || ev.t === 'error')) close()
      })
      if (opts.lastEventId) {
        const missed = eventsSince(sessionId, opts.lastEventId)
        if (missed) for (const m of missed) send(m.event, m.id)
        else send({ t: 'gap', v: null }, currentEventId(sessionId))
      }
      if (!isRunning(sessionId)) {
        send({ t: 'idle', v: null }, currentEventId(sessionId))
        if (!opts.follow) return close()
      }
      opts.signal.addEventListener('abort', () => close(), { once: true })
    },
    cancel() {
      close()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}

export function startAPIServer(config: APIConfig, deps: APIDeps) {
  const { host, port, bearerToken, corsOrigins = [] } = config

  // Per-session run chains. agent.run() deliberately does not serialize (the mutex guards
  // only tool execution, so separate sessions can batch on the server) -- which means two
  // POST /chat requests on the SAME session would interleave their turns into one context.
  // Chaining requests per session turns "send while she is working" into a queue, the same
  // contract the CLI gives typed-ahead input. `pending` is how many turns are waiting or
  // running, so the UI can say "queued" honestly instead of guessing.
  const chains = new Map<string, { tail: Promise<unknown>; pending: number }>()

  // Busy means a run is generating somewhere in this process -- a chat, a peer message, a
  // background task -- because the model has one generation slot and another run would queue
  // behind it. The session bus knows every live run, whoever started it. The session mutex is
  // the wrong signal for this: it guards only tool execution, so it reads free during the long
  // generation phase that is exactly when the instance is busiest.
  const instanceBusy = () => anyRunning()

  function enqueueRun<T>(
    sessionId: string,
    run: () => Promise<T>,
  ): { done: Promise<T>; position: number } {
    const chain = chains.get(sessionId) ?? { tail: Promise.resolve(), pending: 0 }
    const position = chain.pending
    chain.pending++
    // The tail never rejects (see below), so chaining directly off it is safe.
    const done = chain.tail.then(run)
    // Settle before bookkeeping: swallowing the rejection HERE is what keeps one failed turn
    // from poisoning every turn queued behind it, and keeps `done` -- which the handler
    // awaits -- the only place the error surfaces. A bare .finally(done) would mint a second,
    // unhandled copy of the rejection.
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

  const agentFor = (sessionId: string): Operator =>
    getOrCreateAgent(sessionId, deps, config.maxSessions, (id) => !isRunning(id) && !chains.has(id))

  const selfName = deps.selfName ?? 'egirl'
  const pairLimiter = deps.pairLimiter ?? createFailureLimiter()

  /**
   * Answer a parked task from /asks: the reply runs on the task's session, as POST /chat would,
   * and the task resumes from it. Not awaited: the answer is delivered once the run is queued.
   */
  function replyToTask(askId: string, body: Record<string, unknown>): Response {
    const taskId = askId.slice(TASK_ASK_PREFIX.length)
    if (deps.taskStore?.get(taskId)?.status !== 'awaiting') {
      return err('ask not found (the task is no longer waiting)', 404)
    }
    const reply = body.reply
    if (typeof reply !== 'string' || !reply.trim()) return err('reply required')
    const sessionId = `task:${taskId}`
    const agent = agentFor(sessionId)
    const { done } = enqueueRun(sessionId, () =>
      agent.run(formatOperatorMessage(deps.config?.user?.name, reply)),
    )
    done
      .then(() => resumeParkedTask(sessionId, deps.taskStore, deps.taskRunner))
      .catch((e) => log.warn('api', `Reply to ${sessionId} failed: ${errorMessage(e)}`))
    return json({ ok: true, delivered: true })
  }

  const server = Bun.serve({
    hostname: host,
    port,
    // Bun.serve idles a connection out after 10s of no bytes by default. A local model can take
    // minutes to produce its first token — a large context prefills before anything streams —
    // so the browser saw the request killed mid-wait and reported a network error on every chat
    // with a slow model. 255s (Bun's max) is the ceiling; the SSE keepalive below is what
    // actually carries a prefill longer than that, by sending a byte before the timer expires.
    idleTimeout: 255,
    fetch: withCors(corsOrigins, async (req, srv: Server<unknown>) => {
      const url = new URL(req.url)
      // Auth: the admin token, a device token within its scope, or -- with neither configured
      // and no device ever paired -- nothing at all. The rules are in src/pairing/auth.ts. The
      // console page, its manifest and worker stay open: the browser fetches them before any
      // token exists, and none of them carries data.
      const decision = authorize(req, url.pathname, bearerToken, deps.devices)
      if (!decision.ok) {
        // /v1 speaks OpenAI's error shape, the one its clients know how to show.
        return url.pathname.startsWith('/v1/')
          ? openaiError(decision.error, decision.status)
          : err(decision.error, decision.status)
      }

      const path = url.pathname
      const method = req.method

      try {
        if (method === 'GET' && path === '/') {
          // A browser gets the chat page; anything else keeps the JSON it was getting before,
          // so scripts and health checks are unaffected by this existing at all.
          if ((req.headers.get('accept') ?? '').includes('text/html')) {
            // A fresh nonce per response. The page's own script carries it; anything injected
            // into the DOM later cannot, so the browser refuses to run it -- including inline
            // event handlers, which is the shape agent-authored text would take if escaping ever
            // regressed. script-src is strict for that reason; style-src has to allow inline
            // because the page uses style attributes, and a stylesheet cannot execute anyway.
            // Everything else is denied by default: this page loads no third-party anything, and
            // connect-src 'self' means a token lifted from localStorage has nowhere to be sent.
            const nonce = crypto.randomUUID()
            const csp = [
              "default-src 'none'",
              `script-src 'nonce-${nonce}'`,
              "style-src 'unsafe-inline'",
              // data: for attachment previews and pasted images; blob: because the downscaler
              // loads the picked file through URL.createObjectURL, and blocking it would leave
              // an image attach hanging forever on an onload that never fires.
              "img-src 'self' data: blob:",
              "connect-src 'self'",
              // The console registers its own service worker and manifest; default-src 'none'
              // denies both, which silently breaks installability and push rather than erroring
              // anywhere obvious. Both are same-origin only.
              "worker-src 'self'",
              "manifest-src 'self'",
              "form-action 'none'",
              "base-uri 'none'",
              "frame-ancestors 'none'",
            ].join('; ')
            return new Response(
              renderChatPage({
                name: selfName,
                theme: getTheme(),
                hasToken: authRequired(bearerToken, deps.devices),
                nonce,
              }),
              {
                headers: {
                  'content-type': 'text/html; charset=utf-8',
                  'content-security-policy': csp,
                  'referrer-policy': 'no-referrer',
                  'x-content-type-options': 'nosniff',
                },
              },
            )
          }
          const { commit } = await getBuild()
          return json({ service: 'egirl', version: VERSION, ...(commit && { commit }) })
        }

        // --- Device pairing ---------------------------------------------------
        if (method === 'POST' && path === '/pair') {
          if (!deps.devices) return err('pairing not available on this instance', 503)
          const remote = srv.requestIP(req)?.address ?? 'unknown'
          return handlePair(req, remote, deps.devices, pairLimiter)
        }

        // --- Escalations waiting on a human ----------------------------------
        // An agent that decides something is the human's call parks on one of these. It is the
        // same blocking contract a Discord reply satisfies -- the console is just another
        // channel the answer can arrive on.
        if (method === 'GET' && path === '/asks') {
          const page = readPageParams(url)
          if (!page.ok) return err(page.error)
          if (!deps.consoleInbox) return json({ asks: [], next_cursor: null })
          // Anything older than the longest an asker could still be waiting is abandoned.
          deps.consoleInbox.prune(60 * 60 * 1000)
          // Every wait on a human: the inbox's asks and permission requests, and parked tasks.
          const entries = [
            ...deps.consoleInbox.list().map((a) => consoleAskEntry(a, selfName)),
            ...(deps.taskStore?.list({ status: 'awaiting' }) ?? []).map((t) =>
              taskAskEntry(t, selfName, deps.conversationStore?.loadMessages(`task:${t.id}`)),
            ),
          ].sort((a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          // Oldest first, so an ask raised while a client pages lands on a later page.
          const { items, nextCursor } = pageOf(
            entries,
            (a) => ({ t: a.askedAt, id: a.id }),
            page.params,
            'asc',
          )
          return json({ asks: items.map((a) => a.json), next_cursor: nextCursor })
        }

        {
          const m = method === 'POST' && path.match(/^\/asks\/([^/]+)\/dismiss$/)
          if (m) {
            if (!deps.consoleInbox) return err('no console inbox', 503)
            // A parked task is not dismissed here: answer it, or pause it under /tasks.
            if ((m[1] as string).startsWith(TASK_ASK_PREFIX)) return json({ ok: false })
            const removed = deps.consoleInbox.resolve(m[1] as string)
            return json({ ok: removed })
          }
        }

        {
          const m = method === 'POST' && path.match(/^\/asks\/([^/]+)\/reply$/)
          if (m) {
            if (!deps.consoleInbox || !deps.replyBroker) return err('no console inbox', 503)
            const id = m[1] as string
            if (id.startsWith(TASK_ASK_PREFIX)) return replyToTask(id, await readJson(req))
            const ask = deps.consoleInbox.get(id)
            if (!ask) return err('ask not found (it may have timed out)', 404)
            const reply = (await readJson(req)).reply
            if (typeof reply !== 'string' || !reply.trim()) return err('reply required')
            if (ask.kind === 'permission') {
              const answer = parsePermissionReply(reply)
              if (!answer) return err('reply must be "allow" or "deny"')
              // Allowing a code agent's action (a force push, say) is destructive in a way
              // nothing else a chat device can do is; refusing one is not.
              if (answer === 'allow' && decision.scope === 'chat') {
                return err(
                  "allowing a code agent's action needs an admin device; a chat device can deny",
                  403,
                )
              }
              return json({ ok: true, delivered: deps.consoleInbox.answerPermission(id, answer) })
            }
            const delivered = deps.replyBroker.tryDeliver('console', ask.target, reply)
            deps.consoleInbox.resolve(id)
            // delivered=false means the asker gave up before the answer arrived; the question is
            // still cleared, because leaving it would invite answering it a second time.
            return json({ ok: true, delivered })
          }
        }

        // --- Web Push --------------------------------------------------------
        // The manifest and service worker are what make the console installable and able to
        // receive notifications. Both are served unauthenticated for the same reason the page
        // is: a browser fetches them before any token exists, and neither contains data — the
        // worker's only secret is the instance's own name, which is already on the page.
        if (method === 'GET' && path === '/manifest.webmanifest') {
          return new Response(
            renderManifest({
              name: selfName,
              primary: ansiToHex(getTheme().colors.primary),
            }),
            { headers: { 'content-type': 'application/manifest+json' } },
          )
        }
        if (method === 'GET' && path === '/sw.js') {
          return new Response(renderServiceWorker({ name: selfName }), {
            headers: {
              'content-type': 'text/javascript',
              // The worker controls the whole origin, so it must not be served from a cache
              // that outlives a deploy.
              'cache-control': 'no-cache',
              'service-worker-allowed': '/',
            },
          })
        }

        if (method === 'GET' && path === '/push/key') {
          if (!deps.push) return err('push not configured', 503)
          return json({ public_key: deps.push.publicKey() })
        }

        if (method === 'POST' && path === '/push/subscribe') {
          if (!deps.push || !deps.pushStore) return err('push not configured', 503)
          const body = await readJson(req)
          const endpoint = body.endpoint
          if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint)) {
            return err('endpoint required (https)')
          }
          const keys = (body.keys ?? {}) as Record<string, string>
          deps.pushStore.subscribe({
            endpoint,
            p256dh: keys.p256dh,
            auth: keys.auth,
            vapidKey: deps.push.publicKey(),
          })
          return json({ ok: true })
        }

        if (method === 'DELETE' && path === '/push/subscribe') {
          if (!deps.pushStore) return err('push not configured', 503)
          const endpoint = (await readJson(req)).endpoint
          if (typeof endpoint !== 'string') return err('endpoint required')
          deps.pushStore.unsubscribe(endpoint)
          return json({ ok: true })
        }

        // Send a notification to this instance's own devices — how you find out whether the
        // whole chain works without waiting for an agent to genuinely need something.
        if (method === 'POST' && path === '/push/test') {
          if (!deps.push) return err('push not configured', 503)
          const delivered = await deps.push.notify('test from the console')
          return json({ ok: true, delivered })
        }

        // --- Chat ---
        if (method === 'POST' && path === '/chat') {
          const body = await readJson(req)
          const message = body.message
          if (typeof message !== 'string' || !message.trim()) {
            return err('message required')
          }
          const sessionId = (body.session_id as string | undefined) ?? 'api:default'
          const agent = agentFor(sessionId)
          // /learn works from every surface the same way: rewrite the input, run a normal
          // turn. The agent distills and saves the skill with its own tools.
          // Off with [tools] skill_manage: an instance serving strangers doesn't let them
          // rewrite its skills, and the text then reaches the model as an ordinary message.
          const skillsDir = deps.config?.tools.skillManage ? deps.config.skills.dirs[0] : undefined
          let toRun =
            skillsDir && (message === '/learn' || message.startsWith('/learn '))
              ? buildLearnPrompt(message.slice('/learn'.length), skillsDir)
              : message
          // Speaking into a thread that belongs to someone else — a peer conversation, or a
          // task's own session — has to say so, or the model attributes it to whoever normally
          // talks there. A human's own sessions (web:, cli:, api:) need no such framing.
          if (sessionId.startsWith('peer:') || sessionId.startsWith('task:')) {
            toRun = formatOperatorMessage(deps.config?.user?.name, toRun)
          }
          // Attached images: data: URLs only, capped at 4. A remote URL here would have the
          // agent's server fetching arbitrary addresses on behalf of whoever holds the token.
          const images = Array.isArray(body.images)
            ? (body.images as unknown[])
                .filter((u): u is string => typeof u === 'string' && u.startsWith('data:image/'))
                .slice(0, 4)
            : undefined
          // A per-request turn cap, for a multi-step job the configured default
          // (`conversation.max_turns`) would cut short. Absent: the run uses that default.
          // Clamped at CHAT_MAX_TURNS_LIMIT -- see there.
          let maxTurns: number | undefined
          if (body.max_turns !== undefined) {
            if (!Number.isInteger(body.max_turns) || (body.max_turns as number) < 1) {
              return err('max_turns must be a positive integer')
            }
            maxTurns = Math.min(body.max_turns as number, CHAT_MAX_TURNS_LIMIT)
          }
          const runOptions = {
            ...(images?.length && { images }),
            ...(maxTurns !== undefined && { maxTurns }),
          }

          // Streaming path: a local reasoning model spends most of a turn (measured ~96% on a
          // Qwen3.8 turn) emitting thinking before any answer exists, so a blocking request looks
          // hung for minutes. Server-Sent Events surface reasoning tokens, tool activity, and the
          // answer as they happen — the same live view the CLI gets. The JSON path below is
          // untouched for scripts and anything that doesn't ask to stream.
          if (body.stream === true) {
            // The run narrates itself on the session bus; this request subscribes once its
            // turn comes (inside the queued closure, so a run queued behind another on the same
            // session never relays the earlier run's events) and forwards every frame as-is.
            // `queued` is the request's own; everything else is the bus shape. The bus ends a
            // run with `run_end` or `error`; only an agent that never published (a stub, or
            // something other than Operator behind the factory) gets one synthesized here from
            // its return value, so the client always sees the run close.
            let unsubscribe: (() => void) | undefined
            let send: (frame: unknown) => void = () => {}
            let ended = false
            const { done, position } = enqueueRun(sessionId, () => {
              unsubscribe = subscribe(sessionId, (ev) => {
                if (ev.t === 'run_end' || ev.t === 'error') ended = true
                send(ev)
              })
              return agent.run(toRun, runOptions)
            })
            return sseResponse(async (emit) => {
              send = emit
              if (position > 0) send({ t: 'queued', v: position })
              try {
                const response = await done
                resumeParkedTask(sessionId, deps.taskStore, deps.taskRunner)
                if (!ended) {
                  send({
                    t: 'run_end',
                    v: {
                      content: response.content,
                      input_tokens: response.usage.input_tokens,
                      output_tokens: response.usage.output_tokens,
                      turns: response.turns,
                      duration_ms: 0,
                      aborted: response.aborted ?? false,
                      awaiting: response.awaitingInput ?? false,
                      ...(response.turnLimitReached && { turn_limit_reached: true }),
                    },
                  })
                }
              } catch (e) {
                if (!ended) send({ t: 'error', v: errorMessage(e) })
              } finally {
                unsubscribe?.()
              }
            })
          }

          const { done, position } = enqueueRun(sessionId, () => agent.run(toRun, runOptions))
          const response = await done
          resumeParkedTask(sessionId, deps.taskStore, deps.taskRunner)
          return json({
            content: response.content,
            session_id: sessionId,
            provider: response.provider,
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            turns: response.turns,
            // How many turns ran before this one got its slot; 0 means it ran immediately.
            queued_behind: position,
            // The cap ended the run: the reply is a forced summary, not the model's own stop.
            ...(response.turnLimitReached && { turn_limit_reached: true }),
          })
        }

        // --- OpenAI-compatible ----------------------------------------------
        // /v1 is the path every OpenAI client appends to, not a versioning scheme of ours.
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

        // --- Introspection -------------------------------------------------
        // What this process actually is. The console shows it because a chat window with no
        // identity is indistinguishable from any other instance's, and getting that wrong means
        // talking to the wrong agent without noticing.
        if (method === 'GET' && path === '/info') {
          const cfg = deps.config
          return json({
            name: selfName,
            api: { version: API_VERSION, features: apiFeatures(deps) },
            instance: cfg?.source.instance ?? null,
            persona: cfg?.source.persona ?? null,
            profile: cfg?.source.profile ?? null,
            theme: cfg?.theme ?? null,
            workspace: cfg?.workspace.path ?? null,
            model: cfg?.local.model ?? null,
            endpoint: cfg?.local.endpoint ?? null,
            contextLength: cfg?.local.contextLength ?? null,
            auxiliary: cfg?.local.auxiliary
              ? { model: cfg.local.auxiliary.model, endpoint: cfg.local.auxiliary.endpoint }
              : null,
            memory: Boolean(deps.memory),
            embeddings: cfg?.local.embeddings
              ? { model: cfg.local.embeddings.model, dimensions: cfg.local.embeddings.dimensions }
              : null,
            tools: cfg?.tools ?? null,
            codeAgent: cfg?.channels.codeAgent?.provider ?? null,
            thinking: cfg?.thinking.level ?? null,
            // Who supervises this instance when it gets stuck — a peer or a human on a channel.
            report: cfg?.report?.to ?? null,
            peers: cfg?.peers?.length ?? 0,
            // MCP tools never appear in `tools`; the server names tell a client (Stage's "tools
            // locked down" check) what else this instance can reach. Names only, never secrets.
            mcp: cfg?.mcp?.servers.map((s) => s.name) ?? [],
            permissions: cfg
              ? {
                  mode: cfg.permissionSupervisor.mode,
                  defaultAction: cfg.permissionSupervisor.defaultAction,
                }
              : null,
          })
        }

        // The composed system prompt -- IDENTITY, SOUL, AGENTS, USER and tool descriptions as the
        // model actually receives them. Reading it is the fastest way to understand why an agent
        // behaves the way it does, and it was previously only visible through the CLI.
        if (method === 'GET' && path === '/prompt') {
          const sessionId = url.searchParams.get('session_id') ?? 'api:default'
          const agent = agentFor(sessionId)
          const ctx = agent.getContext()
          return json({
            systemPrompt: ctx.systemPrompt,
            length: ctx.systemPrompt.length,
          })
        }

        // --- Peers (agent-to-agent, egirl-peer protocol — see docs/peers.md) ---
        if (method === 'GET' && path === '/peer/identity') {
          return json({
            service: 'egirl',
            protocol: PEER_PROTOCOL,
            name: selfName,
          })
        }

        // Who this instance can talk to, and whether they are actually answering. The peer list
        // is otherwise invisible from outside the config file: agent-to-agent traffic happens
        // without a human in it, so "who is out there and are they up" needs somewhere to be
        // looked at. Each peer is pinged on /peer/identity in parallel, with a short timeout —
        // this is a status view, not a reason to make the page hang on a dead host.
        // Read-only view of the self-improvement surface: skills with provenance and lint
        // state, the mutation ledger, and working-memory budget. Exists to watch the
        // autonomous learn loop from the console without touching it.
        // Query the trace store: full turns (with thinking), tool payloads, aux work.
        // GET /traces?session=&kind=&q=&limit=
        if (method === 'GET' && path === '/traces') {
          const store = traceStore()
          if (!store) return json({ traces: [], tracing: 'off' })
          const rows = store.query({
            session: url.searchParams.get('session') ?? undefined,
            kind: url.searchParams.get('kind') ?? undefined,
            q: url.searchParams.get('q') ?? undefined,
            limit: Number(url.searchParams.get('limit') ?? 50),
          })
          return json({
            traces: rows.map((r) => ({
              id: String(r.id),
              ts: r.ts,
              session: r.session,
              kind: r.kind,
              name: r.name,
              success: r.success === null ? null : r.success === 1,
              tokens_in: r.tokens_in,
              tokens_out: r.tokens_out,
              duration_ms: r.duration_ms,
              payload: r.payload ? JSON.parse(r.payload) : null,
            })),
          })
        }

        if (method === 'GET' && path === '/growth') {
          const cfg = deps.config
          if (!cfg) return err('config unavailable', 500)
          const dirs = cfg.skills?.dirs ?? []
          const loaded = await loadSkillsFromDirectories(dirs)
          const skills = loaded.map((s) => {
            const findings = lintSkill(s)
            const meta = s.metadata as { egirl?: { origin?: string } }
            return {
              name: s.name,
              description: s.description,
              origin: meta.egirl?.origin ?? 'user',
              lint_warnings: findings.filter((f) => f.level === 'warning').length,
              lint_errors: findings.filter((f) => f.level === 'error').length,
            }
          })
          const ledger = readLedger(join(cfg.workspace.path, '.skill-ledger'))
            .slice(-30)
            .reverse()
            .map((e) => ({
              ts: Date.parse(e.ts),
              actor: e.actor,
              tool: e.tool,
              path: e.path,
              kind: e.before === null ? 'created' : e.after === null ? 'archived' : 'modified',
            }))
          let workingMemory = { chars: 0, budget: WORKING_MEMORY_MAX_CHARS, entries: 0 }
          try {
            const raw = readFileSync(join(cfg.workspace.path, 'MEMORY.md'), 'utf8')
            const entries = raw.split('\n').filter((l) => l.trim().length > 0)
            workingMemory = {
              chars: entries.join('\n').length,
              budget: WORKING_MEMORY_MAX_CHARS,
              entries: entries.length,
            }
          } catch {}
          return json({ skills, ledger, working_memory: workingMemory })
        }

        if (method === 'GET' && path === '/peers') {
          const peers = deps.config?.peers ?? []
          const probed = await Promise.all(
            peers.map(async (p) => {
              const controller = new AbortController()
              const timer = setTimeout(() => controller.abort(), 2500)
              try {
                const res = await fetch(`${p.url}/peer/identity`, {
                  signal: controller.signal,
                  headers: p.token ? { authorization: `Bearer ${p.token}` } : {},
                })
                const body = res.ok ? ((await res.json()) as Record<string, unknown>) : null
                return {
                  name: p.name,
                  url: p.url,
                  discovered: p.discovered ?? false,
                  has_token: Boolean(p.token),
                  reachable: res.ok,
                  // What it calls itself, which is not necessarily what we call it — a mismatch
                  // means the address is pointing somewhere unexpected.
                  remote_name: (body?.name as string) ?? null,
                  protocol: (body?.protocol as string) ?? null,
                  error: res.ok ? null : `HTTP ${res.status}`,
                }
              } catch (e) {
                return {
                  name: p.name,
                  url: p.url,
                  discovered: p.discovered ?? false,
                  has_token: Boolean(p.token),
                  reachable: false,
                  remote_name: null,
                  protocol: null,
                  error: errorMessage(e),
                }
              } finally {
                clearTimeout(timer)
              }
            }),
          )
          return json({ self: selfName, peers: probed })
        }

        if (method === 'POST' && path === '/peer/message') {
          const body = await readJson(req)
          const from = body.from
          const message = body.message
          if (typeof from !== 'string' || !from.trim()) return err('from required')
          if (typeof message !== 'string' || !message.trim()) return err('message required')
          const protocol = body.protocol
          if (typeof protocol === 'string' && !protocol.startsWith('egirl-peer/')) {
            return err(`unsupported protocol "${protocol}" (this instance speaks ${PEER_PROTOCOL})`)
          }
          // Fast path: if a run is already in flight, answering this message means running the
          // agent, which serializes behind that run — a turn that can take minutes on a large
          // model. The caller's peer timeout fires long before, so it waits out a whole turn
          // only to give up. Instead, reply immediately that we are busy. The caller gets a
          // definite answer at once, and the current work is not interrupted. The exchange is
          // NOT persisted (nothing was said), so a later retry starts clean.
          if (instanceBusy()) {
            return json({
              protocol: PEER_PROTOCOL,
              from: selfName,
              busy: true,
              content: `${deps.selfName ?? 'this agent'} is mid-task and can't respond right now — retry shortly.`,
              session_id: peerSessionId(from),
            })
          }
          const sessionId = peerSessionId(from)
          const agent = agentFor(sessionId)
          const response = await enqueueRun(sessionId, () =>
            agent.run(formatInboundPeerMessage(from, message)),
          ).done
          return json({
            protocol: PEER_PROTOCOL,
            from: selfName,
            content: response.content,
            session_id: sessionId,
            turns: response.turns,
          })
        }

        // --- Sessions ---
        // Every conversation from every channel, newest first -- the CLI session started on the
        // train shows up here so the browser at work can pick it up. The store is the source of
        // truth; the session bus layers on what is running right now.
        if (method === 'GET' && path === '/sessions') {
          const page = readPageParams(url)
          if (!page.ok) return err(page.error)
          const persisted = deps.conversationStore?.listSessions() ?? []
          const seen = new Set(persisted.map((s) => s.id))
          const sessions: SessionRow[] = persisted.map((s) => ({
            id: s.id,
            channel: s.channel,
            message_count: s.messageCount,
            last_active_at: s.lastActiveAt,
            busy: isRunning(s.id),
          }))
          // In-memory agents the store has not persisted (persistence off, or nothing said yet),
          // then runs the bus knows about that neither holds -- a task mid-flight, which has no
          // agent in this map and nothing in the store until its first turn lands.
          for (const id of deps.agents.keys()) {
            if (seen.has(id)) continue
            seen.add(id)
            sessions.push({
              id,
              channel: id.split(':')[0] ?? 'api',
              message_count: deps.agents.get(id)?.getContext().messages.length ?? 0,
              last_active_at: null,
              busy: isRunning(id),
            })
          }
          for (const id of runningSessions()) {
            if (seen.has(id)) continue
            sessions.push({
              id,
              channel: id.split(':')[0] ?? 'api',
              message_count: runningLoop(id)?.getContext().messages.length ?? 0,
              last_active_at: null,
              busy: true,
            })
          }
          // Most recently active first; sessions never persisted (no last_active_at) last.
          const { items, nextCursor } = pageOf(
            sessions,
            (s) => ({ t: s.last_active_at ?? 0, id: s.id }),
            page.params,
            'desc',
          )
          return json({ sessions: items, next_cursor: nextCursor })
        }

        // Watch a session that is already running -- the spectator's half of the live view. A
        // run started by a task, a peer, or another browser narrates on the session bus exactly
        // as a /chat stream does, so the console can attach to it mid-flight. Ends with the
        // run: `run_end` or `error` from the bus, or `idle` at once if nothing is running.
        // `follow=1` keeps it open across runs; Last-Event-ID (or `last_event_id`, since
        // EventSource can't set a header on its first connect) replays what a dropped client
        // missed, or sends `gap` when the buffer no longer has it.
        {
          const m = method === 'GET' && path.match(/^\/sessions\/(.+)\/events$/)
          if (m) {
            const follow = ['1', 'true'].includes(url.searchParams.get('follow') ?? '')
            // SSE ids only for a client that asked to resume: the default bytes stay pre-ids.
            const withIds =
              follow || req.headers.has('last-event-id') || url.searchParams.has('last_event_id')
            return sessionEventsResponse(decodeURIComponent(m[1] as string), {
              follow,
              withIds,
              lastEventId:
                req.headers.get('last-event-id') ||
                url.searchParams.get('last_event_id') ||
                undefined,
              keepaliveMs: follow
                ? (config.followKeepaliveMs ?? FOLLOW_KEEPALIVE_MS)
                : EVENTS_KEEPALIVE_MS,
              signal: req.signal,
            })
          }
        }

        // How full the window is, the same numbers /context prints in the CLI. For an agent that
        // degrades well before it hits its limit, this is the number worth watching -- and it was
        // previously only visible from a terminal attached to the process.
        {
          const m = method === 'GET' && path.match(/^\/sessions\/(.+)\/context$/)
          if (m) {
            const sessionId = decodeURIComponent(m[1] as string)
            const agent = agentFor(sessionId)
            const s = await agent.contextStatus()
            return json({
              session_id: s.sessionId,
              utilization: s.utilization,
              context_length: s.contextLength,
              system_prompt_tokens: s.systemPromptTokens,
              message_count: s.messageCount,
              message_tokens: s.messageTokens,
              has_summary: s.hasSummary,
              summary_tokens: s.summaryTokens,
              available: s.available,
              last_prompt_tokens: s.lastPromptTokens ?? null,
              thinking: thinkingOverride(agent),
            })
          }
        }

        if (method === 'GET' && path.startsWith('/sessions/')) {
          const sessionId = decodeURIComponent(path.slice('/sessions/'.length))
          // Hydrate from disk for sessions the store knows -- opening a CLI conversation in
          // the browser must load its history, not 404 because this server never touched it.
          // Unknown ids still 404: a GET that conjures sessions out of typos would make the
          // list fill with ghosts.
          // Live run first, then disk, then this server's own cache. The loop that is running
          // the session holds the only context that includes the turn in progress; the store
          // has everything persisted by anyone (a task writing through its own agent, which the
          // cached copy in `agents` never sees); the cache is the last resort for a session
          // nothing has persisted yet.
          const live = runningLoop(sessionId)
          if (live) return json(sessionView(live.getContext(), true))
          const stored = deps.conversationStore?.listSessions().some((s) => s.id === sessionId)
          if (stored && deps.conversationStore) {
            const messages = deps.conversationStore.loadMessages(sessionId)
            return json({
              session_id: sessionId,
              message_count: messages.length,
              has_summary: !!deps.conversationStore.loadSummary(sessionId),
              busy: isRunning(sessionId),
              messages: messages.map((m) => ({
                role: m.role,
                content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
              })),
            })
          }
          // Not on disk: an in-memory-only session (persistence off, or nothing said yet).
          const agent = deps.agents.get(sessionId)
          if (!agent) return err('session not found', 404)
          return json(sessionView(agent.getContext(), false))
        }

        // Reach into a running loop: abort it, or inject an operator message it will see at
        // the next turn boundary. This is the background-run version of pressing esc in the
        // TTY — the piece that makes "the human can always stop the loop" true for unattended
        // runs. The bus knows which loop is running a session, whoever started it -- a task,
        // a peer, a chat -- so there is one lookup and no special case per origin.
        {
          const m = method === 'POST' && path.match(/^\/sessions\/(.+)\/interrupt$/)
          if (m) {
            const sessionId = decodeURIComponent(m[1] as string)
            const body = await readJson(req)
            const action = body.action
            if (action !== 'abort' && action !== 'inject') {
              return err("action must be 'abort' or 'inject'")
            }
            const message = body.message
            if (action === 'inject' && (typeof message !== 'string' || !message.trim())) {
              return err('message required for inject')
            }
            const live = runningLoop(sessionId)
            const delivered = live
              ? action === 'abort'
                ? live.interrupt()
                : live.inject(message as string)
              : false
            // delivered=false means nothing was running — for inject, the caller should send
            // a normal chat message instead.
            return json({ ok: true, delivered })
          }
        }

        {
          const m = method === 'POST' && path.match(/^\/sessions\/(.+)\/compact$/)
          if (m) {
            const sessionId = decodeURIComponent(m[1] as string)
            const agent = agentFor(sessionId)
            if (!agent.compactNow)
              return err("this operator's harness owns its context window", 409)
            const r = await agent.compactNow()
            return json({
              ok: true,
              messages_before: r.messagesBefore,
              messages_after: r.messagesAfter,
              dropped: r.messagesBefore - r.messagesAfter,
            })
          }
        }

        // Per-session thinking level, the same setting /think changes from a terminal or a
        // room. Scoped to the session rather than mutating the shared config: turning thinking
        // down for a quick answer in one conversation should not reconfigure every channel.
        {
          const m = method === 'POST' && path.match(/^\/sessions\/(.+)\/thinking$/)
          if (m) {
            const sessionId = decodeURIComponent(m[1] as string)
            const level = (await readJson(req)).level
            const agent = agentFor(sessionId)
            if (level === 'default' || level === null) {
              agent.setThinking(undefined)
              return json({ ok: true, level: null })
            }
            if (typeof level !== 'string' || !isThinkingLevel(level)) {
              return err(`level must be one of ${THINKING_LEVELS.join(', ')}, or "default"`)
            }
            agent.setThinking(level)
            return json({ ok: true, level })
          }
        }

        if (method === 'DELETE' && path.startsWith('/sessions/')) {
          const sessionId = decodeURIComponent(path.slice('/sessions/'.length))
          const agent = deps.agents.get(sessionId)
          if (agent) {
            agent.resetSession()
            deps.agents.delete(sessionId)
          }
          // The store too: after a restart nothing is cached, and a session left on disk is
          // reloaded by the next turn as if it had never been forgotten.
          const stored = deps.conversationStore?.deleteSession(sessionId) ?? false
          forgetSessionEvents(sessionId)
          return json({ ok: true, deleted: !!agent || stored })
        }

        // --- Memory ---
        if (method === 'GET' && path === '/memory') {
          if (!deps.memory) return err('memory disabled', 503)
          const q = url.searchParams.get('q') ?? ''
          if (!q) return err('q required')
          const page = readPageParams(url, 10)
          if (!page.ok) return err(page.error)
          // A ranked search, so the key is (score, key): every page cuts the same best
          // MAX_PAGE_LIMIT matches, best first.
          let nextCursor: string | null = null
          const results = await deps.memory.searchPage(q, MAX_PAGE_LIMIT, (ranked) => {
            const p = pageOf(ranked, (r) => ({ t: r.score, id: r.memory.key }), page.params, 'desc')
            nextCursor = p.nextCursor
            return p.items
          })
          return json({
            results: results.map((r) => ({
              key: r.memory.key,
              value: r.memory.value,
              category: r.memory.category,
              score: r.score,
              created_at: r.memory.createdAt,
            })),
            next_cursor: nextCursor,
          })
        }

        if (method === 'POST' && path === '/memory') {
          if (!deps.memory) return err('memory disabled', 503)
          const body = await readJson(req)
          const key = body.key
          const value = body.value
          if (typeof key !== 'string' || typeof value !== 'string') {
            return err('key and value required')
          }
          const category = (body.category as MemoryCategory | undefined) ?? 'general'
          await deps.memory.set(key, value, { category, source: 'manual' })
          return json({ ok: true, key })
        }

        if (method === 'DELETE' && path.startsWith('/memory/')) {
          if (!deps.memory) return err('memory disabled', 503)
          const key = decodeURIComponent(path.slice('/memory/'.length))
          const deleted = deps.memory.delete(key)
          return json({ ok: deleted })
        }

        // --- Tasks ---
        if (method === 'GET' && path === '/tasks') {
          if (!deps.taskStore) return err('tasks disabled', 503)
          const page = readPageParams(url)
          if (!page.ok) return err(page.error)
          const status = url.searchParams.get('status') as Task['status'] | null
          const { items: tasks, nextCursor } = pageOf(
            deps.taskStore.list(status ? { status } : undefined),
            (t) => ({ t: t.createdAt, id: t.id }),
            page.params,
            'desc',
          )
          // `running` is the live executing-now signal the stored status can't carry: a task is
          // 'active' whether it's idle-between-schedules or mid-run. The console needs the
          // difference to show a pulse and offer "stop" only when there's something to stop.
          const running = new Set(deps.taskRunner?.getRunningTaskIds() ?? [])
          return json({
            tasks: tasks.map((t) => ({
              ...(taskToJson(t) as Record<string, JSONValue>),
              running: running.has(t.id),
            })),
            next_cursor: nextCursor,
          })
        }

        if (method === 'POST' && path === '/tasks') {
          if (!deps.taskStore || !deps.taskRunner) {
            return err(`tasks disabled: ${deps.taskOffReason ?? 'no task runner'}`, 503)
          }
          const body = await readJson(req)
          if (typeof body.name !== 'string' || typeof body.prompt !== 'string') {
            return err('name and prompt required')
          }
          // Files the run must leave behind, checked on disk after it (src/tasks/deliverables.ts).
          const deliverables = body.deliverables
          if (
            deliverables !== undefined &&
            (!Array.isArray(deliverables) ||
              !deliverables.every((d) => typeof d === 'string' && d.trim() !== ''))
          ) {
            return err('deliverables must be an array of non-empty paths')
          }
          const task = deps.taskStore.create({
            name: body.name,
            description: (body.description as string) ?? body.name,
            prompt: body.prompt,
            kind: ((body.kind as string) ?? 'oneshot') as Task['kind'],
            intervalMs: body.interval_ms as number | undefined,
            cronExpression: body.cron as string | undefined,
            maxTurns: body.max_turns as number | undefined,
            unbounded: body.unbounded === true,
            persistConversation: body.persist_conversation === true,
            ...(deliverables !== undefined && { deliverables: deliverables as string[] }),
            notify: 'always',
            channel: 'api',
            channelTarget: (body.session_id as string) ?? 'api:default',
            createdBy: 'user',
          })
          deps.taskRunner.activateTask(task.id)
          return json(taskToJson(task))
        }

        // Per-task routes: detail with run history, lifecycle (the same operations the task_*
        // tools give the agent, for the human -- retiring a task used to mean editing tasks.db
        // by hand) and run-now.
        const taskRoute = path.match(/^\/tasks\/([^/]+)(?:\/(history|pause|resume|run))?$/)
        const taskAction = taskRoute ? `${method} ${taskRoute[2] ?? ''}`.trim() : ''
        if (taskRoute && taskAction === 'POST run') {
          if (!deps.taskRunner) {
            return err(`tasks disabled: ${deps.taskOffReason ?? 'no task runner'}`, 503)
          }
          if (deps.taskRunner.getRunningTaskIds().includes(taskRoute[1] as string)) {
            return err('task is already running', 409)
          }
          const run = await deps.taskRunner.runNow(taskRoute[1] as string)
          if (!run) return err('task not found', 404)
          return json({
            status: run.status,
            result: run.result ?? null,
            error: run.error ?? null,
          })
        }
        if (
          taskRoute &&
          ['GET history', 'POST pause', 'POST resume', 'DELETE'].includes(taskAction)
        ) {
          if (!deps.taskStore) return err('tasks disabled', 503)
          const id = taskRoute[1] as string
          const task = deps.taskStore.get(id)
          if (!task) return err('task not found', 404)

          if (taskAction === 'GET history') {
            const page = readPageParams(url, 8)
            if (!page.ok) return err(page.error)
            const { limit, after } = page.params
            const { items: runs, nextCursor } = finishPage(
              deps.taskStore.getRunsBefore(id, limit + 1, after),
              limit,
              (r) => ({ t: r.startedAt, id: r.id }),
            )
            const running = new Set(deps.taskRunner?.getRunningTaskIds() ?? [])
            return json({
              task: {
                ...(taskToJson(task) as Record<string, JSONValue>),
                running: running.has(task.id),
              },
              runs: runs.map((r) => ({
                id: r.id,
                status: r.status,
                started_at: r.startedAt,
                completed_at: r.completedAt ?? null,
                result: r.result ?? null,
                error: r.error ?? null,
                error_kind: r.errorKind ?? null,
                tokens_used: r.tokensUsed,
              })),
              next_cursor: nextCursor,
            })
          }
          if (taskAction === 'POST pause') {
            deps.taskStore.update(id, { status: 'paused' }, 'paused via API')
            return json({ ok: true, id, status: 'paused' })
          }
          if (taskAction === 'POST resume') {
            deps.taskStore.update(
              id,
              { status: 'active', consecutiveFailures: 0, lastErrorKind: undefined },
              'resumed via API',
            )
            deps.taskRunner?.activateTask(id)
            return json({ ok: true, id, status: 'active' })
          }
          // DELETE: a running instance is aborted first so the delete doesn't leave an orphaned
          // run writing results for a task that no longer exists.
          const aborted = deps.taskRunner?.abortTask(id) ?? false
          deps.taskStore.delete(id)
          return json({ ok: true, id, aborted_running: aborted })
        }

        return err('not found', 404)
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
