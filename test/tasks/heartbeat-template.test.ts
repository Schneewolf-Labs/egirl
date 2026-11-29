import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { parseHeartbeatFile } from '../../src/tasks/heartbeat'

// A new workspace gets this template. Every unchecked item is a model call every heartbeat tick
// (every 30 minutes by default), so the stock file must ship with none: checks are opt-in.
describe('stock HEARTBEAT.md template', () => {
  test('has no unchecked items, so a new instance makes no heartbeat model calls', async () => {
    const templates = join(import.meta.dir, '..', '..', 'src', 'workspace', 'templates')
    expect(await parseHeartbeatFile(templates)).toEqual([])
  })
})
