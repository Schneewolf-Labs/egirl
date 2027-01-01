import type * as acp from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolDefinition } from '../providers/types'
import type { ToolResult } from '../tools/types'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import type { ServedTool } from './hosted-types'

/** Name of egirl's loopback MCP server exposed to hosted ACP operators. */
export const MCP_SERVER_NAME = 'egirl'

export function parseDataUrl(url: string): { mimeType: string; data: string } | undefined {
  const m = url.match(/^data:([^;,]+);base64,(.+)$/s)
  if (!m?.[1] || !m[2]) return undefined
  return { mimeType: m[1], data: m[2] }
}

/**
 * A tool result in MCP's shape. An image result becomes an image block; a note from the
 * operator rides as a text block after it.
 */
export function toCallToolResult(result: ToolResult, note?: string): CallToolResult {
  const tail = note ? [{ type: 'text' as const, text: note }] : []
  if (result.isImage) {
    const image = parseDataUrl(result.output)
    if (image) {
      return {
        content: [{ type: 'image', data: image.data, mimeType: image.mimeType }, ...tail],
      }
    }
  }
  return {
    content: [{ type: 'text', text: result.output || '(no output)' }, ...tail],
    ...(result.success ? {} : { isError: true }),
  }
}

/**
 * Ephemeral loopback MCP Streamable HTTP server for ACP operators.
 *
 * ACP's `session/new` and `session/load` accept `mcpServers` entries, including `{ type: 'http' }`.
 * Spinning up a per-turn `Bun.serve` on `127.0.0.1:0` with a fresh bearer token lets the ACP
 * agent call egirl's tools (`read_file`, `execute_command`, `memory_search`, `code_agent`, …)
 * through HostedSession's one ToolExecutor and safety layer — zero extra dependencies, and
 * nothing else on localhost can reach it without the token.
 *
 * Antigravity's `localharness` enforces a 3m0s client-side timeout on every MCP `tools/call`.
 * Long-running tools (`code_agent` defaults to 30m) would otherwise time out the HTTP request
 * while still mutating the repo in the background, dropping their result and git evidence.
 * When a call does not settle within `callSliceMs` (default 150s), the bridge parks the
 * in-flight Promise under a `job_id` and asks the model to continue waiting with
 * `wait_tool_call`, which long-polls the same Promise until completion and returns the original
 * tool result verbatim.
 */

const MCP_PROTOCOL_VERSION = '2025-03-26'

/**
 * Per-request long-poll slice before returning a `wait_tool_call` continuation handle.
 * Leaves 30s of headroom under Antigravity's 3m0s MCP client timeout.
 */
export const DEFAULT_MCP_CALL_SLICE_MS = 150_000

/** Bridge-level tool name used to continue waiting on an in-flight MCP tool call. */
export const WAIT_TOOL_NAME = 'wait_tool_call'

/** Max HTTP idle timeout Bun accepts (seconds), so Bun never cuts a 150s long-poll short. */
const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255

const WAIT_TOOL_SCHEMA = {
  name: WAIT_TOOL_NAME,
  description:
    'Wait for a long-running egirl tool call (such as code_agent) that returned a job_id ' +
    'before the MCP request window elapsed. Blocks until the call finishes or the next ' +
    'window elapses, then returns the original tool result verbatim.',
  inputSchema: {
    type: 'object',
    properties: {
      job_id: {
        type: 'string',
        description: 'The job_id returned when the original tool call was still running.',
      },
    },
    required: ['job_id'],
  },
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface PendingCall {
  id: string
  toolName: string
  startedAt: number
  /** Always resolves to a CallToolResult (errors are normalized to isError results). */
  settled: Promise<CallToolResult>
  result?: CallToolResult
}

export interface EgirlMcpHttpOptions {
  /** Optional per-call gate, including wait_tool_call, before any job is created or read. */
  authorize?: (name: string, args: Record<string, unknown>) => boolean
  /**
   * Maximum time (ms) a single `tools/call` HTTP request waits before returning a
   * `wait_tool_call` handle. Defaults to 150s; set to `0` to wait without slicing.
   */
  callSliceMs?: number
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

function stillRunningResult(job: PendingCall): CallToolResult {
  const elapsedSec = Math.max(1, Math.round((Date.now() - job.startedAt) / 1000))
  return {
    content: [
      {
        type: 'text',
        text:
          `Tool \`${job.toolName}\` is still running in the background (job_id: "${job.id}", elapsed: ${elapsedSec}s). ` +
          `Do NOT re-run \`${job.toolName}\` or modify files it is working on — it is still executing and holds its lock. ` +
          `Call \`${WAIT_TOOL_NAME}\` with {"job_id": "${job.id}"} to keep waiting for its full result.`,
      },
    ],
  }
}

export function startEgirlMcpHttpServer(
  tools: ToolDefinition[],
  call: (name: string, args: Record<string, unknown>) => Promise<ServedTool>,
  options: EgirlMcpHttpOptions = {},
): EgirlMcpHttpHandle {
  const token = crypto.randomUUID()
  const expectedAuth = `Bearer ${token}`
  const callSliceMs = options.callSliceMs ?? DEFAULT_MCP_CALL_SLICE_MS

  const toolList = [
    ...tools.map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.parameters,
    })),
    ...(tools.some((d) => d.name === WAIT_TOOL_NAME) ? [] : [WAIT_TOOL_SCHEMA]),
  ]

  let nextJob = 0
  let closed = false
  const pending = new Map<string, PendingCall>()
  const activeWaiters = new Set<() => void>()

  async function awaitSlice(job: PendingCall): Promise<CallToolResult> {
    if (job.result !== undefined) {
      pending.delete(job.id)
      return job.result
    }
    if (callSliceMs <= 0) {
      const result = await job.settled
      pending.delete(job.id)
      return result
    }

    let finishWait: (() => void) | undefined
    const outcome = await Promise.race([
      job.settled.then((result) => ({ done: true as const, result })),
      new Promise<{ done: false }>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          activeWaiters.delete(done)
          resolve({ done: false })
        }
        const timer = setTimeout(done, callSliceMs)
        finishWait = done
        activeWaiters.add(done)
      }),
    ])
    finishWait?.()
    if (outcome.done) {
      pending.delete(job.id)
      return outcome.result
    }
    return stillRunningResult(job)
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: BUN_MAX_IDLE_TIMEOUT_SECONDS,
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
        if (closed) {
          return rpcResult(id, {
            content: [{ type: 'text', text: 'MCP bridge closed: the turn has ended' }],
            isError: true,
          })
        }
        const name = typeof body.params?.name === 'string' ? body.params.name : undefined
        if (!name) return rpcError(id, -32602, 'Missing tool name')
        const rawArgs = body.params?.arguments
        const isObject = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        const args = isObject ? (rawArgs as Record<string, unknown>) : {}
        if (options.authorize && rawArgs !== undefined && !isObject) {
          return rpcError(id, -32602, 'Invalid tool arguments')
        }
        if (options.authorize && !options.authorize(name, args)) {
          return rpcError(id, -32602, 'Tool call lacks a matching one-time permission')
        }

        if (name === WAIT_TOOL_NAME) {
          const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
          if (!jobId) {
            return rpcResult(id, {
              content: [{ type: 'text', text: 'Missing required argument: job_id' }],
              isError: true,
            })
          }
          const job = pending.get(jobId)
          if (!job) {
            const active = [...pending.values()].map((j) => `${j.id} (${j.toolName})`)
            const hint =
              active.length > 0
                ? ` Active jobs: ${active.join(', ')}.`
                : ' If it was started in a previous turn, that turn ended and stopped it.'
            return rpcResult(id, {
              content: [
                { type: 'text', text: `Unknown or already completed job_id "${jobId}".${hint}` },
              ],
              isError: true,
            })
          }
          return rpcResult(id, await awaitSlice(job))
        }

        const jobId = `job_${++nextJob}`
        const job: PendingCall = {
          id: jobId,
          toolName: name,
          startedAt: Date.now(),
          settled: Promise.resolve().then(async () => {
            try {
              const { result, note } = await call(name, args)
              return toCallToolResult(result, note)
            } catch (err) {
              return {
                content: [{ type: 'text', text: errorMessage(err) }],
                isError: true,
              }
            }
          }),
        }
        job.settled.then((result) => {
          job.result = result
        })
        pending.set(jobId, job)
        return rpcResult(id, await awaitSlice(job))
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
      closed = true
      if (pending.size > 0) {
        const orphaned = [...pending.values()].map((j) => `${j.id} (${j.toolName})`).join(', ')
        log.warn('operator', `Closed MCP bridge with ${pending.size} orphaned job(s): ${orphaned}`)
      }
      for (const wake of [...activeWaiters]) wake()
      pending.clear()
      await server.stop(true)
    },
  }
}
