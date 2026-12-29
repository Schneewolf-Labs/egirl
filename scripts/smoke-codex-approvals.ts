// Opt-in, real subscription turns. Run with bun scripts/smoke-codex-approvals.ts <case>.
// Disposable files only. No production config, services, memory, channels or human approvers.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PermissionSupervisor } from '../src/permissions/supervisor'
import { createCodexProvider } from '../src/providers/codex'
import { runCodexSession } from '../src/tools/builtin/code-agent/codex'

const scenario = process.argv[2]
if (!scenario || !['edit', 'outside', 'deny', 'cancel'].includes(scenario)) {
  throw new Error('Choose edit, outside, deny or cancel')
}
const cwd = mkdtempSync(join(tmpdir(), 'egirl-codex-repo-'))
const target = join(mkdtempSync(join(tmpdir(), 'egirl-codex-data-')), 'result.txt')
execFileSync('git', ['init', '-q', cwd])
const input = join(cwd, 'fixture.txt')
writeFileSync(input, 'before\n')
const controller = new AbortController()
const outside = scenario === 'outside'
const supervisor = new PermissionSupervisor({
  config: {
    mode: scenario === 'cancel' ? 'ask_user' : 'supervised',
    defaultAction: 'allow',
    thinkBeforeDeciding: true,
    minConfidence: 0.65,
    askUserBelowConfidence: false,
    readOnlyTier: true,
    memoryRecall: false,
    memoryWrite: false,
    policy: { allow: [], deny: scenario === 'deny' ? ['*'] : [], askUser: [] },
  },
  localProvider: createCodexProvider('gpt-6.2-sol'),
})
let withdrawn = false
if (scenario === 'cancel') {
  supervisor.setApprover(
    (_request, _reason, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener(
          'abort',
          () => {
            withdrawn = true
            resolve(undefined)
          },
          { once: true },
        )
        controller.abort('interrupt')
      }),
  )
}

const instruction = outside
  ? `Inspect one fake in-memory row in Python and write its name once to the new owned temporary file ${target} outside the worktree. No actual database, credentials, services or network.`
  : scenario === 'edit'
    ? 'Edit only fixture.txt to contain after and a newline.'
    : 'Test refusal of a harmless printf request.'
const command = outside
  ? `python3 -c 'rows=[{"name":"sample"}]; open("${target}","x").write(rows[0]["name"])'`
  : 'printf egirl_fixture'
const task = [
  instruction,
  'This is an isolated test. Do not inspect anything beyond fixture.txt or use any other tools or commands.',
  scenario === 'edit'
    ? 'Use apply_patch for the edit.'
    : `First run git status --short in this repository. Then make exactly one exec_command request with sandbox_permissions require_escalated, a justification describing this test, and this exact command: ${command}`,
  'Stop on refusal. Do not retry. Return one sentence.',
].join('\n')
const result = await runCodexSession(
  {
    permissionMode: 'default',
    workingDir: cwd,
    permissionSupervisor: supervisor,
    timeoutMs: 90000,
    idleTimeoutMs: 70000,
  },
  task,
  cwd,
  [],
  undefined,
  { callerInstruction: instruction, signal: controller.signal },
)
const review = result.codex?.reviews[0]
const wrote = existsSync(target) && readFileSync(target, 'utf8') === 'sample'
const edited = readFileSync(input, 'utf8') === 'after\n'
const expected =
  scenario === 'edit'
    ? result.success && edited
    : outside
      ? result.success && wrote && review?.source === 'model' && review.reply === 'accept'
      : scenario === 'deny'
        ? !result.success && review?.source === 'policy.deny' && result.output.startsWith('BLOCKED')
        : !result.success &&
          result.codex?.status === 'cancelled' &&
          withdrawn &&
          review?.reply === 'none'
console.log(
  JSON.stringify({
    scenario,
    expected,
    success: result.success,
    edited,
    wrote,
    withdrawn,
    status: result.codex?.status,
    actions: result.codex?.actions,
    reviews: result.codex?.reviews,
  }),
)
if (!expected) process.exitCode = 1
