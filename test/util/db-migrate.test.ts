/**
 * Adding columns to a database more than one process opens at once (#357): `serve` and `api`
 * start together and both migrate tasks.db. Neither may fail because the other got there first.
 */

import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { createTaskStore } from '../../src/tasks/store'
import { addColumnsIfMissing, openDatabase } from '../../src/util/db'

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  dir = undefined
})

function freshPath(name = 'test.db'): string {
  dir = mkdtempSync(join(tmpdir(), 'egirl-db-migrate-'))
  return join(dir, name)
}

// The statement is finalized here, not left to close(): bun's close() uses sqlite3_close_v2,
// which keeps the connection (and the file handle) alive while any prepared statement is
// unfinalized, and Windows will not delete a directory with an open handle inside it.
function columnsOf(db: Database, table: string): string[] {
  const statement = db.prepare(`PRAGMA table_info(${table})`)
  try {
    return (statement.all() as Array<{ name: string }>).map((c) => c.name)
  } finally {
    statement.finalize()
  }
}

/** A tasks.db as an older egirl left it: the newest columns not there yet. */
function oldTasksDb(path: string): void {
  createTaskStore(path).close()
  const db = openDatabase(path)
  db.run('ALTER TABLE task_runs DROP COLUMN turn_limit_reached')
  db.run('ALTER TABLE task_runs DROP COLUMN error_kind')
  db.run('ALTER TABLE tasks DROP COLUMN deliverables')
  db.run('PRAGMA user_version = 0')
  db.close()
}

describe('addColumnsIfMissing', () => {
  test('adds what is missing, once', () => {
    const db = openDatabase(freshPath())
    db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const cols = [
      ['a', 'TEXT'],
      ['b', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const
    expect(addColumnsIfMissing(db, 't', cols)).toEqual(['a', 'b'])
    expect(addColumnsIfMissing(db, 't', cols)).toEqual([])
    expect(columnsOf(db, 't')).toEqual(['id', 'a', 'b'])
    db.close()
  })

  test('a second connection that migrated first leaves nothing to do and nothing thrown', () => {
    const path = freshPath()
    const a = openDatabase(path)
    a.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    // Connection A has read the old schema before B changes it.
    expect(columnsOf(a, 't')).toEqual(['id'])
    const b = openDatabase(path)
    expect(addColumnsIfMissing(b, 't', [['a', 'TEXT']])).toEqual(['a'])
    expect(addColumnsIfMissing(a, 't', [['a', 'TEXT']])).toEqual([])
    expect(columnsOf(a, 't')).toEqual(['id', 'a'])
    a.close()
    b.close()
  })

  test('a column added between the check and the ALTER is seen inside the transaction', () => {
    const path = freshPath()
    const a = openDatabase(path)
    a.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const b = openDatabase(path)
    // The other process wins the race in the gap: just before A takes its write lock.
    const run = a.run.bind(a)
    const racing = new Proxy(a, {
      get(target, prop) {
        if (prop !== 'run') {
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
        return (sql: string, ...rest: unknown[]) => {
          if (sql === 'BEGIN IMMEDIATE') b.run('ALTER TABLE t ADD COLUMN x TEXT')
          return (run as (...args: unknown[]) => unknown)(sql, ...rest)
        }
      },
    })
    expect(
      addColumnsIfMissing(racing, 't', [
        ['x', 'TEXT'],
        ['y', 'TEXT'],
      ]),
    ).toEqual(['y'])
    expect(columnsOf(a, 't')).toEqual(['id', 'x', 'y'])
    expect(a.inTransaction).toBe(false)
    a.close()
    b.close()
  })

  test('a real failure rolls back and is thrown', () => {
    const db = openDatabase(freshPath())
    db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    db.run('INSERT INTO t (id) VALUES (1)')
    // NOT NULL with no default cannot be added to a table that has rows.
    expect(() =>
      addColumnsIfMissing(db, 't', [
        ['ok', 'TEXT'],
        ['bad', 'TEXT NOT NULL'],
      ]),
    ).toThrow()
    expect(db.inTransaction).toBe(false)
    expect(columnsOf(db, 't')).toEqual(['id'])
    db.close()
  })

  test('two task stores on one old-schema file both open', () => {
    const path = freshPath('tasks.db')
    oldTasksDb(path)
    const a = createTaskStore(path)
    const b = createTaskStore(path)
    a.close()
    b.close()
    const db = openDatabase(path)
    expect(columnsOf(db, 'task_runs')).toContain('turn_limit_reached')
    db.close()
  })

  test('processes opening one old-schema tasks.db at the same moment all succeed', async () => {
    const path = freshPath('tasks.db')
    oldTasksDb(path)
    const store = resolve(import.meta.dir, '../../src/tasks/store.ts')
    const script = `import { createTaskStore } from ${JSON.stringify(store)}
const s = createTaskStore(${JSON.stringify(path)}); s.close(); console.log('ok')`
    const procs = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' }),
    )
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        out: await new Response(p.stdout).text(),
        err: await new Response(p.stderr).text(),
      })),
    )
    for (const r of results) {
      expect(r.err).not.toContain('duplicate column name')
      expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 0, out: 'ok' })
    }
  }, 30_000)
})
