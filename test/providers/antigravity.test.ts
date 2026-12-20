import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import { loadConfig } from '../../src/config'
import { createAntigravityProvider } from '../../src/providers/antigravity'
import { inProcess, streamPair } from '../acp/helpers'

function withConfig<T>(path: string, fn: () => T): T {
  const prev = process.env.EGIRL_CONFIG
  process.env.EGIRL_CONFIG = path
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = prev
  }
}

function makeAgent(opts: {
  reply?: string
  stopReason?: acp.StopReason
  offeredModels?: string[]
  requestPermission?: boolean
  onModelSet?: (model: string) => void
  onPrompt?: (text: string) => void
  onPermissionOutcome?: (outcome: acp.RequestPermissionResponse['outcome']) => void
}): acp.AgentApp {
  return acp
    .agent({ name: 'fake-agy' })
    .onRequest('initialize', async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {},
      agentInfo: { name: 'fake-agy', version: '1.0.0' },
    }))
    .onRequest('authenticate', async () => ({}))
    .onRequest('session/new', async () => ({
      sessionId: 'sess-1',
      ...(opts.offeredModels && {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select' as const,
            currentValue: opts.offeredModels[0] ?? 'default',
            options: opts.offeredModels.map((value) => ({ value, name: value })),
          },
        ],
      }),
    }))
    .onRequest('session/set_config_option', async ({ params }) => {
      if (params.configId === 'model') opts.onModelSet?.(String(params.value))
      return { configOptions: [] }
    })
    .onRequest('session/prompt', async ({ params, client }) => {
      const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('')
      opts.onPrompt?.(text)
      if (opts.requestPermission) {
        const res = await client.request('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Write file', kind: 'edit' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        })
        opts.onPermissionOutcome?.(res.outcome)
      }
      if (opts.reply) {
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: opts.reply },
          },
        })
      }
      return { stopReason: opts.stopReason ?? 'end_turn' }
    })
}

describe('createAntigravityProvider', () => {
  test('runs a text-only ACP turn, sets model when requested, and closes cleanly', async () => {
    let seenModel: string | undefined
    let seenPrompt: string | undefined
    const fake = inProcess(() =>
      makeAgent({
        reply: 'Summary result',
        offeredModels: ['gemini-3-flash', 'gemini-3-pro'],
        onModelSet: (m) => {
          seenModel = m
        },
        onPrompt: (p) => {
          seenPrompt = p
        },
      }),
    )

    const provider = createAntigravityProvider({
      binary: '/fake/agy_acp_server.par',
      home: '/fake/home',
      model: 'gemini-3-pro',
      connect: fake.connect,
    })

    expect(provider.name).toBe('antigravity:gemini-3-pro')
    let streamed = ''
    const res = await provider.chat({
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Summarize this.' },
      ],
      onToken: (tok) => {
        streamed += tok
      },
    })

    expect(res.content).toBe('Summary result')
    expect(res.model).toBe('gemini-3-pro')
    expect(streamed).toBe('Summary result')
    expect(seenModel).toBe('gemini-3-pro')
    expect(seenPrompt).toBe('Be brief.\n\nSummarize this.')
    expect(fake.spawned[0]?.cwd).toBe(tmpdir())
    expect(fake.closes).toEqual([true])
  })

  test('rejects any permission request during side work', async () => {
    let outcome: acp.RequestPermissionResponse['outcome'] | undefined
    const fake = inProcess(() =>
      makeAgent({
        reply: 'Done without tools',
        requestPermission: true,
        onPermissionOutcome: (o) => {
          outcome = o
        },
      }),
    )

    const provider = createAntigravityProvider({
      binary: '/fake/agy_acp_server.par',
      home: '/fake/home',
      connect: fake.connect,
    })

    const res = await provider.chat({
      messages: [{ role: 'user', content: 'Classify this.' }],
    })

    expect(res.content).toBe('Done without tools')
    expect(outcome).toEqual({ outcome: 'selected', optionId: 'reject' })
  })

  test('fails fast when authenticate prints a Google sign-in link', async () => {
    const connect = (
      _command: string[],
      _cwd: string,
      opts?: { onText?: (chunk: string) => void },
    ) => {
      const { client, agent } = streamPair()
      const connection = acp
        .agent({ name: 'signed-out' })
        .onRequest('initialize', async () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: {},
        }))
        .onRequest('authenticate', async () => {
          opts?.onText?.(
            'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?x=1\n',
          )
          return await new Promise<never>(() => {})
        })
        .connect(agent)
      return {
        stream: client,
        stderr: () => '',
        async close() {
          connection.close()
        },
      }
    }

    const provider = createAntigravityProvider({
      binary: '/fake/agy_acp_server.par',
      home: '/fake/home',
      connect,
    })

    await expect(provider.chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      'egirl antigravity login',
    )
  })

  test('config validation for [local] provider = "antigravity"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egirl-agy-cfg-'))
    try {
      const valid = join(dir, 'valid.toml')
      writeFileSync(
        valid,
        [
          `[workspace]`,
          `path = ${JSON.stringify(join(dir, 'ws'))}`,
          `[operator]`,
          `provider = "antigravity"`,
          `antigravity_path = "/fake/agy_acp_server.par"`,
          `[local]`,
          `provider = "antigravity"`,
        ].join('\n'),
      )
      const cfg = withConfig(valid, () => loadConfig())
      expect(cfg.operator?.provider).toBe('antigravity')
      expect(cfg.local.isAntigravity).toBe(true)
      expect(cfg.local.model).toBe('')

      const invalid = join(dir, 'invalid.toml')
      writeFileSync(
        invalid,
        [
          `[workspace]`,
          `path = ${JSON.stringify(join(dir, 'ws'))}`,
          `[local]`,
          `provider = "antigravity"`,
        ].join('\n'),
      )
      expect(() => withConfig(invalid, () => loadConfig())).toThrow(
        '[local] provider = "antigravity" needs [operator] provider = "antigravity"',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
