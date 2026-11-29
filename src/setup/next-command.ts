/**
 * The "Try it:" line setup ends on: the shortest command that runs egirl with the config it
 * just wrote, for a checkout (bun, or the launcher) and for a package (on PATH already).
 */

import { join, resolve } from 'node:path'
import { packageCommand } from '../install-mode'
import { DIM, RESET } from '../ui/theme'

/**
 * A package is on PATH already. EGIRL_CONFIG is needed only for a config egirl would not find
 * on its own (findConfigFile's search, or an EGIRL_CONFIG already set).
 */
export function packageNextCommand(
  loadPath: string,
  repoDir: string,
  cwd: string,
  home: string,
  env: Record<string, string | undefined>,
): string {
  const found = [
    join(cwd, 'egirl.toml'),
    join(home, '.egirl', 'egirl.toml'),
    join(home, '.config', 'egirl', 'egirl.toml'),
    ...(env.EGIRL_CONFIG ? [env.EGIRL_CONFIG] : []),
  ].map((path) => resolve(cwd, path))
  const prefix = found.includes(resolve(loadPath)) ? '' : `EGIRL_CONFIG=${loadPath} `
  return `${prefix}${packageCommand(repoDir)} cli`
}

export function checkoutNextCommand(
  loadPath: string,
  repoDir: string,
  cwd: string,
  isInstalled: boolean,
): string {
  const prefix = loadPath === join(repoDir, 'egirl.toml') ? '' : `EGIRL_CONFIG=${loadPath} `
  const inCheckout = resolve(cwd) === resolve(repoDir)
  const bun = inCheckout ? 'bun run cli' : `bun ${join(repoDir, 'src', 'index.ts')} cli`
  return isInstalled
    ? `${prefix}egirl cli     ${DIM}(or: ${prefix}${bun})${RESET}`
    : `${prefix}${bun}`
}
