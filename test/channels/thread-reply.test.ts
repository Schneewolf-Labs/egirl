/**
 * The thread tool as the spine offers it: only on a surface that can start a thread, and what the
 * model is told when the thread is started, refused, or named nothing.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentLoopOptions } from '../../src/agent/types'
import { runTurn, type Surface } from '../../src/channels/spine'
import { THREAD_TOOL_NAME, type ThreadOutcome, threadTool } from '../../src/channels/thread-reply'
import type { Operator } from '../../src/operator/types'

function offeredBy(surface: Partial<Surface>): Promise<string[]> {
  let offered: string[] = []
  const agent = {
    async run(_text: string, options: AgentLoopOptions = {}) {
      offered = [...(options.extraTools?.keys() ?? [])]
      return { content: 'ok', provider: 'local' }
    },
    inject: () => false,
    isRunning: () => false,
  } as unknown as Operator
  const full: Surface = {
    channel: 'test',
    target: 't',
    maxLength: 2000,
    format: 'markdown',
    send: async () => {},
    ...surface,
  }
  return runTurn(agent, full, 'go').then(() => offered)
}

describe('thread tool', () => {
  test('offered only when the surface can start a thread', async () => {
    expect(await offeredBy({})).toEqual([])
    const thread = async (name: string): Promise<ThreadOutcome> => ({ isMoved: true, name })
    expect(await offeredBy({ thread })).toEqual([THREAD_TOOL_NAME])
  })

  test('says where the reply goes, or that it stays put', async () => {
    const moved = threadTool(async (name) => ({ isMoved: true, name }))
    const ok = await moved.execute({ name: ' logs ' }, '/tmp')
    expect(ok.success).toBe(true)
    expect(ok.output).toContain('Started the thread "logs"')

    const refused = threadTool(async () => ({ isMoved: false, reason: 'no permission' }))
    const no = await refused.execute({ name: 'logs' }, '/tmp')
    expect(no.success).toBe(false)
    expect(no.output).toContain('no permission')
    expect(no.output).toContain('stays in the channel')

    const unnamed = await moved.execute({}, '/tmp')
    expect(unnamed.success).toBe(false)
  })
})
