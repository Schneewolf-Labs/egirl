import { describe, expect, test } from 'bun:test'

/**
 * What actually reaches the terminal.
 *
 * The tests above cover `getEntries`, which stores `data` untouched — so they pass whether or not
 * the rendering works. The defect lived entirely in the rendering step: `JSON.stringify` drops
 * `message`, `name` and `stack` because all three are non-enumerable on Error, so 46 call sites
 * that pass an error were printing `{}` where the reason should be. Only the emitted line shows
 * it, so these capture stderr.
 */
describe('Logger error rendering', () => {
  let log: typeof import('../../src/util/logger')['log']

  async function capture(emit: () => void): Promise<string> {
    const mod = await import('../../src/util/logger')
    log = mod.log
    log.setLevel('debug')

    const original = console.error
    const lines: string[] = []
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      emit()
    } finally {
      console.error = original
    }
    return lines.join('\n')
  }

  test('an Error renders its message instead of {}', async () => {
    const output = await capture(() => {
      log.error('cat', 'Failed to load config:', new Error('unexpected token at line 12'))
    })
    expect(output).toContain('unexpected token at line 12')
    expect(output).not.toContain('{}')
  })

  test('the cause chain is followed, not just the outermost error', async () => {
    // The outermost error is usually the least informative one in the chain.
    const root = new Error('ENOENT: no such file')
    const wrapped = new Error('could not parse egirl.toml', { cause: root })
    const output = await capture(() => log.error('cat', 'boom', wrapped))
    expect(output).toContain('could not parse egirl.toml')
    expect(output).toContain('ENOENT: no such file')
  })

  test('an Error nested in a payload keeps its message too', async () => {
    const output = await capture(() =>
      log.warn('cat', 'tool failed', { tool: 'read_file', error: new Error('permission denied') }),
    )
    expect(output).toContain('permission denied')
    expect(output).toContain('read_file')
  })

  test('a circular payload does not throw out of the logger', async () => {
    // JSON.stringify throws on a cycle, and a logger that throws takes down the call site that
    // was only trying to report a problem.
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    const output = await capture(() => log.info('cat', 'state', circular))
    expect(output).toContain('state')
  })

  test('plain objects and strings are unchanged', async () => {
    const object = await capture(() => log.info('cat', 'msg', { a: 1 }))
    expect(object).toContain('"a": 1')
    const text = await capture(() => log.info('cat', 'msg', 'raw string'))
    expect(text).toContain('raw string')
  })

  test('a non-Error thrown value still reports something', async () => {
    const output = await capture(() => log.error('cat', 'threw', 'just a string'))
    expect(output).toContain('just a string')
  })
})

/**
 * Repeat collapsing. A long-running `serve` logged the same heartbeat every 30 minutes and the
 * same failing poll every 2 minutes for hours, burying everything else. These drive a Logger with
 * a fake writer, clock and timer.
 */
describe('Logger repeat collapsing', () => {
  const MIN = 60 * 1000
  const START = Date.parse('2026-12-04T03:00:27.111Z')

  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI color codes
  const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')

  async function setup(collapse?: boolean) {
    const { Logger } = await import('../../src/util/logger')
    const lines: string[] = []
    let now = START
    const timers: { fn: () => void; at: number; cancelled: boolean }[] = []
    const logger = new Logger({
      write: (line) => lines.push(plain(line)),
      now: () => now,
      schedule: (fn, ms) => {
        const timer = { fn, at: now + ms, cancelled: false }
        timers.push(timer)
        return () => {
          timer.cancelled = true
        }
      },
      collapse,
    })
    const pendingTimers = () => timers.filter((t) => !t.cancelled)
    /** Move the clock, firing timers that come due on the way. */
    const advance = (ms: number) => {
      const target = now + ms
      for (;;) {
        const due = pendingTimers()
          .filter((t) => t.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (!due) break
        now = due.at
        due.cancelled = true
        due.fn()
      }
      now = target
    }
    return { logger, lines, advance, pendingTimers }
  }

  test('the first occurrence prints and identical repeats are counted, not printed', async () => {
    const { logger, lines, advance } = await setup()
    logger.info('tasks', 'Executing task: heartbeat (75a44cec)')
    advance(30 * MIN - 1)
    logger.info('tasks', 'Executing task: heartbeat (75a44cec)')
    expect(lines).toEqual(['[03:00:27.111] INFO  [tasks] Executing task: heartbeat (75a44cec)'])
  })

  test('a different line in the same category ends the run with one summary before it', async () => {
    const { logger, lines, advance } = await setup()
    logger.info('tasks', 'Executing task: heartbeat (75a44cec)')
    advance(10 * MIN)
    logger.info('tasks', 'Executing task: heartbeat (75a44cec)')
    advance(10 * MIN)
    logger.info('tasks', 'Executing task: heartbeat (75a44cec)')
    advance(MIN)
    logger.info('tasks', 'Discovery finished in 36 turns: nothing proposed')
    expect(lines.slice(1)).toEqual([
      '[03:21:27.111] INFO  [tasks] Executing task: heartbeat (75a44cec) ×2 more since 03:10:27 (last 03:20:27)',
      '[03:21:27.111] INFO  [tasks] Discovery finished in 36 turns: nothing proposed',
    ])
  })

  test('a line in another category does not end the run', async () => {
    const { logger, lines, advance } = await setup()
    logger.warn('mailbox', 'read_inbox failed')
    advance(2 * MIN)
    logger.warn('mailbox', 'read_inbox failed')
    logger.info('tasks', 'Executing task: heartbeat')
    expect(lines.map((l) => l.slice(15))).toEqual([
      'WARN  [mailbox] read_inbox failed',
      'INFO  [tasks] Executing task: heartbeat',
    ])
  })

  test('a repeating warning gets a summary every 15 minutes while it keeps happening', async () => {
    const { logger, lines, advance } = await setup()
    logger.warn('mailbox', 'read_inbox failed: Session not found')
    for (let i = 0; i < 8; i++) {
      advance(2 * MIN)
      logger.warn('mailbox', 'read_inbox failed: Session not found')
    }
    expect(lines).toEqual([
      '[03:00:27.111] WARN  [mailbox] read_inbox failed: Session not found',
      '[03:16:27.111] WARN  [mailbox] read_inbox failed: Session not found still happening: ×8 since 03:02:27 (last 03:16:27)',
    ])
  })

  test('a repeating info line is grouped: one summary every 6 hours, not every hour', async () => {
    const { logger, lines, advance } = await setup()
    logger.info('tasks', 'Executing task: heartbeat')
    for (let i = 0; i < 11; i++) {
      advance(30 * MIN)
      logger.info('tasks', 'Executing task: heartbeat')
    }
    // 5.5 h of heartbeats: still the one line.
    expect(lines).toHaveLength(1)
    advance(30 * MIN)
    logger.info('tasks', 'Executing task: heartbeat')
    expect(lines[1]).toBe(
      '[09:00:27.111] INFO  [tasks] Executing task: heartbeat still happening: ×12 since 03:30:27 (last 09:00:27)',
    )
  })

  test('an info line counts as a repeat across a gap of up to 2 hours', async () => {
    const { logger, lines, advance } = await setup()
    logger.info('tasks', 'Discovery finished: nothing proposed')
    advance(2 * 60 * MIN - 1)
    logger.info('tasks', 'Discovery finished: nothing proposed')
    expect(lines).toHaveLength(1)
  })

  test('an info line rarer than its repeat window prints as itself every time', async () => {
    const { logger, lines, advance } = await setup()
    logger.info('tasks', 'Discovery finished: nothing proposed')
    advance(2 * 60 * MIN)
    logger.info('tasks', 'Discovery finished: nothing proposed')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('[05:00:27.111] INFO  [tasks] Discovery finished: nothing proposed')
  })

  test('a warning repeats across a 30-minute gap but summarizes on the 15-minute cadence', async () => {
    const { logger, lines, advance } = await setup()
    logger.warn('mailbox', 'read_inbox failed')
    advance(20 * MIN)
    logger.warn('mailbox', 'read_inbox failed')
    expect(lines[1]).toBe(
      '[03:20:27.111] WARN  [mailbox] read_inbox failed still happening: ×1 since 03:20:27 (last 03:20:27)',
    )
    advance(30 * MIN)
    logger.warn('mailbox', 'read_inbox failed')
    expect(lines[2]).toBe('[03:50:27.111] WARN  [mailbox] read_inbox failed')
  })

  test('when a run goes quiet the timer writes the leftover count, then stops', async () => {
    const { logger, lines, advance, pendingTimers } = await setup()
    logger.warn('mailbox', 'read_inbox failed')
    expect(pendingTimers()).toHaveLength(0)
    advance(2 * MIN)
    logger.warn('mailbox', 'read_inbox failed')
    expect(pendingTimers()).toHaveLength(1)
    advance(60 * MIN)
    expect(lines[1]).toBe(
      '[03:32:27.111] WARN  [mailbox] read_inbox failed ×1 more since 03:02:27 (last 03:02:27)',
    )
    expect(pendingTimers()).toHaveLength(0)
    // The run is over: the next occurrence prints as a fresh line.
    logger.warn('mailbox', 'read_inbox failed')
    expect(lines[2]).toBe('[04:02:27.111] WARN  [mailbox] read_inbox failed')
  })

  test('lines with data are never collapsed', async () => {
    const { logger, lines } = await setup()
    logger.warn('tools', 'tool failed', { tool: 'read_file' })
    logger.warn('tools', 'tool failed', { tool: 'read_file' })
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('"tool": "read_file"')
  })

  test('a line with data still flushes its category first', async () => {
    const { logger, lines } = await setup()
    logger.info('tasks', 'tick')
    logger.info('tasks', 'tick')
    logger.info('tasks', 'state', { a: 1 })
    expect(lines[1]).toContain('tick ×1 more since')
    expect(lines[2]).toContain('state')
  })

  test('debug lines are unaffected', async () => {
    const { logger, lines } = await setup()
    logger.setLevel('debug')
    logger.debug('llm', 'polling')
    logger.debug('llm', 'polling')
    expect(lines).toHaveLength(2)
  })

  test('level, category and message all belong to the key', async () => {
    const { logger, lines } = await setup()
    logger.info('a', 'same')
    logger.warn('a', 'same')
    logger.info('b', 'same')
    logger.info('a', 'same!')
    expect(lines).toHaveLength(4)
  })

  test('EGIRL_LOG_COLLAPSE=0 turns collapsing off', async () => {
    const previous = process.env.EGIRL_LOG_COLLAPSE
    process.env.EGIRL_LOG_COLLAPSE = '0'
    try {
      const { logger, lines } = await setup()
      logger.info('tasks', 'heartbeat')
      logger.info('tasks', 'heartbeat')
      expect(lines).toHaveLength(2)
    } finally {
      if (previous === undefined) delete process.env.EGIRL_LOG_COLLAPSE
      else process.env.EGIRL_LOG_COLLAPSE = previous
    }
  })

  test('flushPending writes every pending count', async () => {
    const { logger, lines, advance, pendingTimers } = await setup()
    logger.info('tasks', 'heartbeat')
    logger.warn('mailbox', 'failed')
    advance(MIN)
    logger.info('tasks', 'heartbeat')
    logger.warn('mailbox', 'failed')
    logger.flushPending()
    expect(lines.slice(2)).toEqual([
      '[03:01:27.111] INFO  [tasks] heartbeat ×1 more since 03:01:27 (last 03:01:27)',
      '[03:01:27.111] WARN  [mailbox] failed ×1 more since 03:01:27 (last 03:01:27)',
    ])
    expect(pendingTimers()).toHaveLength(0)
  })

  test('pending counts reach stderr when the process exits', () => {
    const script = [
      "import { log } from './src/util/logger'",
      "log.info('tasks', 'heartbeat')",
      "log.info('tasks', 'heartbeat')",
      "log.info('tasks', 'heartbeat')",
      'process.exit(0)',
    ].join('\n')
    const result = Bun.spawnSync(['bun', '-e', script], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, NO_COLOR: '1' },
    })
    const stderr = plain(result.stderr.toString())
    expect(stderr).toContain('[tasks] heartbeat\n')
    expect(stderr).toMatch(/\[tasks\] heartbeat ×2 more since \d\d:\d\d:\d\d \(last /)
    expect(result.exitCode).toBe(0)
  })
})
