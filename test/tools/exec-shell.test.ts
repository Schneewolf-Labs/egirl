import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execTool } from '../../src/tools/builtin/exec'
import { backgroundHint, timeoutHint } from '../../src/tools/builtin/exec-shell'

/**
 * Observed in Jaeger's traces: of 92 failed commands, about 14 were `pkill -f <pattern>` killing
 * its own shell, about 6 were bash syntax under dash, and 16 timeouts were `timeout N` around a
 * program that ignored SIGTERM.
 */

const CWD = tmpdir()
/** These run the command under a POSIX shell; Windows keeps `shell: true` (cmd.exe). */
const posix = test.skipIf(process.platform === 'win32')
const scripts = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith('egirl-cmd-'))

describe('execute_command shell', () => {
  // A private temp dir, so a concurrent suite's egirl-cmd-* scripts can't land in the snapshot.
  // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows, at call time.
  const TMP_VARS = ['TMPDIR', 'TEMP', 'TMP'] as const
  const saved: Partial<Record<(typeof TMP_VARS)[number], string>> = {}
  let privateTmp = ''

  beforeAll(() => {
    privateTmp = mkdtempSync(join(tmpdir(), 'egirl-exec-shell-test-'))
    for (const name of TMP_VARS) {
      saved[name] = process.env[name]
      process.env[name] = privateTmp
    }
  })

  afterAll(() => {
    for (const name of TMP_VARS) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    rmSync(privateTmp, { recursive: true, force: true })
  })

  posix('pkill -f with a pattern from the command no longer kills the command', async () => {
    const r = await execTool.execute(
      { command: 'pkill -f "egirl-selfkill-marker-42" ; echo survived' },
      CWD,
    )
    expect(r.output).toContain('survived')
    expect(r.success).toBe(true)
  })

  posix('bash syntax works', async () => {
    if (!existsSync('/bin/bash') && !existsSync('/usr/bin/bash')) return
    const r = await execTool.execute({ command: 'cat <<< hi && [[ 1 == 1 ]] && echo bash' }, CWD)
    expect(r.success).toBe(true)
    expect(r.output).toContain('hi')
    expect(r.output).toContain('bash')
  })

  test('a command that reads stdin gets EOF instead of waiting', async () => {
    const started = Date.now()
    const r = await execTool.execute({ command: 'cat; echo done', timeout: 10_000 }, CWD)
    expect(r.output).toContain('done')
    expect(Date.now() - started).toBeLessThan(5000)
  })

  posix('exit codes, stderr and cwd behave as before', async () => {
    const r = await execTool.execute({ command: 'pwd; echo oops >&2; exit 4' }, CWD)
    expect(r.success).toBe(false)
    expect(r.output).toContain(CWD)
    expect(r.output).toContain('oops')
    expect(r.output).toContain('exit code 4')
  })

  test('the script is removed afterwards', async () => {
    const before = new Set(scripts())
    await execTool.execute({ command: 'echo x' }, CWD)
    expect(scripts().filter((n) => !before.has(n))).toEqual([])
  })
})

describe('timeoutHint', () => {
  test('a timeout(1) without a kill-after gets the hint', () => {
    expect(timeoutHint('cd port && timeout 18 env A=1 ./build/petz4 x')).toContain('timeout -k 5 N')
    expect(timeoutHint('timeout 5 ./app')).toBeDefined()
  })

  test('none when it already escalates, or there is no timeout(1)', () => {
    expect(timeoutHint('timeout -k 5 18 ./app')).toBeUndefined()
    expect(timeoutHint('timeout --kill-after=5 18 ./app')).toBeUndefined()
    expect(timeoutHint('timeout -s KILL 18 ./app')).toBeUndefined()
    expect(timeoutHint('sleep 100')).toBeUndefined()
    expect(timeoutHint('grep timeout_ms config.toml')).toBeUndefined()
  })
})

/**
 * 2026-11-30: `nohup bash -c '... lake ...' > job.log 2>&1 & sleep 45; tail job.log` hit the 30s
 * timeout, the process-group kill took the nohup'd build with it, and the output gave no clue.
 */
describe('backgroundHint', () => {
  test('a background & gets the hint', () => {
    expect(backgroundHint('nohup x > log 2>&1 &')).toContain('process group')
    expect(backgroundHint('cmd & sleep 45')).toContain('setsid')
    expect(backgroundHint('(cmd &)')).toContain('process_start')
    expect(
      backgroundHint("nohup bash -c 'lake build' > job.log 2>&1 & sleep 45; tail job.log"),
    ).toBeDefined()
  })

  test('none for &&, redirections and |&', () => {
    expect(backgroundHint('a && b')).toBeUndefined()
    expect(backgroundHint('cmd 2>&1')).toBeUndefined()
    expect(backgroundHint('cmd &> log')).toBeUndefined()
    expect(backgroundHint('cmd &>> log')).toBeUndefined()
    expect(backgroundHint('echo oops >&2')).toBeUndefined()
    expect(backgroundHint('cmd |& tee log')).toBeUndefined()
    expect(backgroundHint('cmd <&3')).toBeUndefined()
  })

  test('quotes are not parsed: a quoted & counts (documented, harmless)', () => {
    expect(backgroundHint('echo "a & b"')).toBeDefined()
  })

  posix('a timed-out command shows both hints when both apply', async () => {
    // The `timeout 5` never runs: the clock runs out on the sleep before it.
    const r = await execTool.execute(
      { command: 'sleep 30 & sleep 30; timeout 5 true', timeout: 300 },
      CWD,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('timed out')
    expect(r.output).toContain('timeout -k 5 N')
    expect(r.output).toContain('process group')
  })
})
