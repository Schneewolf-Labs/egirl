/**
 * How this egirl got onto the machine: a git checkout (cloned, run with bun, updated with
 * `egirl update`), or a package (`bun add -g egirl-agent`, `npm i -g egirl-agent`,
 * `bunx egirl-agent`), which the package manager put on PATH and keeps up to date. setup,
 * install and update differ on it.
 */

import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

export type InstallMode = 'checkout' | 'package'

/** The egirl source root: src/install-mode.ts -> the directory holding src/. */
export const SOURCE_ROOT = resolve(import.meta.dir, '..')

/** A checkout has `.git` at its root: a directory, or a file in a worktree or submodule. */
export function installMode(root: string = SOURCE_ROOT): InstallMode {
  return existsSync(join(root, '.git')) ? 'checkout' : 'package'
}

const BUNX_CACHE = /[\\/]bunx-[^\\/]*[\\/]/

/** How to run a package install: on PATH, except from bunx's cache, which nothing put there. */
export function packageCommand(root: string = SOURCE_ROOT): string {
  return BUNX_CACHE.test(resolve(root)) ? 'bunx egirl-agent' : 'egirl'
}

/**
 * The command that updates a package install, from where the package lives. bunx runs from a
 * cache and has nothing to update in place; bun's global installs live under `install/global`;
 * anything else is taken to be npm's.
 */
export function packageUpdateCommand(root: string = SOURCE_ROOT): string {
  const path = resolve(root)
  if (BUNX_CACHE.test(path)) return 'bunx egirl-agent@latest'
  if (path.includes(`${sep}install${sep}global${sep}`)) return 'bun update -g egirl-agent'
  return 'npm update -g egirl-agent'
}
