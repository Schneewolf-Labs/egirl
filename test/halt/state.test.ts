/**
 * The halt switch is a state on disk, not a process exit: a supervisor respawns an exited
 * process within seconds, so a respawned one has to come back halted. And an instance runs as
 * more than one process on one workspace, so a halt set in one is seen by the others.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createHaltSwitch,
  describeHalt,
  type HaltState,
  type HaltSwitch,
} from '../../src/halt/state'

const open: HaltSwitch[] = []
afterEach(() => {
  for (const h of open.splice(0)) h.close()
})

function haltDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'egirl-halt-')), 'halt.db')
}

function sw(dbPath?: string, pollMs?: number): HaltSwitch {
  const h = createHaltSwitch({ ...(dbPath && { dbPath }), ...(pollMs && { pollMs }) })
  open.push(h)
  return h
}

describe('halt state', () => {
  test('a fresh workspace is not halted', () => {
    const h = sw(haltDb())
    expect(h.isHalted()).toBe(false)
    expect(h.state()).toEqual({ halted: false, at: 0, by: '', source: 'local' })
  })

  test('records who, when, why and the source', () => {
    const h = sw(haltDb())
    const before = Date.now()
    const s = h.halt({ by: 'discord:42', reason: 'runaway spend' })
    expect(s.halted).toBe(true)
    expect(s.at).toBeGreaterThanOrEqual(before)
    expect(s.by).toBe('discord:42')
    expect(s.reason).toBe('runaway spend')
    expect(s.source).toBe('local')
    expect(describeHalt(s)).toContain('runaway spend')
  })

  test('persists across a new instance reading the same workspace (a respawned process)', () => {
    const db = haltDb()
    const first = sw(db)
    first.halt({ by: 'api', reason: 'stop everything' })
    first.close()

    const respawned = sw(db)
    expect(respawned.isHalted()).toBe(true)
    expect(respawned.state()).toMatchObject({ halted: true, by: 'api', reason: 'stop everything' })

    respawned.resume({ by: 'cli' })
    respawned.close()
    expect(sw(db).state()).toMatchObject({ halted: false, by: 'cli' })
  })

  test('another process sees the switch at once, and its listeners hear it within a poll', async () => {
    const db = haltDb()
    const serve = sw(db, 20)
    const api = sw(db, 20)
    const heard: HaltState[] = []
    api.onChange((s) => heard.push(s))
    api.start()

    serve.halt({ by: 'discord:42' })
    // Gates read the file: no wait at all.
    expect(api.isHalted()).toBe(true)
    // Listeners (which abort in-flight runs) hear it on the next poll.
    for (let i = 0; i < 50 && heard.length === 0; i++) await Bun.sleep(10)
    expect(heard.map((s) => s.halted)).toEqual([true])

    serve.resume({ by: 'api' })
    for (let i = 0; i < 50 && heard.length === 1; i++) await Bun.sleep(10)
    expect(heard.map((s) => s.halted)).toEqual([true, false])
  })

  test('listeners hear a change in the same process once, not again from the poll', async () => {
    const h = sw(haltDb(), 10)
    const heard: boolean[] = []
    h.onChange((s) => heard.push(s.halted))
    h.start()
    h.halt({ by: 'cli' })
    await Bun.sleep(50)
    expect(heard).toEqual([true])
  })

  test('without a file the switch is in-process only', () => {
    const h = sw()
    h.halt({ by: 'cli' })
    expect(h.isHalted()).toBe(true)
    h.resume({ by: 'cli' })
    expect(h.isHalted()).toBe(false)
  })
})
