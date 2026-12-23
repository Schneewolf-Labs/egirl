import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCodexSession } from '../../src/tools/builtin/code-agent/codex'
import type { CodexConnection, RpcObject } from '../../src/tools/builtin/code-agent/codex-rpc'
import { shouldFailover } from '../../src/tools/builtin/code-agent/failover'
import {
  ActionLog,
  formatTimeoutReport,
  gitSummary,
  parseResumeSession,
  TIMEOUT_PREFIX,
} from '../../src/tools/builtin/code-agent/timeout-report'

/**
 * Observed: a 30-minute delegation (merge main into a PR branch, build a venv, run two suites)
 * returned only "Code agent timed out after 1800s", failover then tried a provider that was not
 * configured, and the operator could not tell what had been done or continue it.
 */

function git(dir: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
}

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-timeout-git-'))
  git(dir, 'init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', 'a.txt')
  git(dir, 'commit', '-q', '-m', 'init')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(dir, 'new.txt'), 'x\n')
  return dir
}

const plainDir = (): string => mkdtempSync(join(tmpdir(), 'egirl-timeout-plain-'))

describe('failover on timeout', () => {
  test('a timeout report does not fail over — the agent ran and left partial work', () => {
    expect(
      shouldFailover({ success: false, output: `${TIMEOUT_PREFIX} 1800s (codex, 0 tool calls)` }),
    ).toBe(false)
  })

  test('a backend server that never started still fails over', () => {
    expect(
      shouldFailover({
        success: false,
        output: 'Code agent error: opencode server did not start within 300000ms',
      }),
    ).toBe(true)
  })
})

describe('codex timeout and resume', () => {
  function connection(
    calls: { method: string; params: RpcObject }[],
    onTurn: (emit: (method: string, params: RpcObject) => void) => void,
  ) {
    return (_cwd: string, events: Parameters<Parameters<typeof runCodexSession>[4]>[1]) =>
      ({
        async request(method: string, params: RpcObject) {
          calls.push({ method, params })
          if (method === 'thread/start' || method === 'thread/resume')
            return { thread: { id: 'thread-9' } }
          if (method === 'turn/start') {
            events.notification('turn/started', { threadId: 'thread-9', turn: { id: 't' } })
            queueMicrotask(() => onTurn(events.notification))
            return { turn: { id: 't' } }
          }
          return {}
        },
        notify() {},
        respond() {},
        reject() {},
        async close() {},
      }) satisfies CodexConnection
  }

  test('a timeout reports commands, file edits, the last message, and the thread', async () => {
    const calls: { method: string; params: RpcObject }[] = []
    const result = await runCodexSession(
      { permissionMode: 'default', workingDir: '/nonexistent-project', timeoutMs: 100 },
      'merge main',
      '/nonexistent-project',
      [],
      connection(calls, (emit) => {
        const base = { threadId: 'thread-9', turnId: 't' }
        emit('item/started', { ...base, item: { type: 'commandExecution', command: 'git merge' } })
        emit('item/started', {
          ...base,
          item: { type: 'fileChange', changes: [{ path: 'src/a.py' }, { path: 'src/b.py' }] },
        })
        emit('item/completed', {
          ...base,
          item: {
            type: 'agentMessage',
            text: 'Conflicts resolved; building venv.',
            phase: 'commentary',
          },
        })
      }),
    )
    expect(result.success).toBe(false)
    expect(result.output.startsWith(TIMEOUT_PREFIX)).toBe(true)
    expect(result.output).toContain('- command: git merge')
    expect(result.output).toContain('- edit: src/a.py, src/b.py')
    expect(result.output).toContain('Conflicts resolved; building venv.')
    expect(result.output).toContain('resume_session="codex:thread-9"')
    expect(calls.find((c) => c.method === 'thread/start')?.params.ephemeral).toBe(false)
  })

  test('resume_session resumes the thread instead of starting one', async () => {
    const calls: { method: string; params: RpcObject }[] = []
    const result = await runCodexSession(
      { permissionMode: 'default', workingDir: '/p', timeoutMs: 2000 },
      'continue: run the tests',
      '/p',
      [],
      connection(calls, (emit) => {
        const base = { threadId: 'thread-9', turnId: 't' }
        emit('item/completed', {
          ...base,
          item: { type: 'agentMessage', text: 'Tests pass.', phase: 'final_answer' },
        })
        emit('turn/completed', { threadId: 'thread-9', turn: { id: 't', status: 'completed' } })
      }),
      { resumeSession: 'thread-9' },
    )
    expect(result.success).toBe(true)
    expect(calls.map((c) => c.method)).not.toContain('thread/start')
    expect(calls.find((c) => c.method === 'thread/resume')?.params.threadId).toBe('thread-9')
  })
})

describe('report helpers', () => {
  test('git summary is undefined outside a git repo', async () => {
    expect(await gitSummary(plainDir())).toBeUndefined()
  })

  test('git summary is bounded', async () => {
    const dir = gitRepo()
    for (let i = 0; i < 40; i++) writeFileSync(join(dir, `f${i}.txt`), 'x\n')
    const summary = (await gitSummary(dir)) ?? ''
    const status = summary.split('\n\n')[0] ?? ''
    expect(status.split('\n').length).toBeLessThanOrEqual(22)
    expect(status).toMatch(/\+\d+ more lines/)
  })

  test('a long final message keeps its tail', async () => {
    const actions = new ActionLog()
    const out = await formatTimeoutReport({
      provider: 'claude',
      timeoutMs: 1_800_000,
      workingDir: plainDir(),
      actions,
      lastMessage: `${'filler '.repeat(1000)}NOW RUNNING THE SECOND SUITE`,
    })
    expect(out.startsWith(`${TIMEOUT_PREFIX} 1800s`)).toBe(true)
    expect(out).toContain('NOW RUNNING THE SECOND SUITE')
    expect(out.length).toBeLessThan(1600)
    expect(out).toContain('cannot be resumed')
  })

  test('resume_session parses provider:id and accepts a bare id', () => {
    const providers = ['antigravity', 'codex', 'opencode']
    expect(parseResumeSession('codex:abc', providers)).toEqual({ provider: 'codex', id: 'abc' })
    expect(parseResumeSession(' 1b2c-3d ', providers)).toEqual({ id: '1b2c-3d' })
    expect(parseResumeSession('weird:abc', providers)).toEqual({ id: 'weird:abc' })
  })
})
