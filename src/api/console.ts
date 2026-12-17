import { getBuild } from '../build'
import { pageOf, readPageParams } from '../pagination'
import { authRequired, scopeMayAllowPermission } from '../pairing/auth'
import { formatOperatorMessage } from '../peers/protocol'
import { renderManifest, renderServiceWorker } from '../push/assets'
import {
  consoleAskEntry,
  parsePermissionReply,
  TASK_ASK_PREFIX,
  taskAskEntry,
} from '../report/asks-view'
import { resumeParkedTask } from '../tasks/resume'
import { getTheme } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { VERSION } from '../version'
import { ansiToHex, renderChatPage } from '../web-ui'
import { type ApiContext, err, json, readJson } from './http'

/**
 * Answer a parked task from /asks: the reply runs on the task's session, as POST /chat would,
 * and the task resumes from it. Not awaited: the answer is delivered once the run is queued.
 */
function replyToTask(askId: string, body: Record<string, unknown>, ctx: ApiContext): Response {
  const { deps, agentFor, enqueueRun } = ctx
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

/** Root page/status, console escalations (`/asks`), and PWA/Web Push endpoints. */
export async function handleConsoleRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
  scope?: string,
): Promise<Response | undefined> {
  const { config, deps, selfName } = ctx
  const method = req.method
  const path = url.pathname

  if (method === 'GET' && path === '/') {
    if ((req.headers.get('accept') ?? '').includes('text/html')) {
      const nonce = crypto.randomUUID()
      const csp = [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        "style-src 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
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
          hasToken: authRequired(config.bearerToken, deps.devices),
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

  // --- Escalations waiting on a human ----------------------------------
  if (method === 'GET' && path === '/asks') {
    const page = readPageParams(url)
    if (!page.ok) return err(page.error)
    if (!deps.consoleInbox) return json({ asks: [], next_cursor: null })
    deps.consoleInbox.prune(60 * 60 * 1000)
    const entries = [
      ...deps.consoleInbox.list().map((a) => consoleAskEntry(a, selfName)),
      ...(deps.taskStore?.list({ status: 'awaiting' }) ?? []).map((t) =>
        taskAskEntry(t, selfName, deps.conversationStore?.loadMessages(`task:${t.id}`)),
      ),
    ].sort((a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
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
      if (id.startsWith(TASK_ASK_PREFIX)) return replyToTask(id, await readJson(req), ctx)
      const ask = deps.consoleInbox.get(id)
      if (!ask) return err('ask not found (it may have timed out)', 404)
      const reply = (await readJson(req)).reply
      if (typeof reply !== 'string' || !reply.trim()) return err('reply required')
      if (ask.kind === 'permission') {
        const answer = parsePermissionReply(reply)
        if (!answer) return err('reply must be "allow" or "deny"')
        if (answer === 'allow' && !scopeMayAllowPermission(scope)) {
          return err(
            "allowing a code agent's action needs an admin device; a chat device can deny",
            403,
          )
        }
        return json({ ok: true, delivered: deps.consoleInbox.answerPermission(id, answer) })
      }
      const delivered = deps.replyBroker.tryDeliver('console', ask.target, reply)
      deps.consoleInbox.resolve(id)
      return json({ ok: true, delivered })
    }
  }

  // --- Web Push --------------------------------------------------------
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

  if (method === 'POST' && path === '/push/test') {
    if (!deps.push) return err('push not configured', 503)
    const delivered = await deps.push.notify('test from the console')
    return json({ ok: true, delivered })
  }

  return undefined
}
