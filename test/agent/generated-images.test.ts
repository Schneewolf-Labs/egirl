import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { AgentLoop } from '../../src/agent/loop'
import { ClaudeOperator, type QueryFn } from '../../src/operator/claude'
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
    const query = ((params: { options: Options }) => {
      const servers = params.options.mcpServers as Record<string, { instance: McpServer }>
      const server = servers.egirl?.instance
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as unknown as SDKMessage
        if (!server) throw new Error('no egirl MCP server')
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await server.connect(serverSide)
        const client = new Client({ name: 'fake-claude', version: '1' })
        await client.connect(clientSide)
        await client.callTool({ name: 'picture', arguments: {} })
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done.',
          num_turns: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
        } as unknown as SDKMessage
      })()
    }) as unknown as QueryFn
    const entries = new Map<string, string>()
    const op = new ClaudeOperator({
      config: makeConfig(makeWorkspace()),
      toolExecutor: executorWithPicture(),
      sessionId: 'chat:images',
      localProvider: {
        name: 'stub',
        chat: async () => stubResponse(),
      },
      sessions: {
        get: (k) => entries.get(k),
        set: (k, v) => void entries.set(k, v),
        delete: (k) => void entries.delete(k),
      },
      queryFn: query,
    })
    const response = await op.run('draw')
    expect(response.content).toBe(`Done.\n\n![generated image](${PATH})`)
  })
})
