import { join } from 'path'
import { type GitResult, runGit } from './util/git'
import { VERSION } from './version'

/**
 * Which egirl is running: the release plus the checkout it runs from. egirl always runs from a
 * git checkout, and `1.0.0` alone says nothing about which commit of it. This is for people
 * reading logs and `egirl version`; protocol handshakes keep reporting plain `VERSION`.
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

/** The egirl source root, not the process cwd: egirl is usually started from somewhere else. */
const SOURCE_ROOT = join(import.meta.dir, '..')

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

/**
 * Resolve build info for the checkout at `dir`. Never throws and never waits past `timeoutMs`:
 * no git, not a repo, a hung git -- all of them come back as an unknown commit.
 * `EGIRL_BUILD_COMMIT` wins over git, for packaged builds with no .git to ask.
 */
export async function resolveBuild(
  dir: string,
  options: ResolveBuildOptions = {},
): Promise<BuildInfo> {
  const env = options.env ?? process.env
  const override = env.EGIRL_BUILD_COMMIT?.trim()
  if (override) return { version: VERSION, commit: normalizeCommit(override), dirty: false }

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
