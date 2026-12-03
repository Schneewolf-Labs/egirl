import { describe, expect, test } from 'bun:test'
import { SessionMutex } from '../../src/agent/session-mutex'

/**
 * SessionMutex.hold(): a tool phase's lease, which its tools let go of during external waits.
 * The lock is there so two sessions' tools never race on the workspace (c0b2572, 67717b4); a
 * wait on a human, a peer or a code agent's process touches none of that, and holding the lock
 * across it stalled every other session for up to 30 minutes.
 */

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('SessionMutex.hold', () => {
  test('a released wait lets another phase run at once, and resumes after it with the lock', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const reply = gate()

    const a = mutex.hold((lock) =>
      lock.track(async () => {
        order.push('A starts')
        await lock.releaseDuring(() => reply.promise)
        order.push(`A resumes (locked=${mutex.isLocked()})`)
        return 'A'
      }),
    )
    await tick()
    expect(mutex.isLocked()).toBe(false)

    const b = await mutex.hold((lock) =>
      lock.track(async () => {
        order.push('B runs')
        return 'B'
      }),
    )
    expect(b).toBe('B')

    reply.open()
    expect(await a).toBe('A')
    expect(order).toEqual(['A starts', 'B runs', 'A resumes (locked=true)'])
    expect(mutex.isLocked()).toBe(false)
  })

  test('the resuming phase queues FIFO behind a phase that took the lock meanwhile', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const reply = gate()
    const bWork = gate()

    const a = mutex.hold((lock) =>
      lock.track(async () => {
        await lock.releaseDuring(() => reply.promise)
        order.push('A after wait')
      }),
    )
    await tick()
    const b = mutex.hold((lock) =>
      lock.track(async () => {
        order.push('B working')
        await bWork.promise
        order.push('B done')
      }),
    )
    await tick()
    reply.open()
    await tick()
    // A's wait is over but B holds the lock: A must not run yet.
    expect(order).toEqual(['B working'])
    const c = mutex.hold(async () => {
      order.push('C')
    })
    bWork.open()
    await Promise.all([a, b, c])
    // A queued before C, so A gets the lock first.
    expect(order).toEqual(['B working', 'B done', 'A after wait', 'C'])
    expect(mutex.isLocked()).toBe(false)
  })

  test('two phases doing real work are still serialized', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const write = (name: string) =>
      mutex.hold((lock) =>
        lock.track(async () => {
          order.push(`${name} start`)
          await tick()
          order.push(`${name} end`)
        }),
      )
    await Promise.all([write('A'), write('B')])
    expect(order).toEqual(['A start', 'A end', 'B start', 'B end'])
  })

  test('a call still working in the same phase keeps the lock while another call waits', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const reply = gate()
    const work = gate()

    const a = mutex.hold((lock) =>
      Promise.all([
        lock.track(() => lock.releaseDuring(() => reply.promise)),
        lock.track(async () => {
          await work.promise
          order.push('A write done')
        }),
      ]),
    )
    await tick()
    expect(mutex.isLocked()).toBe(true)
    const b = mutex.hold(async () => {
      order.push('B')
    })
    await tick()
    expect(order).toEqual([])

    // Once the working call ends, only the wait is left: the lock goes to B.
    work.open()
    await b
    expect(order).toEqual(['A write done', 'B'])
    reply.open()
    await a
    expect(mutex.isLocked()).toBe(false)
  })

  test('two waits in one phase share one release and one reacquire', async () => {
    const mutex = new SessionMutex()
    const first = gate()
    const second = gate()
    const a = mutex.hold((lock) =>
      Promise.all([
        lock.track(() => lock.releaseDuring(() => first.promise)),
        lock.track(() => lock.releaseDuring(() => second.promise)),
      ]),
    )
    await tick()
    expect(mutex.isLocked()).toBe(false)
    first.open()
    await tick()
    // The first call took the lock back and ended, so only a wait is left: released again.
    expect(mutex.isLocked()).toBe(false)
    expect(await mutex.hold(async () => 'B')).toBe('B')
    second.open()
    await a
    expect(mutex.isLocked()).toBe(false)
    expect(await mutex.hold(async () => 'free')).toBe('free')
  })

  test('a wait that fails (an aborted run) takes the lock back and gives it up cleanly', async () => {
    const mutex = new SessionMutex()
    const controller = new AbortController()
    const a = mutex.hold((lock) =>
      lock.track(() =>
        lock.releaseDuring(
          () =>
            new Promise<void>((_, reject) => {
              controller.signal.addEventListener('abort', () => reject(new Error('aborted')))
            }),
        ),
      ),
    )
    await tick()
    const bWork = gate()
    const b = mutex.hold(async () => {
      await bWork.promise
      return 'B'
    })
    controller.abort()
    await tick()
    // A cannot finish while B holds the lock, and B was not disturbed.
    expect(mutex.pending).toBe(1)
    bWork.open()
    expect(await b).toBe('B')
    await expect(a).rejects.toThrow('aborted')
    expect(mutex.isLocked()).toBe(false)
    expect(mutex.pending).toBe(0)
    expect(await mutex.hold(async () => 'next')).toBe('next')
  })

  test('the acquire timeout still fails a phase queued behind real work', async () => {
    const mutex = new SessionMutex(30)
    const work = gate()
    const holder = mutex.hold((lock) => lock.track(() => work.promise))
    await expect(mutex.hold(async () => 'never')).rejects.toThrow('Timed out')
    work.open()
    await holder
    expect(mutex.isLocked()).toBe(false)
  })

  test('a reacquire that times out fails the call without releasing a lock it does not hold', async () => {
    const mutex = new SessionMutex(30)
    const reply = gate()
    const bWork = gate()
    const a = mutex.hold((lock) => lock.track(() => lock.releaseDuring(() => reply.promise)))
    await tick()
    const b = mutex.hold(() => bWork.promise.then(() => 'B'))
    reply.open()
    await expect(a).rejects.toThrow('Timed out')
    // B still holds the lock: A's failure must not have released it from under B.
    expect(mutex.isLocked()).toBe(true)
    bWork.open()
    expect(await b).toBe('B')
    expect(mutex.isLocked()).toBe(false)
  })
})
