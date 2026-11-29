import { readFileSync } from 'fs'
import { join } from 'path'
import { installMode, SOURCE_ROOT } from './install-mode'
import { type GitResult, runGit } from './util/git'
import { VERSION } from './version'

/**
 * Which egirl is running: the release plus the commit it was built from, read from git in a
 * checkout and from `src/build-info.json` (written by `prepack`) in a package. `1.0.0` alone
 * says nothing about which commit. This is for people reading logs and `egirl version`;
 * protocol handshakes keep reporting plain `VERSION`.
 */
export interface BuildInfo {
  version: string
  commit?: string
  dirty: boolean
}

type GitRunner = (args: string[], cwd: string, timeout: number) => Promise<GitResult>

export interface ResolveBuildOptions {
  env?: Record<string, string | undefined>
  timeoutMs?: number
  run?: GitRunner
}

/** A full SHA from CI shortens to the 7 characters `git rev-parse --short=7` would print. */
function normalizeCommit(value: string): string {
  return /^[0-9a-f]{8,}$/i.test(value) ? value.slice(0, 7) : value
}

async function readGit(dir: string, run: GitRunner, timeoutMs: number): Promise<BuildInfo> {
  const [head, status] = await Promise.all([
    run(['rev-parse', '--short=7', 'HEAD'], dir, timeoutMs),
    run(['status', '--porcelain', '--untracked-files=no'], dir, timeoutMs),
  ])
  const commit = head.code === 0 ? head.stdout.trim() : ''
  if (!commit) return { version: VERSION, dirty: false }
  return { version: VERSION, commit, dirty: status.code === 0 && status.stdout.trim() !== '' }
}

/** The commit `prepack` baked into a package: `src/build-info.json` under `dir`. */
function readBuildInfo(dir: string): BuildInfo | undefined {
  try {
    const info: unknown = JSON.parse(readFileSync(join(dir, 'src', 'build-info.json'), 'utf-8'))
    if (typeof info !== 'object' || info === null) return undefined
    const { commit, dirty } = info as { commit?: unknown; dirty?: unknown }
    if (typeof commit !== 'string' || !commit.trim()) return undefined
    return { version: VERSION, commit: normalizeCommit(commit.trim()), dirty: dirty === true }
  } catch {
    return undefined
  }
}

/**
 * Resolve build info for the egirl at `dir`. Never throws and never waits past `timeoutMs`:
 * no git, not a repo, a hung git -- all of them come back as an unknown commit.
 * `EGIRL_BUILD_COMMIT` wins over both git and build-info.json. Without a .git, the package's
 * build-info.json is the only record of the commit.
 */
export async function resolveBuild(
  dir: string,
  options: ResolveBuildOptions = {},
): Promise<BuildInfo> {
  const env = options.env ?? process.env
  const override = env.EGIRL_BUILD_COMMIT?.trim()
  if (override) return { version: VERSION, commit: normalizeCommit(override), dirty: false }

  if (installMode(dir) === 'package')
    return readBuildInfo(dir) ?? { version: VERSION, dirty: false }

  const timeoutMs = options.timeoutMs ?? 1000
  const unknown: BuildInfo = { version: VERSION, dirty: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<BuildInfo>((res) => {
    timer = setTimeout(() => res(unknown), timeoutMs)
  })
  try {
    return await Promise.race([readGit(dir, options.run ?? runGit, timeoutMs), timeout])
  } catch {
    return unknown
  } finally {
    clearTimeout(timer)
  }
}

/** `1.0.0 (7c2acbf)`, `1.0.0 (7c2acbf, modified)`, or `1.0.0` when the commit is unknown. */
export function formatBuild(build: BuildInfo): string {
  if (!build.commit) return build.version
  return `${build.version} (${build.commit}${build.dirty ? ', modified' : ''})`
}

let cached: Promise<BuildInfo> | undefined

/** This process's build, resolved once on first use. */
export function getBuild(): Promise<BuildInfo> {
  cached ??= resolveBuild(SOURCE_ROOT)
  return cached
}
