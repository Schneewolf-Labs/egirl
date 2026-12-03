/**
 * An ACP agent that, on a prompt, writes a "started" file and then works until a gate file
 * appears (argv: <started path> <gate path>), then answers "built it". Stands in for a code
 * agent's long run in the session-mutex release tests.
 */
import * as acp from '@agentclientprotocol/sdk'
import { existsSync, writeFileSync } from 'fs'
import { Readable, Writable } from 'stream'

const [startedPath, gatePath] = process.argv.slice(2) as [string, string]

acp
  .agent({ name: 'gated' })
  .onRequest('initialize', () => ({ protocolVersion: acp.PROTOCOL_VERSION }))
  .onRequest('session/new', () => ({ sessionId: 'gated-1' }))
  .onRequest('session/prompt', async ({ params, client }) => {
    writeFileSync(startedPath, 'started')
    while (!existsSync(gatePath)) await new Promise((r) => setTimeout(r, 10))
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'built it' },
      },
    })
    return { stopReason: 'end_turn' }
  })
  .onNotification('session/cancel', () => {})
  .connect(
    acp.ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
    ),
  )
