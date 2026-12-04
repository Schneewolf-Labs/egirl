import type { ThinkingConfig, ToolDefinition } from '../providers/types'
import type { RpcObject } from '../tools/builtin/code-agent/codex-rpc'
import type { ToolResult } from '../tools/types'

/**
 * What goes over the wire to `codex app-server` when Codex is the operator, in egirl's terms.
 * Field names follow the app-server v2 protocol (checked against codex 0.163's generated
 * schema): egirl's tools are Codex "dynamic tools", called back over the same JSON-RPC pipe as
 * `item/tool/call` requests, so no MCP server is involved.
 */

/** Initialize: dynamic tools and thread environments are experimental API fields. */
export const CODEX_CAPABILITIES: RpcObject = { experimentalApi: true, requestAttestation: false }

/**
 * Codex's own tools, off. The shell is the one that matters: with it gone, and no environment
 * on the turn, Codex has no hands but egirl's. The rest are agent behaviors egirl owns itself or
 * that would bypass it: spawning sub-agents, its goal tracker, asking the user directly (egirl
 * asks through `report`), and hosted web search (egirl has its own, and narrates it). Checked
 * against codex 0.163 by reading the tools it advertises to the model.
 */
export const CODEX_TOOL_SWITCHES: RpcObject = {
  'features.shell_tool': false,
  'features.multi_agent': false,
  'features.goals': false,
  'tools.experimental_request_user_input.enabled': false,
  web_search: 'disabled',
}

/**
 * The machine's own Codex setup, off. app-server reads `~/.codex/config.toml` (and a project's
 * `.codex/`) as the user's Codex CLI does; without these an operator thread got the ChatGPT
 * account's connectors (GitHub, Sites, Wallet…), installed plugins and their skills, the
 * configured MCP servers, sub-agents, hooks, AGENTS.md project docs, and a developer message
 * describing Codex's read-only sandbox, which the model took as its own environment. CODEX_HOME
 * stays where it is, since the login lives there. Checked against codex 0.172 by rendering the
 * prompt (`codex debug prompt-input`) with and without each key. MCP servers are named by the
 * user, so they are switched off per thread instead (codexMcpSwitches).
 */
export const CODEX_ISOLATION: RpcObject = {
  'features.apps': false,
  'features.plugins': false,
  'features.remote_plugin': false,
  'features.tool_suggest': false,
  'features.hooks': false,
  'features.memories': false,
  'features.image_generation': false,
  'features.sleep_tool': false,
  // The model catalog can pick sub-agents for a model; this is the switch that still holds.
  'agents.enabled': false,
  'skills.include_instructions': false,
  'skills.bundled.enabled': false,
  project_doc_max_bytes: 0,
  developer_instructions: '',
  include_permissions_instructions: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  notify: [],
}

/**
 * app-server's command line: stdio transport, and every override as a `-c key=value`. An instance
 * that opts into image generation (`[operator] image_generation`) has Codex's image_gen tool
 * switched on (whatever ~/.codex says); nothing else of the isolation changes.
 */
export function codexAppServerArgs(opts: { imageGeneration?: boolean } = {}): string[] {
  const overrides: RpcObject = {
    ...CODEX_ISOLATION,
    ...CODEX_TOOL_SWITCHES,
    ...(opts.imageGeneration && { 'features.image_generation': true }),
  }
  return [
    'app-server',
    '--listen',
    'stdio://',
    ...Object.entries(overrides).flatMap(([key, value]) => ['-c', `${key}=${tomlValue(value)}`]),
  ]
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`
  return String(value)
}

/**
 * Every MCP server in the effective config (`config/read`), switched off for the thread.
 * egirl's own MCP servers reach Codex as dynamic tools, not through this list.
 */
export function codexMcpSwitches(config: RpcObject): RpcObject {
  const servers = config.mcp_servers
  if (!servers || typeof servers !== 'object') return {}
  return Object.fromEntries(
    Object.keys(servers).map((name) => [`mcp_servers.${name}.enabled`, false]),
  )
}

/**
 * Settings shared by thread/start and thread/resume. Base instructions replace Codex's own
 * prompt with the workspace's, as a custom system prompt does for Claude, and are resent on
 * every resume so a changed SOUL.md applies to a continuing conversation. Codex's own tools and
 * the machine's MCP servers are switched off, so the only way to act is egirl's tools, through
 * egirl's executor and its safety layer. The sandbox stays read-only with no approvals: egirl's
 * tools run in egirl's process and are not subject to it, and anything of Codex's that slipped
 * through stays inert. The model is not told about it (include_permissions_instructions).
 */
export function codexThreadSettings(opts: {
  cwd: string
  instructions: string
  model?: string
  /** The effective Codex config from `config/read`, for the MCP servers to switch off. */
  machineConfig?: RpcObject
}): RpcObject {
  return {
    cwd: opts.cwd,
    baseInstructions: opts.instructions,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    config: { ...CODEX_TOOL_SWITCHES, ...codexMcpSwitches(opts.machineConfig ?? {}) },
    ...(opts.model && { model: opts.model }),
  }
}

/** egirl's tool definitions as Codex dynamic tool specs. Fixed for the life of the thread. */
export function codexDynamicTools(tools: ToolDefinition[]): RpcObject[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
  }))
}

/**
 * The user turn: text, then attached images as the files egirl saved them to. An empty
 * environment list keeps the turn away from Codex's own shell and file tools.
 */
export function codexTurnParams(opts: {
  threadId: string
  text: string
  imagePaths?: string[]
  thinking: ThinkingConfig['level']
}): RpcObject {
  const effort = codexEffort(opts.thinking)
  return {
    threadId: opts.threadId,
    input: [
      { type: 'text', text: opts.text, text_elements: [] },
      ...(opts.imagePaths ?? []).map((path) => ({ type: 'localImage', path })),
    ],
    environments: [],
    ...(effort && { effort }),
  }
}

/**
 * egirl's thinking level as a Codex reasoning effort. Codex models always reason, and which
 * efforts below `low` a model accepts varies, so `off` sends nothing and leaves the model's
 * default in place.
 */
export function codexEffort(level: ThinkingConfig['level']): string | undefined {
  return level === 'off' ? undefined : level
}

/** A tool result as Codex takes it back; an image becomes an inline image, a note rides after. */
export function codexToolResponse(result: ToolResult, note?: string): RpcObject {
  const body =
    result.isImage && result.output.startsWith('data:')
      ? { type: 'inputImage', imageUrl: result.output }
      : { type: 'inputText', text: result.output || '(no output)' }
  return {
    contentItems: [body, ...(note ? [{ type: 'inputText', text: note }] : [])],
    success: result.success,
  }
}

/** What app-server answers when asked to resume a thread it has no rollout for. */
export function isStaleThread(message: string): boolean {
  return message.includes('no rollout found for thread id') || message.includes('thread not found')
}

/** A different app-server still owns this thread, even if its turn has already ended. */
export function isActiveWriterConflict(message: string): boolean {
  return message.includes('already has an active writer')
}
