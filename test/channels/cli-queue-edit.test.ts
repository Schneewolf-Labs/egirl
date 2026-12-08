/**
 * ↑ on an empty line takes back the last queued message to edit; Enter requeues it where it
 * was, Esc keeps the original. Keys go through a stand-in for readline (which moves through its
 * history before the handler sees the key) and then the editor and the slash menu, in the order
 * `cli-input.ts` runs them.
 */

import { describe, expect, test } from 'bun:test'
import { menuItems } from '../../src/channels/cli-complete'
import { createSlashMenu } from '../../src/channels/cli-menu'
import { createQueueEditor, QUEUE_HINT } from '../../src/channels/cli-queue-edit'
import { SessionController } from '../../src/session/controller'

function setup(opts: { queue?: string[]; history?: string[] } = {}) {
  const session = new SessionController()
  for (const t of opts.queue ?? ['first', 'second']) session.enqueue(t)
  const state = { busy: true }
  // readline: the line, its history (newest first) and where ↑ has got to in it.
  const rl = { line: '', history: [...(opts.history ?? ['older'])], at: -1 }
  const readlineKey = (name: string): void => {
    if (name === 'up' && rl.at < rl.history.length - 1) rl.line = rl.history[++rl.at] ?? ''
    if (name === 'down' && rl.at > 0) rl.line = rl.history[--rl.at] ?? ''
    if (name === 'backspace') rl.line = rl.line.slice(0, -1)
  }
  const line = {
    text: () => rl.line,
    cursor: () => rl.line.length,
    set(text: string) {
      rl.line = text
    },
    history: () => rl.history,
    setHistory(history: string[]) {
      rl.history = history
    },
  }
  const notices: string[] = []
  const sent: string[] = []
  let interrupts = 0
  const menu = createSlashMenu((p) => menuItems(p), line)
  const editor = createQueueEditor(
    {
      peek: () => session.peek(),
      removeAt: (i) => session.removeAt(i),
      insertAt: (i, m) => session.insertAt(i, m),
      isBusy: () => state.busy,
    },
    { ...line, historyUp: () => readlineKey('up') },
    (text) => notices.push(text),
  )
  const isFree = (): boolean => !menu.isOpen
  // After every key and every redraw (a status tick, a notice).
  const paint = (): void => editor.sync(isFree())
  const handle = (key: { name?: string } | undefined): void => {
    if (editor.onKey(key, isFree())) {
      menu.sync(true)
      paint()
      return
    }
    const isMenuKey = menu.onKey(key)
    menu.sync(true)
    if (!isMenuKey && key?.name === 'escape') interrupts++
    paint()
  }
  const press = (name: string): void => {
    readlineKey(name)
    handle({ name })
  }
  const type = (text: string): void => {
    rl.line = text
    handle(undefined)
  }
  const enter = (): void => {
    const typed = rl.line
    rl.line = ''
    rl.at = -1
    if (typed && rl.history[0] !== typed) rl.history.unshift(typed)
    const chosen = menu.isOpen ? menu.onEnter(typed) : typed
    if (!editor.onEnter(chosen) && chosen.trim()) sent.push(chosen)
    paint()
  }
  paint()
  const queued = (): string[] => session.peek().map((m) => m.text)
  return {
    session,
    state,
    rl,
    editor,
    menu,
    notices,
    sent,
    press,
    type,
    enter,
    paint,
    queued,
    interrupts: () => interrupts,
  }
}

describe('↑ takes back the last queued message', () => {
  test('↑ on the empty line puts the most recent message on it, out of the queue', () => {
    const t = setup()
    t.press('up')
    expect(t.rl.line).toBe('second')
    expect(t.queued()).toEqual(['first'])
    expect(t.editor.editing).toBe(2)
  })

  test('Enter requeues the edited text where it was', () => {
    const t = setup({ queue: ['first', 'second'] })
    t.press('up')
    t.type('second, edited')
    t.enter()
    expect(t.queued()).toEqual(['first', 'second, edited'])
    expect(t.sent).toEqual([])
    expect(t.notices.at(-1)).toContain('requeued #2: second, edited')
    expect(t.editor.editing).toBeUndefined()
  })

  test('Esc puts the original back unchanged and does not interrupt the turn', () => {
    const t = setup()
    const original = t.session.peek()[1]
    t.press('up')
    t.type('half an edit')
    t.press('escape')
    expect(t.queued()).toEqual(['first', 'second'])
    expect(t.session.peek()[1]).toBe(original)
    expect(t.rl.line).toBe('')
    expect(t.interrupts()).toBe(0)
    expect(t.notices.at(-1)).toContain('kept queued #2 unchanged')
  })

  test('↑ again on the pulled line is history, not the next message', () => {
    const t = setup()
    t.press('up')
    t.press('up')
    expect(t.queued()).toEqual(['first'])
    expect(t.rl.line).toBe('older')
    expect(t.editor.editing).toBe(2)
  })

  test('after a requeue, ↑ on the empty line takes the most recent again', () => {
    const t = setup({ queue: ['a', 'b', 'c'] })
    t.press('up')
    t.type('c2')
    t.enter()
    t.press('up')
    expect(t.rl.line).toBe('c2')
    t.press('escape')
    expect(t.queued()).toEqual(['a', 'b', 'c2'])
  })

  test('Enter on a line emptied by the edit keeps the original', () => {
    const t = setup()
    t.press('up')
    t.type('')
    t.enter()
    expect(t.queued()).toEqual(['first', 'second'])
    expect(t.sent).toEqual([])
  })

  test('a command typed over the edit runs, and the original goes back first', () => {
    const t = setup()
    t.press('up')
    t.type('/status')
    t.enter()
    expect(t.queued()).toEqual(['first', 'second'])
    expect(t.sent).toEqual(['/status'])
  })

  test('the turn finished and the queue drained: Enter sends as usual', () => {
    const t = setup({ queue: ['only'] })
    t.press('up')
    t.state.busy = false
    t.type('only, edited')
    t.enter()
    expect(t.sent).toEqual(['only, edited'])
    expect(t.queued()).toEqual([])
  })

  test('the queue drained into the next turn: Enter queues it at the end', () => {
    const t = setup({ queue: ['a', 'b'] })
    t.press('up')
    t.session.drain()
    t.session.enqueue('typed meanwhile')
    t.type('b2')
    t.enter()
    expect(t.queued()).toEqual(['typed meanwhile', 'b2'])
  })

  test('an edited harness turn is the user’s; an unchanged one keeps its mark', () => {
    const t = setup({ queue: [] })
    t.session.enqueue('continue', { isHarnessTurn: true })
    t.paint()
    t.press('up')
    t.enter()
    expect(t.session.peek()[0]?.isHarnessTurn).toBe(true)
    t.press('up')
    t.type('continue, but test first')
    t.enter()
    expect(t.session.peek()[0]?.isHarnessTurn).toBeUndefined()
  })
})

describe('↑ is history otherwise', () => {
  test('with nothing queued', () => {
    const t = setup({ queue: [] })
    t.press('up')
    expect(t.rl.line).toBe('older')
    expect(t.editor.editing).toBeUndefined()
  })

  test('with text on the line', () => {
    const t = setup()
    t.type('hel')
    t.press('up')
    expect(t.rl.line).toBe('older')
    expect(t.queued()).toEqual(['first', 'second'])
  })

  test('the history is only swapped out while ↑ would take a message', () => {
    const t = setup()
    expect(t.rl.history).toEqual([])
    t.type('x')
    expect(t.rl.history).toEqual(['older'])
    t.press('backspace')
    expect(t.rl.history).toEqual([])
    t.session.clearQueue()
    t.paint()
    expect(t.rl.history).toEqual(['older'])
  })

  test('the queue drained after the line was armed: ↑ still recalls history', () => {
    const t = setup()
    t.session.drain()
    t.press('up')
    expect(t.rl.line).toBe('older')
    expect(t.rl.history).toEqual(['older'])
  })
})

describe('the slash menu wins', () => {
  test('↑ with the menu open picks a row and leaves the queue alone', () => {
    const t = setup()
    t.type('/q')
    expect(t.menu.isOpen).toBe(true)
    t.press('up')
    expect(t.queued()).toEqual(['first', 'second'])
    expect(t.menu.onEnter('/q')).toBe('/queue')
  })

  test('Esc with the menu open closes it; the edit stays held', () => {
    const t = setup()
    t.press('up')
    t.type('/q')
    expect(t.menu.isOpen).toBe(true)
    t.press('escape')
    expect(t.menu.isOpen).toBe(false)
    expect(t.editor.editing).toBe(2)
    expect(t.queued()).toEqual(['first'])
  })

  test('opening and closing the menu keeps the real history', () => {
    const t = setup()
    t.type('/')
    t.press('backspace')
    t.type('x')
    expect(t.rl.history).toEqual(['older'])
  })

  test('a pulled line that starts with a slash does not open the menu', () => {
    const t = setup({ queue: ['/etc/hosts is wrong'] })
    t.press('up')
    expect(t.rl.line).toBe('/etc/hosts is wrong')
    expect(t.menu.isOpen).toBe(false)
  })
})

describe('/queue edit N and the hint', () => {
  test('edit(N) takes that message; Enter requeues it at N', () => {
    const t = setup({ queue: ['a', 'b', 'c'] })
    expect(t.editor.edit(0)).toBe(true)
    expect(t.rl.line).toBe('a')
    t.type('A')
    t.enter()
    expect(t.queued()).toEqual(['A', 'b', 'c'])
    expect(t.editor.edit(5)).toBe(false)
  })

  test('edit(N) while editing another puts that one back first', () => {
    const t = setup({ queue: ['a', 'b', 'c'] })
    t.editor.edit(2)
    t.editor.edit(0)
    expect(t.queued()).toEqual(['b', 'c'])
    expect(t.rl.line).toBe('a')
  })

  test('the hint shows while a turn runs with something queued and the line empty', () => {
    const t = setup()
    expect(t.editor.hint()).toBe(QUEUE_HINT)
    t.type('x')
    expect(t.editor.hint()).toBeUndefined()
    t.press('backspace')
    t.state.busy = false
    expect(t.editor.hint()).toBeUndefined()
  })
})
