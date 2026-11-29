/**
 * `egirl install` writes a launcher that runs this checkout from any directory.
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { install, launcherScript, parseInstallArgs } from '../../src/commands/install'

const tmp = () => mkdtempSync(join(tmpdir(), 'egirl-install-'))
/** A fake checkout: install only writes a launcher for a directory with a .git. */
function checkout(): string {
  const dir = tmp()
  mkdirSync(join(dir, '.git'))
  return dir
}
// The launcher is a POSIX shell script with an executable bit; Windows is refused (tested below).
const posix = process.platform !== 'win32'

describe('launcherScript', () => {
  test('pins the checkout config and .env, but a local egirl.toml or .env wins', () => {
    const s = launcherScript('/opt/egirl')
    expect(s.startsWith('#!/bin/sh')).toBe(true)
    expect(s).toContain(`REPO='/opt/egirl'`)
    expect(s).toContain('[ ! -f egirl.toml ]')
    expect(s).toContain('--env-file="$REPO/.env"')
    expect(s).toContain('exec bun "$REPO/src/index.ts" "$@"')
  })

  test('quotes a path with a quote in it', () => {
    expect(launcherScript("/it's/here")).toContain(`REPO='/it'\\''s/here'`)
  })
})

describe('install', () => {
  test.skipIf(!posix)(
    'writes an executable launcher and says when its directory is not on PATH',
    () => {
      const binDir = join(tmp(), 'bin')
      const repo = checkout()
      const lines = install({ binDir, force: false }, repo, '/usr/bin')
      const target = join(binDir, 'egirl')
      expect(readFileSync(target, 'utf-8')).toBe(launcherScript(repo))
      expect(statSync(target).mode & 0o111).toBeTruthy()
      expect(lines.join('\n')).toContain('is not on PATH')
      expect(install({ binDir, force: false }, repo, binDir).join('\n')).not.toContain(
        'not on PATH',
      )
    },
  )

  test.skipIf(!posix)('replaces its own launcher, refuses anything else without --force', () => {
    const binDir = tmp()
    const target = join(binDir, 'egirl')
    const [a, b, c] = [checkout(), checkout(), checkout()]
    install({ binDir, force: false }, a, binDir)
    install({ binDir, force: false }, b, binDir)
    expect(readFileSync(target, 'utf-8')).toContain(`REPO='${b}'`)

    writeFileSync(target, '#!/bin/sh\necho someone else\n')
    expect(() => install({ binDir, force: false }, c, binDir)).toThrow('--force')
    install({ binDir, force: true }, c, binDir)
    expect(readFileSync(target, 'utf-8')).toContain(`REPO='${c}'`)
  })

  test('defaults to ~/.local/bin and reads --bin-dir', () => {
    expect(parseInstallArgs([]).binDir.endsWith(join('.local', 'bin'))).toBe(true)
    expect(parseInstallArgs(['--bin-dir', '/x/bin', '--force'])).toEqual({
      binDir: resolve('/x/bin'),
      force: true,
    })
  })

  test('refuses Windows instead of writing a launcher that cannot run', () => {
    const binDir = tmp()
    expect(() => install({ binDir, force: false }, checkout(), binDir, 'win32')).toThrow(
      'does not support Windows',
    )
  })

  test('refuses a package install: the package manager already put egirl on PATH', () => {
    const binDir = join(tmp(), 'bin')
    const pkg = tmp()
    expect(() => install({ binDir, force: false }, pkg, binDir)).toThrow(
      'installed from npm; `egirl` is already on your PATH',
    )
    expect(existsSync(join(binDir, 'egirl'))).toBe(false)
  })
})
