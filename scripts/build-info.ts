#!/usr/bin/env bun
/**
 * npm lifecycle helper. `prepack` bakes the commit into src/build-info.json, since a package has
 * no .git for `egirl version` to ask; `postpack` removes it again (it is gitignored too).
 *
 *   bun scripts/build-info.ts write   refuses a tree whose shipped files differ from HEAD,
 *                                     unless EGIRL_PACK_DIRTY=1 (then it records dirty: true)
 *   bun scripts/build-info.ts clean
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const OUT = join(ROOT, 'src', 'build-info.json')

function git(args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], { cwd: ROOT, stderr: 'pipe' })
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString().trim()}`)
  }
  return proc.stdout.toString().trim()
}

function write(): void {
  const commit = git(['rev-parse', 'HEAD'])
  // Only what ships counts, untracked files included: an untracked file under src/ ships too.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as { files?: string[] }
  const shipped = ['package.json', ...(pkg.files ?? [])].filter((f) => existsSync(join(ROOT, f)))
  const changes = git(['status', '--porcelain', '--', ...shipped])
  const dirty = changes !== ''
  if (dirty && process.env.EGIRL_PACK_DIRTY !== '1') {
    console.error(`prepack: refusing to pack a modified tree (set EGIRL_PACK_DIRTY=1 to pack it marked modified):\n${changes}`)
    process.exit(1)
  }
  writeFileSync(OUT, `${JSON.stringify({ commit, dirty })}\n`)
  console.error(`prepack: src/build-info.json -> ${commit.slice(0, 7)}${dirty ? ' (modified)' : ''}`)
}

const command = process.argv[2]
if (command === 'write') write()
else if (command === 'clean') rmSync(OUT, { force: true })
else {
  console.error('usage: bun scripts/build-info.ts write|clean')
  process.exit(2)
}
