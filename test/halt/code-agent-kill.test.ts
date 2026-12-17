/**
 * A halt must not orphan a code agent. The code_agent tool used to run its backend to its own
 * deadline (30 minutes) whatever happened to the run that called it; now the run's abort signal
 * reaches the backend, which kills the agent's whole process tree.
 *
 * The agent here is a stand-in for `codex app-server`: a shell script that starts `sleep 300`,
 * records its pid, and then waits on stdin forever like a server that never answers.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop } from '../../src/agent/loop'
import { resetSessionEvents } from '../../src/agent/session-events'
import { enforceHalt } from '../../src/halt/enforce'
import { createHaltSwitch } from '../../src/halt/state'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { createCodeAgentTool } from '../../src/tools/builtin/code-agent'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace, stubResponse } from '../agent/helpers'

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const cleanups: Array<() => void> = []
const savedBin = process.env.EGIRL_CODEX_BIN
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  resetSessionEvents()
  if (savedBin === undefined) delete process.env.EGIRL_CODEX_BIN
  else process.env.EGIRL_CODEX_BIN = savedBin
})

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) return false
    await Bun.sleep(20)
  }
  return true
}

describe.skipIf(process.platform === 'win32')('halt and the code agent', () => {
  test('halting the run kills the code agent and its children', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egirl-halt-codex-'))
    const pidFile = join(dir, 'sleep.pid')
    const fakeCodex = join(dir, 'fake-codex')
    writeFileSync(fakeCodex, `#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\ncat > /dev/null\n`)
    chmodSync(fakeCodex, 0o755)
    process.env.EGIRL_CODEX_BIN = fakeCodex

    const executor = createToolExecutor()
    executor.register(
      createCodeAgentTool({
        provider: 'codex',
        permissionMode: 'bypassPermissions',
        workingDir: dir,
      }),
    )
    // First call asks for the code agent; anything after would be the reply.
    let calls = 0
    const provider: LLMProvider = {
      name: 'stub',
      async chat(_req: ChatRequest): Promise<ChatResponse> {
        calls++
        if (calls > 1) return stubResponse({ content: 'done' })
        return stubResponse({
          tool_calls: [
            { id: 'c1', name: 'code_agent', arguments: { task: 'refactor', working_dir: dir } },
          ],
          finish_reason: 'tool_calls',
        })
      },
    }
    const halt = createHaltSwitch({ dbPath: join(dir, 'halt.db'), pollMs: 20 })
    cleanups.push(() => halt.close())
    cleanups.push(enforceHalt(halt))
    const loop = new AgentLoop({
      config: makeConfig(makeWorkspace()),
      toolExecutor: executor,
      localProvider: provider,
      sessionId: 'discord:channel:1',
    })

    const run = loop.run('fix the build')
    expect(
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 5000),
    ).toBe(true)
    const sleepPid = Number(readFileSync(pidFile, 'utf8').trim())
    cleanups.push(() => {
      if (isAlive(sleepPid)) process.kill(sleepPid, 'SIGKILL')
    })
    expect(isAlive(sleepPid)).toBe(true)

    halt.halt({ by: 'test' })
    const result = await run

    expect(result.aborted).toBe(true)
    // The grandchild is gone, not left running for its 300 seconds.
    expect(await until(() => !isAlive(sleepPid), 3000)).toBe(true)
  }, 15_000)
})
