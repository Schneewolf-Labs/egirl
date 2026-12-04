import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execSync } from 'child_process'
import { mkdtempSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { gatherStandup } from '../../src/standup'

describe('gatherStandup', () => {
  const testDir = mkdtempSync(join(tmpdir(), 'egirl-standup-integration-'))

  function exec(cmd: string): string {
    return execSync(cmd, { cwd: testDir, encoding: 'utf-8' })
  }

  beforeAll(async () => {
    await mkdir(testDir, { recursive: true })
    exec('git init')
    exec('git config user.email "test@test.com"')
    exec('git config user.name "Test"')
    exec('git config commit.gpgsign false')
    await writeFile(join(testDir, 'hello.txt'), 'hello world\n')
    exec('git add . && git commit -m "Initial commit"')
    await writeFile(join(testDir, 'feature.ts'), 'export function hello() {}\n')
    exec('git add . && git commit -m "Add feature module"')
  })

  afterAll(async () => {
    await rm(testDir, { recursive: true, force: true })
  })

  test('returns empty context for non-git directories', async () => {
    const noGitDir = mkdtempSync(join(tmpdir(), 'egirl-nogit-standup-'))
    await mkdir(noGitDir, { recursive: true })

    const report = await gatherStandup(noGitDir)
    expect(report).toBe('')

    await rm(noGitDir, { recursive: true, force: true })
  })

  test('produces standup for clean repo', async () => {
    const report = await gatherStandup(testDir)
    expect(report).toContain('Workspace Standup')
    expect(report).toContain('Branch')
    // git init creates 'main' or 'master' depending on system config
    expect(report.includes('master') || report.includes('main')).toBe(true)
    expect(report).toContain('clean')
    expect(report).toContain('Recent commits')
    expect(report).toContain('Add feature module')
    expect(report).toContain('Initial commit')
  })

  test('shows modified files in standup', async () => {
    await writeFile(join(testDir, 'hello.txt'), 'modified\n')
    await writeFile(join(testDir, 'untracked.txt'), 'new\n')

    const report = await gatherStandup(testDir)
    expect(report).toContain('1 modified')
    expect(report).toContain('1 untracked')
    expect(report).toContain('hello.txt')
    expect(report).toContain('untracked.txt')

    exec('git checkout -- hello.txt')
    await rm(join(testDir, 'untracked.txt'))
  })

  test('shows stash count in standup', async () => {
    await writeFile(join(testDir, 'hello.txt'), 'stash me\n')
    exec('git stash')

    const report = await gatherStandup(testDir)
    expect(report).toContain('Stashes')
    expect(report).toContain('1')

    exec('git stash drop')
  })

  test('shows last commit time', async () => {
    const report = await gatherStandup(testDir)
    expect(report).toContain('Last commit')
    expect(report).toContain('ago')
  })
})
