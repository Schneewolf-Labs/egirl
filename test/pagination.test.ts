import { describe, expect, test } from 'bun:test'
import { encodeCursor, finishPage, type PageKey, pageOf, readPageParams } from '../src/pagination'

const params = (q: string, defaultLimit?: number) =>
  readPageParams(new URL(`http://x/list?${q}`), defaultLimit)

interface Item {
  at: number
  id: string
}
const key = (i: Item): PageKey => ({ t: i.at, id: i.id })

describe('readPageParams', () => {
  test('limit defaults to 100, or the route default', () => {
    expect(params('')).toEqual({ ok: true, params: { limit: 100 } })
    expect(params('', 8)).toEqual({ ok: true, params: { limit: 8 } })
  })

  test('limit out of range is clamped to 1..500', () => {
    expect(params('limit=9999')).toEqual({ ok: true, params: { limit: 500 } })
    expect(params('limit=0')).toEqual({ ok: true, params: { limit: 1 } })
    expect(params('limit=-3')).toEqual({ ok: true, params: { limit: 1 } })
    expect(params('limit=2.7')).toEqual({ ok: true, params: { limit: 2 } })
  })

  test('a non-numeric limit is an error', () => {
    expect(params('limit=lots').ok).toBe(false)
    expect(params('limit=').ok).toBe(false)
  })

  test('a cursor round-trips; a malformed one is an error', () => {
    const cursor = encodeCursor({ t: 5, id: 'a' })
    expect(params(`cursor=${cursor}`)).toEqual({
      ok: true,
      params: { limit: 100, after: { t: 5, id: 'a' } },
    })
    expect(params('cursor=nope').ok).toBe(false)
    const wrongShape = Buffer.from('{"t":1}').toString('base64url')
    expect(params(`cursor=${wrongShape}`).ok).toBe(false)
  })
})

describe('pageOf', () => {
  const items: Item[] = [
    { at: 3, id: 'c' },
    { at: 1, id: 'a' },
    { at: 2, id: 'b2' },
    { at: 2, id: 'b1' },
  ]

  function walk(list: Item[], order: 'asc' | 'desc', limit: number): string[] {
    const seen: string[] = []
    let after: PageKey | undefined
    for (;;) {
      const page = pageOf(list, key, { limit, after }, order)
      seen.push(...page.items.map((i) => i.id))
      if (!page.nextCursor) return seen
      const next = readPageParams(new URL(`http://x/?cursor=${page.nextCursor}`))
      if (!next.ok) throw new Error(next.error)
      after = next.params.after
    }
  }

  test('desc walks (t, id) newest first, ties broken by id', () => {
    expect(walk(items, 'desc', 1)).toEqual(['c', 'b2', 'b1', 'a'])
    expect(walk(items, 'desc', 3)).toEqual(['c', 'b2', 'b1', 'a'])
  })

  test('asc walks oldest first', () => {
    expect(walk(items, 'asc', 2)).toEqual(['a', 'b1', 'b2', 'c'])
  })

  test('next_cursor is null on the last page, including an exactly full one', () => {
    expect(pageOf(items, key, { limit: 4 }, 'desc').nextCursor).toBeNull()
    expect(pageOf(items, key, { limit: 5 }, 'desc').nextCursor).toBeNull()
    expect(pageOf([], key, { limit: 5 }, 'desc')).toEqual({ items: [], nextCursor: null })
  })

  test('an item added mid-walk does not shift the items still to come', () => {
    const list = [...items]
    const first = pageOf(list, key, { limit: 2 }, 'asc')
    expect(first.items.map((i) => i.id)).toEqual(['a', 'b1'])
    // Something new and something older than the cursor both arrive.
    list.push({ at: 9, id: 'z' }, { at: 0, id: 'old' })
    const after = { t: 2, id: 'b1' }
    const rest = pageOf(list, key, { limit: 10, after }, 'asc')
    expect(rest.items.map((i) => i.id)).toEqual(['b2', 'c', 'z'])
  })
})

describe('finishPage', () => {
  test('the row past the limit only says there is more', () => {
    const rows = [
      { at: 3, id: 'c' },
      { at: 2, id: 'b' },
      { at: 1, id: 'a' },
    ]
    const page = finishPage(rows, 2, key)
    expect(page.items.map((i) => i.id)).toEqual(['c', 'b'])
    expect(page.nextCursor).toBe(encodeCursor({ t: 2, id: 'b' }))
    expect(finishPage(rows.slice(0, 2), 2, key).nextCursor).toBeNull()
  })
})
