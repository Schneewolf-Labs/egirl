import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../src/util/db'
import { HourlyLimit } from '../../src/util/hourly-limit'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-hourly-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const SCHEMA = { name: 'principal messages', version: 1 }

test('a table from before buckets keeps its rows in the "" bucket', () => {
  const path = join(dir, 'principal.db')
  // As message_principal's first release left it: no bucket column.
  const old = openDatabase(path)
  old.run('CREATE TABLE principal_messages (sent_at INTEGER NOT NULL)')
  old.run('INSERT INTO principal_messages (sent_at) VALUES (?)', [Date.now()])
  old.close()

  const limit = new HourlyLimit(path, SCHEMA, 'principal_messages')
  try {
    expect(limit.take('', 2).ok).toBe(true)
    expect(limit.take('', 2)).toMatchObject({ ok: false, sent: 2 })
    expect(limit.take('other', 2).ok).toBe(true)
  } finally {
    limit.close()
  }
})
