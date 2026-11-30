/**
 * Keyset pagination for the HTTP API's list routes (docs/api.md#pagination).
 *
 * A page ends at the sort key of its last item, `(t, id)`: a timestamp (or, for a ranked
 * search, a score) and the item's id as the tie-break. The next page is everything strictly
 * past that key in the route's order, so an item added while a client walks the list never
 * shifts the items still to come, the way an offset would. The cursor is that key, encoded;
 * clients treat it as opaque.
 */

export const DEFAULT_PAGE_LIMIT = 100
export const MAX_PAGE_LIMIT = 500

export interface PageKey {
  t: number
  id: string
}

export interface PageParams {
  limit: number
  /** The key the previous page ended on; absent for the first page. */
  after?: PageKey
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export type PageOrder = 'asc' | 'desc'

export type PageParamsResult = { ok: true; params: PageParams } | { ok: false; error: string }

export function encodeCursor(key: PageKey): string {
  return Buffer.from(JSON.stringify([key.t, key.id])).toString('base64url')
}

function decodeCursor(cursor: string): PageKey | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined
    const [t, id] = parsed as unknown[]
    if (typeof t !== 'number' || !Number.isFinite(t) || typeof id !== 'string') return undefined
    return { t, id }
  } catch {
    return undefined
  }
}

/**
 * `limit` and `cursor` from the query string. A limit out of range is clamped to 1..500; one
 * that is not a number, or a cursor that doesn't decode, is an error the route answers with 400.
 */
export function readPageParams(url: URL, defaultLimit = DEFAULT_PAGE_LIMIT): PageParamsResult {
  const rawLimit = url.searchParams.get('limit')
  let limit = defaultLimit
  if (rawLimit !== null) {
    const n = Number(rawLimit)
    if (rawLimit.trim() === '' || !Number.isFinite(n)) {
      return { ok: false, error: 'limit must be a number' }
    }
    limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(n)))
  }
  const rawCursor = url.searchParams.get('cursor')
  if (rawCursor === null || rawCursor === '') return { ok: true, params: { limit } }
  const after = decodeCursor(rawCursor)
  if (!after) return { ok: false, error: 'invalid cursor' }
  return { ok: true, params: { limit, after } }
}

/** Order on (t, id); `desc` reverses both. */
export function compareKeys(a: PageKey, b: PageKey, order: PageOrder): number {
  const c = a.t !== b.t ? a.t - b.t : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  return order === 'asc' ? c : -c
}

/**
 * Close a page from rows already in order and already past the cursor, fetched one past the
 * limit: the extra row only says whether there is a next page.
 */
export function finishPage<T>(rows: T[], limit: number, keyOf: (item: T) => PageKey): Page<T> {
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeCursor(keyOf(last)) : null,
  }
}

/** One page of an in-memory list: sort on (t, id), skip to past the cursor, take `limit`. */
export function pageOf<T>(
  all: T[],
  keyOf: (item: T) => PageKey,
  params: PageParams,
  order: PageOrder,
): Page<T> {
  const { after } = params
  const rows = all
    .filter((item) => !after || compareKeys(keyOf(item), after, order) > 0)
    .sort((a, b) => compareKeys(keyOf(a), keyOf(b), order))
  return finishPage(rows, params.limit, keyOf)
}
