import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createTerminalTitle,
  identityName,
  isTitleEnabled,
  resolveTitleName,
  sanitizeTitle,
  TITLE_POP,
  TITLE_PUSH,
  terminalTitleFor,
  titleSequence,
  titleText,
} from '../../src/channels/cli-title'

const osc = (title: string): string => `\x1b]0;${title}\x07`

describe('title text', () => {
  test('egirl - <name>, marked by state', () => {
    expect(titleText('Juno', 'idle')).toBe('egirl - Juno')
    expect(titleText('Juno', 'busy')).toBe('⏳ egirl - Juno')
    expect(titleText('Juno', 'asking')).toBe('❓ egirl - Juno')
  })

  test('no name is just egirl', () => {
    expect(titleText(undefined, 'idle')).toBe('egirl')
    expect(titleText('\x1b\x07', 'busy')).toBe('⏳ egirl')
  })

  test('control characters cannot end the sequence early', () => {
    expect(sanitizeTitle('Ju\x1b]0;pwned\x07no')).toBe('Ju ]0;pwned no')
    expect(sanitizeTitle('  Juno\n\tthe\u009bsecond  ')).toBe('Juno the second')
    expect(sanitizeTitle('x'.repeat(200))).toHaveLength(60)
  })

  test('OSC 0 terminated by BEL', () => {
    expect(titleSequence('egirl - Juno')).toBe('\x1b]0;egirl - Juno\x07')
  })
})

describe('name resolution', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-title-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('the line under ## Name', () => {
    expect(identityName('# Identity\n\n## Name\n\nEmma Nakamura\n\n## Pronouns\n\nshe/her')).toBe(
      'Emma Nakamura',
    )
    expect(identityName('## name\nJuno\x1b[31m')).toBe('Juno [31m')
  })

  test('an empty Name section or none is no name', () => {
    expect(identityName('# Identity\n\n## Name\n\n## Pronouns\n\nshe/her')).toBeUndefined()
    expect(identityName('# Identity\n\nJust prose.')).toBeUndefined()
  })

  test('IDENTITY.md first, then the instance, then nothing', () => {
    expect(resolveTitleName(dir, 'juno-local')).toBe('juno-local')
    expect(resolveTitleName(dir)).toBeUndefined()
    writeFileSync(join(dir, 'IDENTITY.md'), '# Identity\n\n## Name\n\nJuno\n')
    expect(resolveTitleName(dir, 'juno-local')).toBe('Juno')
    writeFileSync(join(dir, 'IDENTITY.md'), '# Identity\n\n## Role\n\nOperator\n')
    expect(resolveTitleName(dir, 'juno\x07local')).toBe('juno local')
  })
})

describe('enabled', () => {
  const on = { isTTY: true, term: 'xterm-256color', env: undefined, isConfigured: true }

  test('on a terminal by default', () => {
    expect(isTitleEnabled(on)).toBe(true)
    expect(isTitleEnabled({ ...on, term: undefined })).toBe(true)
    expect(isTitleEnabled({ ...on, env: '1' })).toBe(true)
  })

  test('off when piped, dumb, configured off or EGIRL_TERMINAL_TITLE=0', () => {
    expect(isTitleEnabled({ ...on, isTTY: false })).toBe(false)
    expect(isTitleEnabled({ ...on, term: 'dumb' })).toBe(false)
    expect(isTitleEnabled({ ...on, isConfigured: false })).toBe(false)
    expect(isTitleEnabled({ ...on, env: '0' })).toBe(false)
    expect(isTitleEnabled({ ...on, env: 'false' })).toBe(false)
  })

  test('nothing for a piped stdout, as under bun test', () => {
    if (process.stdout.isTTY) return
    expect(terminalTitleFor('Juno', true)).toBeUndefined()
  })

  test('writes past a later stdout interception, so the CLI screen never sees a title', () => {
    const isTTY = process.stdout.isTTY
    const term = process.env.TERM
    const env = process.env.EGIRL_TERMINAL_TITLE
    const original = process.stdout.write
    const real: string[] = []
    const intercepted: string[] = []
    try {
      process.stdout.isTTY = true
      process.env.TERM = 'xterm-256color'
      delete process.env.EGIRL_TERMINAL_TITLE
      process.stdout.write = ((text: string) => real.push(text) > 0) as typeof original
      const title = terminalTitleFor('Juno', true)
      process.stdout.write = ((text: string) => intercepted.push(text) > 0) as typeof original
      title?.start()
      expect(intercepted).toEqual([])
      expect(real.join('')).toContain(titleSequence('egirl - Juno'))
      title?.stop()
    } finally {
      process.stdout.write = original
      process.stdout.isTTY = isTTY
      process.env.TERM = term
      if (env === undefined) delete process.env.EGIRL_TERMINAL_TITLE
      else process.env.EGIRL_TERMINAL_TITLE = env
    }
  })
})

describe('createTerminalTitle', () => {
  const make = (name: string | undefined = 'Juno') => {
    const out: string[] = []
    const procTitles: string[] = []
    const title = createTerminalTitle({
      name,
      write: (s) => out.push(s),
      setProcessTitle: (t) => {
        procTitles.push(t)
        return 'bun'
      },
    })
    return { title, out, procTitles }
  }

  test('pushes then names the tab at start, pops at stop', () => {
    const { title, out, procTitles } = make()
    title.start()
    expect(out).toEqual([TITLE_PUSH, osc('egirl - Juno')])
    title.stop()
    expect(out.at(-1)).toBe(TITLE_POP)
    expect(procTitles).toEqual(['egirl - Juno', 'bun'])
  })

  test('start → turn → approval → turn → idle', async () => {
    const { title, out } = make()
    title.start()
    title.setBusy(true)
    let answer!: (s: string) => void
    const asked = title.asking(new Promise<string>((r) => (answer = r)))
    expect(out.at(-1)).toBe(osc('❓ egirl - Juno'))
    answer('y')
    expect(await asked).toBe('y')
    expect(out.at(-1)).toBe(osc('⏳ egirl - Juno'))
    title.setBusy(false)
    title.stop()
    expect(out).toEqual([
      TITLE_PUSH,
      osc('egirl - Juno'),
      osc('⏳ egirl - Juno'),
      osc('❓ egirl - Juno'),
      osc('⏳ egirl - Juno'),
      osc('egirl - Juno'),
      TITLE_POP,
    ])
  })

  test('the same title is not written twice', () => {
    const { title, out } = make()
    title.start()
    title.setBusy(false)
    title.setBusy(true)
    title.setBusy(true)
    expect(out).toEqual([TITLE_PUSH, osc('egirl - Juno'), osc('⏳ egirl - Juno')])
  })

  test('overlapping asks hold ❓ until the last settles, even a rejected one', async () => {
    const { title, out } = make()
    title.start()
    let first!: () => void
    const a = title.asking(new Promise<void>((r) => (first = r)))
    const b = title.asking(Promise.reject(new Error('withdrawn')))
    await expect(b).rejects.toThrow('withdrawn')
    expect(out.at(-1)).toBe(osc('❓ egirl - Juno'))
    first()
    await a
    expect(out.at(-1)).toBe(osc('egirl - Juno'))
  })

  test('nothing before start, nothing after stop, one pop', () => {
    const { title, out } = make()
    title.setBusy(true)
    title.stop()
    expect(out).toEqual([])
    title.start()
    title.stop()
    title.stop()
    title.setBusy(false)
    expect(out).toEqual([TITLE_PUSH, osc('⏳ egirl - Juno'), TITLE_POP])
  })
})
