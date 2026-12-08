import { describe, expect, test } from 'bun:test'
import { menuItems } from '../../src/channels/cli-complete'
import { visibleWidth } from '../../src/channels/cli-line'
import { createSlashMenu, type MenuItem } from '../../src/channels/cli-menu'

const ITEMS: MenuItem[] = [
  { name: 'status', summary: 'busy or idle' },
  { name: 'stats', summary: 'numbers' },
  { name: 'settings', summary: 'config' },
  { name: 'help', summary: 'commands' },
]

/** A line like readline's: typing sets text with the cursor at the end. */
function setup(history: string[] = ['older']) {
  const line = { text: '', cursor: 0, history }
  const menu = createSlashMenu((p) => ITEMS.filter((i) => i.name.startsWith(p)), {
    text: () => line.text,
    cursor: () => line.cursor,
    set(t) {
      line.text = t
      line.cursor = t.length
    },
    history: () => line.history,
    setHistory(h) {
      line.history = h
    },
  })
  const type = (t: string, key?: { name?: string }) => {
    line.text = t
    line.cursor = t.length
    const consumed = menu.onKey(key)
    menu.sync(true)
    return consumed
  }
  const press = (name: string) => {
    const consumed = menu.onKey({ name })
    menu.sync(true)
    return consumed
  }
  return { line, menu, type, press }
}

describe('createSlashMenu', () => {
  test('opens on a slash word and lists the matches with a hint row', () => {
    const { menu, type } = setup()
    type('/s')
    expect(menu.isOpen).toBe(true)
    const rows = menu.rows(80)
    expect(rows).toHaveLength(4)
    expect(rows[0]).toContain('/status')
    expect(rows[3]).toContain('esc closes')
  })

  test('stays shut for prose, after a space, and with no match', () => {
    const { menu, type } = setup()
    for (const t of ['hello', '/status on', '/zzz']) {
      type(t)
      expect(menu.isOpen).toBe(false)
    }
  })

  test('↓ picks a row and Enter sends it, recorded in the real history', () => {
    const { menu, type, press, line } = setup()
    type('/s')
    expect(line.history).toEqual([])
    expect(press('down')).toBe(true)
    expect(press('down')).toBe(true)
    expect(menu.onEnter('/s')).toBe('/stats')
    expect(menu.isOpen).toBe(false)
    expect(line.history).toEqual(['/stats', 'older'])
  })

  test('Enter without a pick sends what was typed', () => {
    const { menu, type, line } = setup()
    type('/st')
    expect(menu.onEnter('/st')).toBe('/st')
    expect(line.history).toEqual(['/st', 'older'])
  })

  test('↑ from no pick wraps to the last row; Tab puts the pick on the line', () => {
    const { type, press, line, menu } = setup()
    type('/s')
    press('up')
    expect(press('tab')).toBe(true)
    expect(line.text).toBe('/settings ')
    expect(menu.isOpen).toBe(false)
  })

  test('Tab without a pick is left to completion', () => {
    const { type, press } = setup()
    type('/s')
    expect(press('tab')).toBe(false)
  })

  test('Esc closes it until the line changes, and is not passed on', () => {
    const { menu, type, press } = setup()
    type('/s')
    expect(press('escape')).toBe(true)
    expect(menu.isOpen).toBe(false)
    expect(menu.onKey({ name: 'escape' })).toBe(false)
    type('/st')
    expect(menu.isOpen).toBe(true)
  })

  test('a line recalled from history does not open it', () => {
    const { menu, type } = setup()
    type('/status', { name: 'up' })
    expect(menu.isOpen).toBe(false)
  })

  test('the history comes back when it closes', () => {
    const { type, line } = setup(['a', 'b'])
    type('/s')
    expect(line.history).toEqual([])
    type('/s ')
    expect(line.history).toEqual(['a', 'b'])
  })

  test('more matches than rows: a window around the pick and a count', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `c${i}`, summary: 's' }))
    const line = { text: '/c', cursor: 2, history: [] as string[] }
    const menu = createSlashMenu(() => many, {
      text: () => line.text,
      cursor: () => line.cursor,
      set() {},
      history: () => line.history,
      setHistory(h) {
        line.history = h
      },
    })
    menu.sync(true)
    expect(menu.rows(80).at(-1)).toContain('4 more')
    for (let i = 0; i < 8; i++) menu.onKey({ name: 'down' })
    const rows = menu.rows(80)
    expect(rows.some((r) => r.includes('› /c7'))).toBe(true)
    expect(rows.some((r) => r.includes('/c0'))).toBe(false)
  })

  test('rows fit the terminal width', () => {
    const { menu, type } = setup()
    type('/s')
    expect(menu.rows(20).every((r) => visibleWidth(r) <= 19)).toBe(true)
  })
})

describe('argument menus', () => {
  const K = 1024
  const state = () => ({
    context: {
      length: 64 * K,
      source: 'command' as const,
      configured: 128 * K,
      serverSlot: 128 * K,
      isHosted: false,
    },
    thinking: { level: 'high' as const, source: 'session' as const },
  })

  function setupArgs() {
    const line = { text: '', cursor: 0, history: [] as string[] }
    const menu = createSlashMenu((p) => menuItems(p, () => [], state), {
      text: () => line.text,
      cursor: () => line.cursor,
      set(t) {
        line.text = t
        line.cursor = t.length
      },
      history: () => line.history,
      setHistory(h) {
        line.history = h
      },
    })
    const type = (t: string) => {
      line.text = t
      line.cursor = t.length
      menu.onKey(undefined)
      menu.sync(true)
    }
    const press = (name: string) => {
      const consumed = menu.onKey({ name })
      menu.sync(true)
      return consumed
    }
    return { line, menu, type, press }
  }

  test('`/context ` lists the presets with what each does, the current one marked', () => {
    const { menu, type } = setupArgs()
    type('/context ')
    expect(menu.isOpen).toBe(true)
    const rows = menu.rows(120).map(stripAnsi)
    expect(rows[0]).toContain('16k')
    expect(rows.find((r) => r.includes('64k '))).toContain(
      'half of 128k · compacts sooner, cheaper turns · ● now',
    )
    expect(rows.filter((r) => r.includes('● now'))).toHaveLength(1)
  })

  test('↓ picks, Tab puts it on the line, Enter sends `/context <size>`', () => {
    const { line, menu, type, press } = setupArgs()
    type('/context 6')
    expect(press('down')).toBe(true)
    expect(press('tab')).toBe(true)
    expect(line.text).toBe('/context 64k ')
    // A second word closes it again.
    expect(menu.isOpen).toBe(false)
    type('/context ')
    press('down')
    expect(menu.onEnter('/context ')).toBe('/context 16k')
  })

  test('`/queue ` lists edit, drop and clear with what each does', () => {
    const { menu, type } = setupArgs()
    type('/queue ')
    const rows = menu.rows(120).map(stripAnsi)
    expect(rows[0]).toContain('edit')
    expect(rows[0]).toContain('/queue edit N')
    expect(rows[1]).toContain('drop')
    expect(rows[2]).toContain('clear')
    expect(rows[2]).toContain('drop every queued message')
  })

  test('commands without declared choices open no argument menu', () => {
    const { menu, type } = setupArgs()
    type('/status ')
    expect(menu.isOpen).toBe(false)
    type('/tasks ')
    expect(menu.isOpen).toBe(false)
  })
})

const stripAnsi = (s: string): string => s.replace(new RegExp(`${'\x1b'}\\[[0-9;]*m`, 'g'), '')
