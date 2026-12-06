/**
 * Tab completion and the dim inline suggestion: commands, their arguments, task names, and the
 * next step offered on an empty line.
 */

import { describe, expect, test } from 'bun:test'
import { complete, ghostFor, menuItems, uniqueSuffix } from '../../src/channels/cli-complete'

const tasks = () => ['check-ci', 'petz4-re']
const completer = (line: string) => complete(line, tasks)

describe('complete', () => {
  test('completes command names from the slash', () => {
    expect(complete('/co').candidates).toEqual(['/context', '/compact', '/continue'])
    expect(complete('/maxt').candidates).toEqual(['/maxturns'])
  })

  test('completes a command argument', () => {
    expect(complete('/think h').candidates).toEqual(['high'])
    expect(complete('/maxturns ').candidates).toEqual(['10', '25', '50', '100'])
  })

  test('/tasks offers verbs and task names, and task names after a verb', () => {
    expect(completer('/tasks ').candidates).toEqual([
      'all',
      'run',
      'pause',
      'resume',
      'check-ci',
      'petz4-re',
    ])
    expect(completer('/tasks run ch').candidates).toEqual(['check-ci'])
    expect(completer('/tasks all x').candidates).toEqual([])
  })

  test('prose, unknown commands and finished words complete to nothing', () => {
    expect(complete('fix the bug').candidates).toEqual([])
    expect(complete('/etc/hosts is wrong').candidates).toEqual([])
    expect(complete('/think high').candidates).toEqual([])
  })
})

describe('uniqueSuffix', () => {
  test('is the rest of the one candidate, and nothing when there are several', () => {
    expect(uniqueSuffix(complete('/ta'))).toBe('sks')
    expect(uniqueSuffix(complete('/co'))).toBeUndefined()
  })
})

describe('ghostFor', () => {
  test('an empty line shows the suggestion, and → would take it', () => {
    expect(ghostFor('', '/continue', completer)).toEqual({ text: '/continue', accept: '/continue' })
    expect(ghostFor('', undefined, completer)).toBeUndefined()
  })

  test('a unique completion shows its rest; several show the choices, not acceptable', () => {
    expect(ghostFor('/ta', undefined, completer)).toEqual({ text: 'sks', accept: 'sks' })
    const choices = ghostFor('/co', undefined, completer)
    expect(choices?.text).toContain('/context /compact /continue')
    expect(choices?.accept).toBeUndefined()
  })

  test('typing replaces the suggestion with completion', () => {
    expect(ghostFor('hello', '/continue', completer)).toBeUndefined()
  })
})

describe('menuItems', () => {
  test('lists the commands that start with the prefix, with what they do', () => {
    const items = menuItems('st')
    expect(items.map((i) => i.name)).toEqual(['status', 'stats'])
    expect(items.every((i) => i.summary.length > 0)).toBe(true)
  })

  test('includes skill commands after the CLI’s own, with their descriptions', () => {
    const items = menuItems('', () => [{ name: 'review', description: 'review a PR' }])
    expect(items.at(-1)).toEqual({ name: 'review', summary: 'review a PR' })
  })
})

describe('argument choices', () => {
  const K = 1024
  const context = (length: number, extra: Record<string, unknown> = {}) => ({
    context: { length, source: 'config' as const, configured: 128 * K, isHosted: true, ...extra },
  })

  test('/context lists the presets and default, summarized against the config value', () => {
    const items = menuItems(
      'context ',
      () => [],
      () => context(128 * K),
    )
    expect(items.map((i) => i.label)).toEqual([
      '16k',
      '32k',
      '48k',
      '64k',
      '96k',
      '128k',
      'default',
    ])
    expect(items.map((i) => i.name)).toContain('context 64k')
    expect(items.find((i) => i.label === '16k')?.summary).toBe(
      'an eighth of 128k · compacts sooner, cheaper turns',
    )
    expect(items.find((i) => i.label === '128k')).toMatchObject({
      summary: 'the config value',
      isCurrent: true,
    })
    expect(items.filter((i) => i.isCurrent)).toHaveLength(1)
  })

  test('a size over the server slot says it is refused; a partial word filters', () => {
    const items = menuItems(
      'context 9',
      () => [],
      () => context(64 * K, { configured: 64 * K, serverSlot: 64 * K }),
    )
    expect(items.map((i) => i.label)).toEqual(['96k'])
    expect(items[0]?.summary).toBe("over the server's 64k slot · refused")
  })

  test('an off-preset size marks default when it is the config value', () => {
    const items = menuItems(
      'context ',
      () => [],
      () => context(100_000, { configured: 100_000 }),
    )
    expect(items.find((i) => i.isCurrent)?.label).toBe('default')
  })

  test('a harness-managed window offers nothing to pick', () => {
    expect(
      menuItems(
        'context ',
        () => [],
        () => ({}),
      ),
    ).toEqual([])
  })

  test('/think lists its levels, the current one marked', () => {
    const items = menuItems(
      'think ',
      () => [],
      () => ({
        thinking: { level: 'off' as const, source: 'session' as const },
      }),
    )
    expect(items.map((i) => i.label)).toEqual(['on', 'default', 'off', 'low', 'medium', 'high'])
    expect(items.find((i) => i.isCurrent)?.label).toBe('off')
  })

  test('/context completes its presets with Tab', () => {
    expect(complete('/context 1').candidates).toEqual(['16k', '128k'])
  })
})
