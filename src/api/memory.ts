import type { MemoryCategory } from '../memory'
import { MAX_PAGE_LIMIT, pageOf, readPageParams } from '../pagination'
import { type ApiContext, err, json, readJson } from './http'

export async function handleMemoryRoutes(
  req: Request,
  url: URL,
  ctx: ApiContext,
): Promise<Response | undefined> {
  const { deps } = ctx
  const method = req.method
  const path = url.pathname

  if (method === 'GET' && path === '/memory') {
    if (!deps.memory) return err('memory disabled', 503)
    const q = url.searchParams.get('q') ?? ''
    if (!q) return err('q required')
    const page = readPageParams(url, 10)
    if (!page.ok) return err(page.error)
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

  return undefined
}
