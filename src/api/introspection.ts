import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBuild } from '../build'
import { formatInboundPeerMessage, PEER_PROTOCOL, peerSessionId } from '../peers/protocol'
import { readLedger } from '../skills/ledger'
import { lintSkill } from '../skills/linter'
import { loadSkillsFromDirectories } from '../skills/loader'
import { WORKING_MEMORY_MAX_CHARS } from '../tools/builtin/working-memory'
import { traceStore } from '../tracking/traces'
import { errorMessage } from '../util/errors'
import { type APIDeps, type ApiContext, err, json, readJson } from './http'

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
    ...(deps.halt ? ['halt', 'drain'] : []),
  ]
}

/** Introspection (`/info`, `/prompt`, `/traces`, `/growth`) and peer protocol routes. */
export async function handleIntrospectionRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { deps, selfName, agentFor, enqueueRun, instanceBusy } = ctx
  const method = req.method
  const path = url.pathname

  if (method === 'GET' && path === '/info') {
    const cfg = deps.config
    const build = await getBuild()
    return json({
      name: selfName,
      api: { version: API_VERSION, features: apiFeatures(deps) },
      // The build this process runs, resolved at startup, so a fleet view can see who is stale.
      version: {
        release: build.version,
        commit: build.commit ?? null,
        started_at: Math.round(performance.timeOrigin),
      },
      instance: cfg?.source.instance ?? null,
      persona: cfg?.source.persona ?? null,
      profile: cfg?.source.profile ?? null,
      theme: cfg?.theme ?? null,
      workspace: cfg?.workspace.path ?? null,
      model: cfg?.local.model ?? null,
      endpoint: cfg?.local.endpoint ?? null,
      contextLength: cfg?.local.contextLength ?? null,
      context_managed_by:
        cfg?.operator && cfg.operator.provider !== 'local' ? cfg.operator.provider : null,
      auxiliary: cfg?.local.auxiliary
        ? { model: cfg.local.auxiliary.model, endpoint: cfg.local.auxiliary.endpoint }
        : null,
      memory: Boolean(deps.memory),
      embeddings:
        cfg?.local.embeddings && cfg.memory?.enabled !== false
          ? { model: cfg.local.embeddings.model, dimensions: cfg.local.embeddings.dimensions }
          : null,
      tools: cfg?.tools ?? null,
      codeAgent: cfg?.channels.codeAgent?.provider ?? null,
      thinking: cfg?.thinking.level ?? null,
      report: cfg?.report?.to ?? null,
      peers: cfg?.peers?.length ?? 0,
      mcp: cfg?.mcp?.servers.map((s) => s.name) ?? [],
      permissions: cfg
        ? {
            mode: cfg.permissionSupervisor.mode,
            defaultAction: cfg.permissionSupervisor.defaultAction,
          }
        : null,
    })
  }

  if (method === 'GET' && path === '/prompt') {
    const sessionId = url.searchParams.get('session_id') ?? 'api:default'
    const agent = agentFor(sessionId)
    const agentCtx = agent.getContext()
    return json({
      systemPrompt: agentCtx.systemPrompt,
      length: agentCtx.systemPrompt.length,
    })
  }

  if (method === 'GET' && path === '/peer/identity') {
    return json({
      service: 'egirl',
      protocol: PEER_PROTOCOL,
      name: selfName,
    })
  }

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

  return undefined
}
