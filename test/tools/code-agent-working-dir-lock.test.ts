import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createWorkingDirLocks } from '../../src/tools/builtin/code-agent/working-dir-lock'

/**
 * code_agent runs no longer serialize on the session mutex while their agent works, so two
 * runs in one tree take turns here instead; runs in different trees do not wait on each other.
 */
describe('createWorkingDirLocks', () => {
  test('a second run in the same directory waits for the first, by any path to it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'egirl-dirlock-'))
    const repo = join(root, 'repo')
    mkdirSync(repo)
    symlinkSync(repo, join(root, 'link'))
    const locks = createWorkingDirLocks()

    const freeFirst = await locks.lock(repo)
    let secondIn = false
    const second = locks.lock(join(root, 'link')).then((free) => {
      secondIn = true
      return free
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(secondIn).toBe(false)
    freeFirst()
    const freeSecond = await second
    expect(secondIn).toBe(true)
    freeSecond()
    // Free again afterwards.
    ;(await locks.lock(repo))()
  })

  test('runs in different directories do not wait on each other', async () => {
    const locks = createWorkingDirLocks()
    const a = mkdtempSync(join(tmpdir(), 'egirl-dirlock-a-'))
    const b = mkdtempSync(join(tmpdir(), 'egirl-dirlock-b-'))
    const freeA = await locks.lock(a)
    const freeB = await locks.lock(b)
    freeA()
    freeB()
  })
})
