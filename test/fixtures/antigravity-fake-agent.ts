#!/usr/bin/env bun
/**
 * Stands in for Google's agy_acp_server in the antigravity backend tests. Behaves the way the
 * real one does where egirl cares: chatter on stdout, `authenticate` that prints a sign-in link
 * and blocks while signed out, a `model` session config option, and `interaction_` questions sent
 * as permission requests. `$GEMINI_HOME/mode` picks signed-in or signed-out.
 */
import * as acp from '@agentclientprotocol/sdk'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { Readable, Writable } from 'stream'

const home = process.env.GEMINI_HOME ?? ''
const modeFile = join(home, 'mode')
const mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8').trim() : 'signed-in'
const settings = readFileSync(join(home, 'antigravity-acp', 'settings.json'), 'utf8')
let model = 'gemini-3-flash'

// Not JSON-RPC: the client must keep this away from its parser.
process.stdout.write('Starting Antigravity ACP server\n')

const select = (sessionId: string) => ({
  sessionId,
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      type: 'select' as const,
      currentValue: model,
      options: [
        { value: 'gemini-3-flash', name: 'Flash' },
        { value: 'gemini-3-pro', name: 'Pro' },
      ],
    },
  ],
})

acp
  .agent({ name: 'fake-agy' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    authMethods: [{ id: 'oauth-personal', name: 'Google sign-in' }],
  }))
  .onRequest('authenticate', ({ params }) => {
    if (params.methodId !== 'oauth-personal') throw new Error(`unexpected ${params.methodId}`)
    if (mode === 'signed-in') return {}
    process.stdout.write(
      'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2F\n',
    )
    return new Promise<acp.AuthenticateResponse>(() => {})
  })
  .onRequest('session/new', () => select('agy-1'))
  .onRequest('session/set_config_option', ({ params }) => {
    if (params.configId === 'model') model = String(params.value)
    return { configOptions: select('agy-1').configOptions }
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const options: acp.PermissionOption[] = [
      { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
      { optionId: 'no', name: 'No', kind: 'reject_once' },
    ]
    const ask = (toolCallId: string) =>
      client.request('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId, title: toolCallId, kind: 'execute' },
        options,
      })
    const question = await ask('interaction_1')
    const permission = await ask('tc-1')
    const picked = (r: acp.RequestPermissionResponse) =>
      r.outcome.outcome === 'selected' ? r.outcome.optionId : 'cancelled'
    const report = {
      argv: process.argv.slice(2),
      auth: JSON.parse(settings).auth.type,
      fileStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE,
      model,
      question: picked(question),
      permission: picked(permission),
    }
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(report) },
      },
    })
    return { stopReason: 'end_turn' }
  })
  .connect(
    acp.ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
    ),
  )
