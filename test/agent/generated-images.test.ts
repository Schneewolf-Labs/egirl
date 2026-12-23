import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentLoop } from '../../src/agent/loop'
import { HostedSession } from '../../src/operator/hosted'
import type { Operator } from '../../src/operator/types'
import type { LLMProvider } from '../../src/providers/types'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace, stubResponse } from './helpers'

/**
 * Images a tool saves for the user (ToolResult.images, from generate_image / edit_image) are
 * named at the end of the run's reply as markdown images, the way a Codex operator's own are,
 * so Discord attaches them. Same on the local loop and on a hosted operator.
 */

const PATH = '/ws/images/qwen-abc-1.png'

function executorWithPicture() {
  const executor = createToolExecutor()
  executor.register({
    definition: {
      name: 'picture',
      description: 'makes a picture',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => ({ success: true, output: 'Generated 1 image', images: [PATH] }),
  })
  return executor
}

describe('generated images in the reply', () => {
  test('local loop: appended to the reply and streamed', async () => {
    let n = 0
    const provider: LLMProvider = {
      name: 'stub',
      async chat() {
        n++
        return n === 1
          ? stubResponse({
              tool_calls: [{ id: 'c1', name: 'picture', arguments: {} }],
              finish_reason: 'tool_calls',
            })
          : stubResponse({ content: 'Here you go!' })
      },
    }
    const loop = new AgentLoop({
      config: makeConfig(makeWorkspace()),
      toolExecutor: executorWithPicture(),
      localProvider: provider,
      sessionId: 'test:images',
    })
    const tokens: string[] = []
    const response = await loop.run('draw', { events: { onToken: (t) => tokens.push(t) } })
    expect(response.content).toBe(`Here you go!\n\n![generated image](${PATH})`)
    expect(tokens.join('')).toContain(`![generated image](${PATH})`)
  })

  test('local loop: not repeated when the reply already shows it', async () => {
    // The image the reply names is on disk, as generate_image leaves it.
    const ws = makeWorkspace()
    mkdirSync(join(ws, 'images'))
    writeFileSync(join(ws, 'images', 'qwen-abc-1.png'), 'png')
    let n = 0
    const provider: LLMProvider = {
      name: 'stub',
      async chat() {
        n++
        return n === 1
          ? stubResponse({
              tool_calls: [{ id: 'c1', name: 'picture', arguments: {} }],
              finish_reason: 'tool_calls',
            })
          : stubResponse({ content: 'Look: ![cat](images/qwen-abc-1.png)' })
      },
    }
    const loop = new AgentLoop({
      config: makeConfig(ws),
      toolExecutor: executorWithPicture(),
      localProvider: provider,
      sessionId: 'test:images-dup',
    })
    expect((await loop.run('draw')).content).toBe('Look: ![cat](images/qwen-abc-1.png)')
  })

  test('hosted operator: appended to the reply', async () => {
    const owner = { interrupt: () => false, inject: () => false } as unknown as Operator
    const session = new HostedSession(
      {
        config: makeConfig(makeWorkspace()),
        toolExecutor: executorWithPicture(),
        sessionId: 'chat:images',
        localProvider: {
          name: 'stub',
          chat: async () => stubResponse(),
        },
      },
      owner,
      'codex',
      128_000,
    )
    const response = await session.run('draw', {}, async (turn) => {
      await turn.callTool('picture', {})
      return { content: 'Done.', turns: 1, usage: { input_tokens: 1, output_tokens: 1 } }
    })
    expect(response.content).toBe(`Done.\n\n![generated image](${PATH})`)
  })
})
