import type { AgentContext } from '../agent/context'
import {
  currentEventId,
  eventsSince,
  forgetSessionEvents,
  isRunning,
  runningLoop,
  runningSessions,
  type SessionEvent,
  subscribe,
} from '../agent/session-events'
import { stripTurnStamp } from '../agent/turn-stamp'
import type { Operator } from '../operator/types'
import { pageOf, readPageParams } from '../pagination'
import type { ChatMessage, ThinkingConfig } from '../providers/types'
import { isThinkingLevel, THINKING_LEVELS } from '../session/commands'
import { type ApiContext, err, type JSONValue, json, readJson } from './http'

/** How long a `?follow=1` events stream may be quiet before it sends `: keepalive`. */
export const FOLLOW_KEEPALIVE_MS = 15_000
/** The same for a one-run events stream: the /chat stream's interval (src/sse.ts). */
const EVENTS_KEEPALIVE_MS = 4000

interface SessionRow {
  [k: string]: JSONValue
  id: string
  channel: string
  message_count: number
  last_active_at: number | null
  busy: boolean
}

/** The session's own thinking level, or null when it follows config. */
function thinkingOverride(agent: Operator): ThinkingConfig['level'] | null {
  const t = agent.getThinking()
  return t.source === 'session' ? t.level : null
}

/**
 * A message as a client reads it: the text the user typed, without the arrival stamp the model
 * sees (src/agent/turn-stamp.ts). Non-string content is a JSON string, as it always was.
 */
function clientMessage(m: ChatMessage): { role: string; content: string } {
  if (m.role !== 'user') {
    return {
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    }
  }
  if (typeof m.content === 'string') return { role: m.role, content: stripTurnStamp(m.content) }
  const parts = m.content.map((p) =>
    p.type === 'text' ? { ...p, text: stripTurnStamp(p.text) } : p,
  )
  return { role: m.role, content: JSON.stringify(parts) }
}

function sessionView(ctx: AgentContext, busy: boolean): JSONValue {
  return {
    session_id: ctx.sessionId,
    message_count: ctx.messages.length,
    has_summary: !!ctx.conversationSummary,
    busy,
    messages: ctx.messages.map(clientMessage),
  }
}

/**
 * GET /sessions/:id/events. Its own writer rather than sseResponse, because its frames can carry
 * SSE `id:` lines (the session bus's resume ids) and a follow stream has its own keepalive.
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

export async function handleSessionRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { config, deps, agentFor } = ctx
  const method = req.method
  const path = url.pathname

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
    const { items, nextCursor } = pageOf(
      sessions,
      (s) => ({ t: s.last_active_at ?? 0, id: s.id }),
      page.params,
      'desc',
    )
    return json({ sessions: items, next_cursor: nextCursor })
  }

  {
    const m = method === 'GET' && path.match(/^\/sessions\/(.+)\/events$/)
    if (m) {
      const follow = ['1', 'true'].includes(url.searchParams.get('follow') ?? '')
      const withIds =
        follow || req.headers.has('last-event-id') || url.searchParams.has('last_event_id')
      return sessionEventsResponse(decodeURIComponent(m[1] as string), {
        follow,
        withIds,
        lastEventId:
          req.headers.get('last-event-id') || url.searchParams.get('last_event_id') || undefined,
        keepaliveMs: follow
          ? (config.followKeepaliveMs ?? FOLLOW_KEEPALIVE_MS)
          : EVENTS_KEEPALIVE_MS,
        signal: req.signal,
      })
    }
  }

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
        context_managed_by: s.managedBy ?? null,
        thinking: thinkingOverride(agent),
      })
    }
  }

  if (method === 'GET' && path.startsWith('/sessions/')) {
    const sessionId = decodeURIComponent(path.slice('/sessions/'.length))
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
        messages: messages.map(clientMessage),
      })
    }
    const agent = deps.agents.get(sessionId)
    if (!agent) return err('session not found', 404)
    return json(sessionView(agent.getContext(), false))
  }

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
      return json({ ok: true, delivered })
    }
  }

  {
    const m = method === 'POST' && path.match(/^\/sessions\/(.+)\/compact$/)
    if (m) {
      const sessionId = decodeURIComponent(m[1] as string)
      const agent = agentFor(sessionId)
      if (!agent.compactNow) return err("this operator's harness owns its context window", 409)
      const r = await agent.compactNow()
      return json({
        ok: true,
        messages_before: r.messagesBefore,
        messages_after: r.messagesAfter,
        dropped: r.messagesBefore - r.messagesAfter,
      })
    }
  }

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
    const stored = deps.conversationStore?.deleteSession(sessionId) ?? false
    forgetSessionEvents(sessionId)
    return json({ ok: true, deleted: !!agent || stored })
  }

  return undefined
}
