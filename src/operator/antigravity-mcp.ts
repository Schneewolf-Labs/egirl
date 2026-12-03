import type * as acp from '@agentclientprotocol/sdk'
import type { ToolDefinition } from '../providers/types'
import { errorMessage } from '../util/errors'
import { MCP_SERVER_NAME, toCallToolResult } from './claude-tools'
import type { ServedTool } from './hosted-types'

/**
 * Ephemeral loopback MCP Streamable HTTP server for ACP operators.
 *
 * ACP's `session/new` and `session/load` accept `mcpServers` entries, including `{ type: 'http' }`.
 * Spinning up a per-turn `Bun.serve` on `127.0.0.1:0` with a fresh bearer token lets the ACP
 * agent call egirl's tools (`read_file`, `execute_command`, `memory_search`, `code_agent`, …)
 * through HostedSession's one ToolExecutor and safety layer — zero extra dependencies, and
 * nothing else on localhost can reach it without the token.
 */

const MCP_PROTOCOL_VERSION = '2025-03-26'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export interface EgirlMcpHttpHandle {
  /** Entry to pass in ACP `session/new` / `session/load` `mcpServers`. */
  server: acp.McpServer
  /** Stop the loopback HTTP server. */
  close(): Promise<void>
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id, result })
}

function rpcError(id: string | number | null, code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } })
}

export function startEgirlMcpHttpServer(
  tools: ToolDefinition[],
  call: (name: string, args: Record<string, unknown>) => Promise<ServedTool>,
): EgirlMcpHttpHandle {
  const token = crypto.randomUUID()
  const expectedAuth = `Bearer ${token}`

  const toolList = tools.map((d) => ({
    name: d.name,
    description: d.description,
    inputSchema: d.parameters,
  }))

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req: Request): Promise<Response> {
      if (req.headers.get('authorization') !== expectedAuth) {
        return new Response('Unauthorized', { status: 401 })
      }
      if (req.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 })
      }

      let body: JsonRpcRequest
      try {
        body = (await req.json()) as JsonRpcRequest
      } catch {
        return rpcError(null, -32700, 'Parse error')
      }

      const id = body.id ?? null
      const method = body.method

      // JSON-RPC notifications have no id and expect 202 Accepted with no body.
      if (body.id === undefined) {
        return new Response(null, { status: 202 })
      }

      if (method === 'initialize') {
        return rpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: '1' },
        })
      }

      if (method === 'ping') {
        return rpcResult(id, {})
      }

      if (method === 'tools/list') {
        return rpcResult(id, { tools: toolList })
      }

      if (method === 'tools/call') {
        const name = typeof body.params?.name === 'string' ? body.params.name : undefined
        if (!name) return rpcError(id, -32602, 'Missing tool name')
        const rawArgs = body.params?.arguments
        const args =
          rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {}
        try {
          const { result, note } = await call(name, args)
          return rpcResult(id, toCallToolResult(result, note))
        } catch (err) {
          return rpcResult(id, {
            content: [{ type: 'text', text: errorMessage(err) }],
            isError: true,
          })
        }
      }

      return rpcError(id, -32601, `Method not found: ${String(method)}`)
    },
  })

  const acpServer: acp.McpServer = {
    type: 'http',
    name: MCP_SERVER_NAME,
    url: `http://127.0.0.1:${server.port}/mcp`,
    headers: [{ name: 'Authorization', value: expectedAuth }],
  }

  return {
    server: acpServer,
    async close(): Promise<void> {
      await server.stop(true)
    },
  }
}
