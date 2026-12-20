import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installMode, packageUpdateCommand } from '../src/install-mode'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-mode-'))
  dirs.push(dir)
  return dir
}

describe('installMode', () => {
  test('a .git directory is a checkout', () => {
    const root = tmp()
    mkdirSync(join(root, '.git'))
    expect(installMode(root)).toBe('checkout')
  })

  test('a .git file (a worktree) is a checkout', () => {
    const root = tmp()
    writeFileSync(join(root, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n')
    expect(installMode(root)).toBe('checkout')
  })

  test('no .git is a package', () => {
    const root = tmp()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'package.json'), '{}')
    expect(installMode(root)).toBe('package')
  })

  test('this test run is a checkout', () => {
    expect(installMode()).toBe('checkout')
  })
})

describe('packageUpdateCommand', () => {
  test('bun global install', () => {
    expect(packageUpdateCommand('/home/u/.bun/install/global/node_modules/egirl-agent')).toBe(
      'bun update -g egirl-agent',
    )
  })

  test('bunx cache', () => {
    expect(packageUpdateCommand('/tmp/bunx-1000-egirl-agent@latest/node_modules/egirl-agent')).toBe(
      'bunx egirl-agent@latest',
    )
  })

  test('anything else is npm', () => {
    expect(packageUpdateCommand('/usr/lib/node_modules/egirl-agent')).toBe(
      'npm update -g egirl-agent',
    )
  })
})
