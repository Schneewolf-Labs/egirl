import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitStdout } from '../../../util/git'
import { execTool } from '../exec'
import { boundLines } from './timeout-report'

/**
 * Disk evidence for a finished code agent run: what git says changed, set next to what the agent
 * says it did. The agent's final message is a claim; a run that lost the thread will still end
 * with "done, tests pass". The operator gets both and compares them, instead of taking the
 * summary on trust.
 *
 * A baseline is taken before the run so the result names this run's changes: commits made since,
 * the tree diffed against the starting commit (which counts work the agent committed, not only
 * what it left uncommitted), and untracked files that are new. Never throws: missing evidence
 * must not turn a finished run into a failure.
 */

const GIT_TIMEOUT_MS = 3000
/** A test suite gets far longer than an ad-hoc execute_command. */
const VERIFY_TIMEOUT_MS = 10 * 60 * 1000
/** Failures print at the end; the tail is what the operator needs. */
const VERIFY_TAIL_CHARS = 2000
/** Cap the inline diff excerpt so a huge refactor doesn't blow the operator's context window. */
const DIFF_EXCERPT_MAX_CHARS = 4000

const NOISY_DIFF_PATH =
  /(?:^|\/)(?:bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$|\.min\.(?:js|css)$/

/**
 * Format a bounded diff excerpt so the operator can compare the actual patch against the task
 * intent without an extra git_diff round trip. Lockfiles and minified bundles are skipped here
 * (they still appear in `git diff --stat`).
 */
export function formatDiffExcerpt(
  diff: string | undefined,
  maxChars = DIFF_EXCERPT_MAX_CHARS,
): string | undefined {
  if (!diff?.trim()) return undefined

  const rawSections = diff.split(/(?=^diff --git )/m).filter((s) => s.trim())
  const kept: string[] = []
  let skippedNoisy = 0

  for (const section of rawSections) {
    const headerLine = section.split('\n', 1)[0] ?? ''
    const pathMatch = headerLine.match(/^diff --git a\/.+ b\/(.+)$/)
    const filePath = pathMatch?.[1]
    if (filePath && NOISY_DIFF_PATH.test(filePath)) {
      skippedNoisy++
      continue
    }
    kept.push(section.trimEnd())
  }

  if (kept.length === 0) {
    return skippedNoisy > 0
      ? `(${skippedNoisy} lockfile/minified file diff(s) omitted; see git diff --stat above)`
      : undefined
  }

  const joined = kept.join('\n')
  const omittedNote =
    skippedNoisy > 0 ? `\n(${skippedNoisy} lockfile/minified file diff(s) omitted)` : ''

  if (joined.length <= maxChars) {
    return `${joined}${omittedNote}`
  }

  const slice = joined.slice(0, maxChars)
  const lastNewline = slice.lastIndexOf('\n')
  const truncated = lastNewline > maxChars / 2 ? slice.slice(0, lastNewline) : slice
  return `${truncated}\n… (diff truncated; run git_diff for full patch)${omittedNote}`
}

export interface GitBaseline {
  /** Commit checked out at the start; undefined on an unborn branch. */
  head?: string
  /** `git status --porcelain` lines at the start. */
  status: string[]
  /** Hash of `git diff <head>` at the start, to tell an untouched tree from a further-edited one. */
  diffHash?: string
}

function lines(text: string | undefined): string[] {
  return (text ?? '').split('\n').filter((line) => line.trim())
}

function hash(text: string | undefined): string | undefined {
  return text === undefined ? undefined : Bun.hash(text).toString(16)
}

/** Undefined when the dir is not a git work tree or git is unavailable. */
export async function captureGitBaseline(workingDir: string): Promise<GitBaseline | undefined> {
  try {
    const inside = await gitStdout(
      ['rev-parse', '--is-inside-work-tree'],
      workingDir,
      GIT_TIMEOUT_MS,
    )
    if (inside?.trim() !== 'true') return undefined
    const head = (await gitStdout(['rev-parse', 'HEAD'], workingDir, GIT_TIMEOUT_MS))?.trim()
    const [status, diff] = await Promise.all([
      gitStdout(['status', '--porcelain'], workingDir, GIT_TIMEOUT_MS),
      head ? gitStdout(['diff', head], workingDir, GIT_TIMEOUT_MS) : undefined,
    ])
    return { ...(head && { head }), status: lines(status), diffHash: hash(diff) }
  } catch {
    return undefined
  }
}

/** The evidence block appended to a finished run's result. */
export async function gitEvidence(
  workingDir: string,
  baseline: GitBaseline | undefined,
): Promise<string> {
  const header = `[On disk, checked by egirl after the run in ${workingDir}`
  if (!baseline) return `${header}: not a git work tree, so its changes were not checked.]`

  try {
    const { head } = baseline
    const [nowHead, status, diff, stat, log] = await Promise.all([
      gitStdout(['rev-parse', 'HEAD'], workingDir, GIT_TIMEOUT_MS),
      gitStdout(['status', '--porcelain'], workingDir, GIT_TIMEOUT_MS),
      head ? gitStdout(['diff', head], workingDir, GIT_TIMEOUT_MS) : undefined,
      head ? gitStdout(['diff', '--stat', head], workingDir, GIT_TIMEOUT_MS) : undefined,
      head
        ? gitStdout(['log', '--oneline', `${head}..HEAD`], workingDir, GIT_TIMEOUT_MS)
        : undefined,
    ])
    if (status === undefined)
      return `${header}: git status failed, so its changes were not checked.]`

    const before = new Set(baseline.status)
    const added = lines(status).filter((line) => line.startsWith('??') && !before.has(line))
    const moved = nowHead?.trim() !== head
    const statusChanged = lines(status).join('\n') !== baseline.status.join('\n')
    const treeChanged = hash(diff) !== baseline.diffHash

    if (!moved && !statusChanged && !treeChanged) {
      return `${header}: nothing changed since the run started. No commits, and the working tree is as it was.]`
    }

    const parts = [`${header}:`]
    if (log?.trim()) parts.push(`Commits since the run started:\n${boundLines(log)}`)
    else if (moved)
      parts.push(
        `HEAD moved from ${head?.slice(0, 12) ?? '(unborn)'} to ${nowHead?.trim().slice(0, 12)}.`,
      )
    if (stat?.trim())
      parts.push(`Changed since the run started (git diff --stat):\n${boundLines(stat)}`)
    const excerpt = formatDiffExcerpt(diff)
    if (excerpt) parts.push(`Diff since the run started:\n${excerpt}`)
    if (head && added.length) parts.push(`New untracked files:\n${boundLines(added.join('\n'))}`)
    if (!head) parts.push(`Working tree (git status --short):\n${boundLines(status)}`)
    if (parts.length === 1) parts.push('The tree changed, but git could not summarize how.')
    const dirty = baseline.status.filter((line) => !line.startsWith('??')).length
    if (head && dirty) {
      parts.push(
        `Note: ${dirty} tracked path(s) already had uncommitted changes before the run; ` +
          'they show in the diff above whether or not the agent touched them.',
      )
    }
    return `${parts.join('\n\n')}]`
  } catch {
    return `${header}: git failed, so its changes were not checked.]`
  }
}

export interface VerifyResult {
  passed: boolean
  report: string
}

/**
 * Auto-detect a repository's check/test command for `verify: "auto"`.
 * Returns undefined when no recognised test runner is configured.
 */
export function detectVerifyCommand(workingDir: string): string | undefined {
  const pkgPath = join(workingDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>
      }
      const scripts = pkg.scripts ?? {}
      const isBun =
        existsSync(join(workingDir, 'bun.lock')) ||
        existsSync(join(workingDir, 'bun.lockb')) ||
        existsSync(join(workingDir, 'bunfig.toml'))
      const testScript = scripts.test?.trim()
      const hasRealTest = Boolean(testScript && !testScript.includes('no test specified'))
      if (isBun) {
        if (scripts.check && hasRealTest) return 'bun run check && bun test'
        if (hasRealTest) return 'bun test'
        if (scripts.check) return 'bun run check'
      } else if (hasRealTest) {
        return 'npm test'
      }
    } catch {
      // Unparseable package.json — fall through to other detectors.
    }
  }
  if (existsSync(join(workingDir, 'Cargo.toml'))) return 'cargo test'
  if (existsSync(join(workingDir, 'go.mod'))) return 'go test ./...'
  if (
    existsSync(join(workingDir, 'pyproject.toml')) ||
    existsSync(join(workingDir, 'pytest.ini'))
  ) {
    return 'pytest'
  }
  const makefile = join(workingDir, 'Makefile')
  if (existsSync(makefile)) {
    try {
      if (/^test:/m.test(readFileSync(makefile, 'utf-8'))) return 'make test'
    } catch {
      // ignore unreadable Makefile
    }
  }
  return undefined
}

/**
 * Run the operator's check command (`verify`) in the working dir after the agent finishes. The
 * exit code is the evidence; the agent's "tests pass" is not. Runs through execute_command's
 * spawn, so a hung suite is killed the same way.
 */
export async function runVerify(
  command: string,
  workingDir: string,
  timeoutMs = VERIFY_TIMEOUT_MS,
): Promise<VerifyResult> {
  const result = await execTool.execute(
    { command, working_dir: workingDir, timeout: timeoutMs },
    workingDir,
  )
  const output = result.output.trimEnd()
  const tail = output.length > VERIFY_TAIL_CHARS ? `…${output.slice(-VERIFY_TAIL_CHARS)}` : output
  const verdict = result.success ? 'passed' : 'FAILED'
  return {
    passed: result.success,
    report: `[Check run by egirl after the agent: \`${command}\` ${verdict}]\n${tail}`,
  }
}
