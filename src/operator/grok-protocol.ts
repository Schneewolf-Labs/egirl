import { isDeepStrictEqual } from 'node:util'
import * as acp from '@agentclientprotocol/sdk'
import { VERSION } from '../version'
import { MCP_SERVER_NAME, WAIT_TOOL_NAME } from './antigravity-mcp'

export const DEFAULT_GROK_MODEL = 'grok-4.7'

/** Safe to surface even when the CLI includes private data in an RPC error. */
export class GrokProtocolError extends Error {}

function modelState(meta: Record<string, unknown> | null | undefined): unknown {
  const state = meta?.modelState
  return state && typeof state === 'object' && 'currentModelId' in state
    ? (state as { currentModelId?: unknown }).currentModelId
    : undefined
}

export interface GrokCapabilities {
  protocol: number
  cachedToken: boolean
  apiKeyOffered: boolean
  modelPinned: boolean
  httpMcp: boolean
  load: boolean
  resume: boolean
}

/** Return only capability flags — no account data, CLI diagnostics, or raw metadata. */
export async function initializeGrok(
  cx: acp.ClientContext,
  expectedModel: string,
): Promise<GrokCapabilities> {
  const init = await cx.request('initialize', {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'egirl', version: VERSION },
  })
  const caps = init.agentCapabilities
  return {
    protocol: init.protocolVersion,
    cachedToken: init.authMethods?.some((m) => m.id === 'cached_token') === true,
    apiKeyOffered: init.authMethods?.some((m) => m.id === 'xai.api_key') === true,
    modelPinned: modelState(init._meta) === expectedModel,
    httpMcp: caps?.mcpCapabilities?.http === true,
    load: caps?.loadSession === true,
    resume: caps?.sessionCapabilities?.resume != null,
  }
}

/** Authenticate using the user's cached CLI login without falling back to API-key auth. */
export async function authenticateGrok(
  cx: acp.ClientContext,
  caps: GrokCapabilities,
  expectedModel: string,
): Promise<void> {
  if (caps.protocol !== acp.PROTOCOL_VERSION || !caps.httpMcp) {
    throw new GrokProtocolError('Grok Build requires ACP v1 and HTTP MCP')
  }
  if (!caps.cachedToken) {
    throw new GrokProtocolError(
      'Grok Build is not signed in (cached_token unavailable). Run `grok login` on this machine, then retry.',
    )
  }
  if (caps.apiKeyOffered) {
    throw new GrokProtocolError(
      'Grok Build offered API key authentication despite disable_api_key_auth',
    )
  }
  if (!caps.modelPinned) {
    throw new GrokProtocolError(`Grok Build did not confirm model ${expectedModel}`)
  }
  await cx.request('authenticate', { methodId: 'cached_token', _meta: { headless: true } })
}

/** Verify a created, loaded, or updated session still uses the expected model. */
export function checkGrokModel(
  session: {
    _meta?: Record<string, unknown> | null
    configOptions?: acp.SessionConfigOption[] | null
  },
  expectedModel: string,
): void {
  const ids: unknown[] = []
  const current = modelState(session._meta)
  if (current !== undefined) ids.push(current)
  for (const opt of session.configOptions ?? []) {
    if (opt.id === 'model' || opt.category === 'model') ids.push(opt.currentValue)
  }
  if (ids.length === 0 || ids.some((id) => id !== expectedModel)) {
    throw new GrokProtocolError(`Grok Build session did not confirm model ${expectedModel}`)
  }
}

/**
 * Filter incoming ACP notifications to the public subset GrokOperator handles.
 * Drops unknown extension notifications, thought chunks, and tool replay blobs before
 * they reach the ACP SDK dispatcher.
 */
export function publicGrokStream(stream: acp.Stream): acp.Stream {
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          if ('id' in message) {
            controller.enqueue(message)
            return
          }
          if (!('method' in message) || message.method !== 'session/update') return
          const { sessionId, update } = message.params as acp.SessionNotification
          if (typeof sessionId !== 'string') return
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            const { text } = update.content
            if (typeof text === 'string') {
              controller.enqueue({
                ...message,
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text },
                  },
                },
              })
            }
          } else if (
            update.sessionUpdate === 'usage_update' ||
            update.sessionUpdate === 'config_option_update'
          ) {
            controller.enqueue(message)
          }
        },
      }),
    ),
  }
}

/**
 * Grok requests permission for MCP tools with `rawInput = { variant: 'MCPTool',
 * tool_name: 'egirl__<tool>', tool_input: { ... } }`. Titles, IDs, bare tool names and
 * native CLI tools are never granted. Each `allow_once` binds to one exact HTTP MCP call.
 */
export class GrokPermissions {
  private readonly names = new Set<string>([WAIT_TOOL_NAME])
  private readonly pending = new Map<string, { name: string; args: unknown }>()
  private readonly seen = new Set<string>()

  constructor(
    private sessionId: string | undefined,
    tools: string[],
  ) {
    for (const name of tools) this.names.add(name)
  }

  close(): void {
    this.sessionId = undefined
    this.pending.clear()
  }

  request({
    sessionId,
    options,
    toolCall,
  }: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
    const cancelled = { outcome: { outcome: 'cancelled' as const } }
    if (!this.sessionId || this.sessionId !== sessionId) return cancelled
    const once = (kind: 'allow_once' | 'reject_once') => {
      const id = options.find((o) => o.kind === kind)?.optionId
      return id && options.filter((o) => o.optionId === id).length === 1 ? id : undefined
    }
    const prefix = `${MCP_SERVER_NAME}__`
    const raw = toolCall.rawInput as Record<string, unknown> | null
    const target = raw?.tool_name
    const name =
      typeof target === 'string' && target.startsWith(prefix) ? target.slice(prefix.length) : ''
    const id = toolCall.toolCallId
    const args = raw?.tool_input
    const allow = once('allow_once')
    if (
      allow &&
      id &&
      toolCall.kind === 'other' &&
      toolCall.name == null &&
      raw?.variant === 'MCPTool' &&
      Object.keys(raw).length === 3 &&
      !id.startsWith('interaction_') &&
      !this.seen.has(id) &&
      this.names.has(name) &&
      args &&
      typeof args === 'object' &&
      !Array.isArray(args)
    ) {
      this.seen.add(id)
      this.pending.set(id, { name, args })
      return { outcome: { outcome: 'selected', optionId: allow } }
    }
    const reject = once('reject_once')
    return reject ? { outcome: { outcome: 'selected', optionId: reject } } : cancelled
  }

  consume(name: string, args: Record<string, unknown>): boolean {
    for (const [id, grant] of this.pending) {
      if (name === grant.name && isDeepStrictEqual(args, grant.args)) {
        this.pending.delete(id)
        return true
      }
    }
    return false
  }
}
