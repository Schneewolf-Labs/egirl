/**
 * Every public list route pages the same way: `limit` and `cursor` in, the list plus
 * `next_cursor` out, and walking the cursors visits each item once. Real stores behind each
 * route, so the keyset is the one the store actually orders by.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLoop } from '../src/agent'
import { type APIDeps, startAPIServer } from '../src/api'
import { MemoryManager } from '../src/memory'
import { ConsoleInbox } from '../src/report/console-channel'
import { createTaskStore, type TaskStore } from '../src/tasks/store'

describe('pagination on the public list routes', () => {
  let dir: string
  let tasks: TaskStore
  let memory: MemoryManager
  let server: ReturnType<typeof startAPIServer>
  let base: string
  let taskId: string
  const inbox = new ConsoleInbox('riko')

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-paging-'))
    tasks = createTaskStore(join(dir, 'tasks.db'))
    memory = new MemoryManager({ workspaceDir: dir })
    for (let i = 0; i < 7; i++) {
      tasks.create({
        name: `t${i}`,
        description: `t${i}`,
        kind: 'oneshot',
        prompt: 'go',
        channel: 'api',
        channelTarget: 'api:default',
        createdBy: 'user',
      })
    }
    taskId = tasks.list()[0]?.id as string
    for (let i = 0; i < 12; i++) tasks.createRun(taskId)
    for (let i = 0; i < 5; i++) await inbox.send('console:nick', `question ${i}`)
    for (let i = 0; i < 15; i++) await memory.set(`deploy-${i}`, `deploy note number ${i}`)

    server = startAPIServer({ host: '127.0.0.1', port: 0 }, {
      agentFactory: () => ({}) as unknown as AgentLoop,
      agents: new Map(),
      taskStore: tasks,
      memory,
      consoleInbox: inbox,
      replyBroker: { tryDeliver: () => true },
    } as unknown as APIDeps)
    base = `http://127.0.0.1:${server.port}`
  })

  afterAll(() => {
    server.stop(true)
    tasks.close()
    memory.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Walk a route's pages; returns each page's ids. */
  async function walk(path: string, field: string, id: (x: Record<string, unknown>) => string) {
    const pages: string[][] = []
    let cursor: string | null = null
    do {
      const sep = path.includes('?') ? '&' : '?'
      const q: string = cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''
      const res = await fetch(`${base}${path}${q}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect('next_cursor' in body).toBe(true)
      pages.push((body[field] as Array<Record<string, unknown>>).map(id))
      cursor = body.next_cursor as string | null
    } while (cursor !== null)
    return pages
  }

  const byId = (x: Record<string, unknown>) => x.id as string

  test('GET /tasks: newest first, every task once', async () => {
    const pages = await walk('/tasks?limit=3', 'tasks', byId)
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1])
    const all = pages.flat()
    expect(new Set(all).size).toBe(7)
    const expected = tasks
      .list()
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .map((t) => t.id)
    expect(all).toEqual(expected)
  })

  test('GET /tasks/:id/history: 8 runs by default, then the rest', async () => {
    const res = await fetch(`${base}/tasks/${taskId}/history`)
    const body = (await res.json()) as { runs: unknown[]; next_cursor: string | null }
    expect(body.runs.length).toBe(8)
    expect(body.next_cursor).toBeString()
    const pages = await walk(`/tasks/${taskId}/history?limit=5`, 'runs', byId)
    expect(pages.map((p) => p.length)).toEqual([5, 5, 2])
    expect(new Set(pages.flat()).size).toBe(12)
  })

  test('GET /asks: oldest first, every ask once', async () => {
    const pages = await walk('/asks?limit=2', 'asks', byId)
    expect(pages.map((p) => p.length)).toEqual([2, 2, 1])
    expect(pages.flat()).toEqual(inbox.list().map((a) => a.id))
  })

  test('GET /memory: 10 results by default, best first, the rest by cursor', async () => {
    const res = await fetch(`${base}/memory?q=deploy`)
    const body = (await res.json()) as { results: Array<{ score: number }>; next_cursor: unknown }
    expect(body.results.length).toBe(10)
    expect(body.next_cursor).toBeString()
    const scores = body.results.map((r) => r.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    const pages = await walk('/memory?q=deploy&limit=4', 'results', (r) => r.key as string)
    expect(new Set(pages.flat()).size).toBe(15)
  })

  test('limit past 500 is clamped, not refused', async () => {
    const res = await fetch(`${base}/tasks?limit=100000`)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { tasks: unknown[] }).tasks.length).toBe(7)
  })

  test('a non-numeric limit or a bad cursor is 400 on every list route', async () => {
    const routes = ['/sessions', '/tasks', '/asks', '/memory?q=deploy', `/tasks/${taskId}/history`]
    for (const route of routes) {
      const sep = route.includes('?') ? '&' : '?'
      for (const q of ['limit=ten', 'cursor=garbage']) {
        const res = await fetch(`${base}${route}${sep}${q}`)
        expect({ route, q, status: res.status }).toEqual({ route, q, status: 400 })
        expect(typeof ((await res.json()) as { error: unknown }).error).toBe('string')
      }
    }
  })
})
