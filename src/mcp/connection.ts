import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { sanitizedEnv } from '../util/env'
import { log } from '../util/logger'

/**
 * One MCP server's client, kept alive across that server's restarts.
 *
 * A streamable-HTTP server that restarts forgets every session id it issued, and answers the old
 * one with 404 ("Session not found") forever after. The spec says the client must then start a new
 * session; the SDK client does not, so without this a long-running instance lost the server's
 * tools until it was restarted itself.
 *
 * Retrying is only safe when the server provably did not run the call. A 404 for an unknown
 * session is that: the request was rejected before dispatch, so even `send_agent_message` can be
 * re-sent. A network failure or a timeout is not, since the message may already be delivered;
 * those calls fail as they are, and the connection is rebuilt on the *next* call instead.
 */

export interface McpServerConfig {
  name: string
  /** stdio: the command to spawn. */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** http: the endpoint to connect to. */
  url?: string
  headers?: Record<string, string>
  timeoutMs?: number
}

export interface McpConnection {
  name: string
  /** The current client; replaced when the session is re-established. */
  readonly client: Client
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>
  close(): Promise<void>
}

type Failure = 'session-gone' | 'connection-lost' | 'other'

/** Why a call failed, as far as deciding whether to reconnect and whether to retry. */
export function classifyFailure(error: unknown): Failure {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof StreamableHTTPError && error.code === 404) return 'session-gone'
  if (message.includes('Session not found')) return 'session-gone'
  // McpError covers timeouts and JSON-RPC errors from a live server: the session is fine.
  // Other HTTP statuses are the server answering, so the session is fine too.
  if (error instanceof McpError || error instanceof StreamableHTTPError) return 'other'
  // Anything else is the transport itself: refused, reset, or closed ("Not connected").
  return 'connection-lost'
}

/** Connect a fresh client to the server. Throws on failure. */
export async function openClient(server: McpServerConfig, timeoutMs?: number): Promise<Client> {
  const client = new Client({ name: 'egirl', version: '1.0.0' }, { capabilities: {} })
  const options = timeoutMs ? { timeout: timeoutMs } : undefined
  if (server.url) {
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: server.headers ? { headers: server.headers } : undefined,
    })
    await client.connect(transport, options)
  } else if (server.command) {
    const transport = new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      // Secrets are stripped the same way they are for the code agent; a server that needs a
      // token should be given it explicitly via `env`.
      env: { ...(sanitizedEnv() as Record<string, string>), ...(server.env ?? {}) },
    })
    await client.connect(transport, options)
  } else {
    throw new Error('server has neither url nor command')
  }
  return client
}

function sameNames(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i])
}

export function createConnection(
  server: McpServerConfig,
  initial: Client,
  toolNames: string[],
  timeoutMs: number,
): McpConnection {
  let current = initial
  // Bumped on every successful reconnect, so a call that failed on an old client knows someone
  // else already rebuilt it and retries on the new one instead of reconnecting again.
  let generation = 0
  let isStale = false
  let isClosed = false
  let reconnecting: Promise<void> | undefined
  // Calls in flight per client. A replaced client is closed once its last call settles, so a
  // reconnect started by one call does not cut off its siblings mid-request.
  const inFlight = new Map<Client, number>()
  const retired = new Set<Client>()

  const retire = (client: Client): void => {
    if (inFlight.has(client)) {
      retired.add(client)
      return
    }
    client.close().catch(() => {})
  }

  const reconnect = (reason: string): Promise<void> => {
    reconnecting ??= (async () => {
      isStale = true
      let next: Client
      try {
        next = await openClient(server, timeoutMs)
      } catch (error) {
        throw new Error(`Reconnect to '${server.name}' failed: ${(error as Error).message}`)
      }
      try {
        // Re-listing repopulates the SDK client's per-tool caches (output schemas, task tools).
        const listed = await next.listTools(undefined, { timeout: timeoutMs })
        const names = (listed.tools ?? []).map((t) => t.name)
        if (!sameNames(names, toolNames)) {
          log.warn(
            'mcp',
            `'${server.name}' now offers different tools (${names.join(', ')}); the agent keeps the set from startup until restart`,
          )
        }
      } catch (error) {
        await next.close().catch(() => {})
        throw new Error(
          `Reconnect to '${server.name}' failed listing tools: ${(error as Error).message}`,
        )
      }
      retire(current)
      current = next
      generation++
      isStale = false
      log.info('mcp', `Reconnected to '${server.name}' (${reason})`)
    })().finally(() => {
      reconnecting = undefined
    })
    return reconnecting
  }

  const invoke = async (
    client: Client,
    name: string,
    args: Record<string, unknown>,
    timeout: number,
  ): Promise<unknown> => {
    inFlight.set(client, (inFlight.get(client) ?? 0) + 1)
    try {
      return await client.callTool({ name, arguments: args }, undefined, { timeout })
    } finally {
      const left = (inFlight.get(client) ?? 1) - 1
      if (left > 0) {
        inFlight.set(client, left)
      } else {
        inFlight.delete(client)
        if (retired.delete(client)) client.close().catch(() => {})
      }
    }
  }

  return {
    name: server.name,
    get client() {
      return current
    },

    async callTool(name, args, timeout) {
      if (isClosed) throw new Error(`Connection to '${server.name}' is closed`)
      if (isStale) await reconnect('connection lost')

      const started = generation
      try {
        return await invoke(current, name, args, timeout)
      } catch (error) {
        const failure = classifyFailure(error)
        if (failure === 'connection-lost') isStale = true
        if (failure !== 'session-gone') throw error
      }

      // The server rejected the request before running it: safe to re-send once, even a
      // non-idempotent call.
      if (generation === started) await reconnect('session expired')
      try {
        return await invoke(current, name, args, timeout)
      } catch (error) {
        if (classifyFailure(error) !== 'other') isStale = true
        throw error
      }
    },

    async close() {
      isClosed = true
      await reconnecting?.catch(() => {})
      await Promise.all([current, ...retired].map((c) => c.close().catch(() => {})))
      retired.clear()
    },
  }
}
