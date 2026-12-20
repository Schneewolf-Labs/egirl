import { colors, DIM, RESET } from '../ui/theme'
import type { SetupOptions } from './args'
import {
  type CodeAgentName,
  isLocalUrl,
  MODEL_PORTS,
  type ModelServer,
  probeModelServer,
} from './detect'
import {
  type AntigravityOperator,
  type ClaudeOperator,
  type CodexOperator,
  defaultServerIndex,
  describeServer,
  operatorFromServer,
  operatorFromUnknown,
  type SetupOperator,
} from './plan'
import { confirm, type PromptIO, pickNumber } from './prompt'

export interface OperatorChoice {
  operator: SetupOperator
  /** Typed by the user for a hosted endpoint; goes to .env, never to the config or the screen. */
  apiKey?: string
}

const CLAUDE: ClaudeOperator = { kind: 'claude' }

function hostedOperator(
  kind: 'antigravity' | 'claude' | 'codex',
  options: SetupOptions,
  antigravityPath?: string,
): AntigravityOperator | ClaudeOperator | CodexOperator {
  if (kind === 'claude') return CLAUDE
  if (kind === 'codex') return { kind: 'codex', ...(options.model && { model: options.model }) }
  return {
    kind: 'antigravity',
    ...(antigravityPath && { binaryPath: antigravityPath }),
    ...(options.model && { model: options.model }),
  }
}

const HOSTED_LABELS: Record<'antigravity' | 'claude' | 'codex', string> = {
  antigravity: 'Antigravity (your Google sign-in, no model server)',
  claude: 'Claude (your Claude login, no model server)',
  codex: 'Codex (your ChatGPT login, no model server)',
}

async function askKey(io: PromptIO, url: string, isLikely: boolean): Promise<string | undefined> {
  if (!(await confirm(io, '  Does this endpoint need an API key?', isLikely))) return undefined
  const key = await io.secret('  API key (not shown):')
  if (!key) {
    io.print(
      `  ${DIM}No key given; put EGIRL_LOCAL_API_KEY=... in .env before the first turn.${RESET}`,
    )
    return undefined
  }
  io.print(`  ${DIM}Key for ${url} noted.${RESET}`)
  return key
}

async function fromServer(
  io: PromptIO,
  server: ModelServer,
  options: SetupOptions,
  timeoutMs: number,
  apiKey?: string,
): Promise<OperatorChoice> {
  let listed = server
  let key = apiKey
  // A remote hosted API usually wants a key; a local server only if it answered 401 (a keyed
  // llama-server hides /props too, so it shows up here and is recognised once the key is in).
  if (
    server.kind === 'openai' &&
    key === undefined &&
    (server.needsKey || !isLocalUrl(server.url))
  ) {
    key = await askKey(io, server.url, server.needsKey ?? false)
    const again = key ? await probeModelServer(server.url, timeoutMs, key) : undefined
    if (again) listed = again
  }
  const withKey = key ? { apiKey: key } : {}
  if (listed.kind === 'llama') {
    return { operator: operatorFromServer(listed, options.model), ...withKey }
  }

  let model = options.model
  if (!model && listed.models.length > 1) {
    const at = await pickNumber(io, '  Which model?', listed.models, 0)
    model = listed.models[at]
  }
  const operator = operatorFromServer(listed, model)
  if (!operator.isContextKnown) {
    io.print(
      `  ${DIM}The server doesn't report its context; the config says ${operator.contextLength} with a note to set the real value.${RESET}`,
    )
  }
  return { operator, ...withKey }
}

async function fromUrl(
  io: PromptIO,
  url: string,
  options: SetupOptions,
  timeoutMs: number,
): Promise<OperatorChoice> {
  const c = colors()
  const server = await probeModelServer(url, timeoutMs)
  if (server) {
    io.print(`  ${c.success}✓${RESET} ${describeServer(server)}`)
    return fromServer(io, server, options, timeoutMs)
  }

  const isLocal = isLocalUrl(url)
  io.print(`  ${c.warning}Nothing answered as a model server at ${url}${RESET}; writing it anyway.`)
  if (!isLocal) {
    const key = await askKey(io, url, false)
    const keyed = key ? await probeModelServer(url, timeoutMs, key) : undefined
    if (keyed) return fromServer(io, keyed, options, timeoutMs, key)
    return { operator: operatorFromUnknown(url, false, options.model), ...(key && { apiKey: key }) }
  }
  return { operator: operatorFromUnknown(url, true, options.model) }
}

/**
 * Pick the operator: a flag if one was given, else the detected server (asked to confirm), else
 * an installed hosted operator (Antigravity, Claude, Codex), else a URL typed by hand.
 */
export async function chooseOperator(
  io: PromptIO,
  options: SetupOptions,
  servers: ModelServer[],
  agents: CodeAgentName[],
  timeoutMs: number,
  antigravityPath?: string,
): Promise<OperatorChoice> {
  const c = colors()
  const hasClaude = agents.includes('claude')
  const hasCodex = agents.includes('codex')
  const hasAntigravity = agents.includes('antigravity') || Boolean(antigravityPath)

  if (options.operator === 'claude') {
    io.print(
      `Operator: Claude on your Claude login${hasClaude ? '' : ` ${c.warning}(claude is not on PATH: install Claude Code, then claude login)${RESET}`}`,
    )
    return { operator: CLAUDE }
  }
  if (options.operator === 'codex') {
    io.print(
      `Operator: Codex on your ChatGPT login${hasCodex ? '' : ` ${c.warning}(codex is not on PATH: install Codex, then codex login)${RESET}`}`,
    )
    return { operator: hostedOperator('codex', options) }
  }
  if (options.operator === 'antigravity') {
    io.print(
      `Operator: Antigravity on your Google sign-in${hasAntigravity ? '' : ` ${c.warning}(agy_acp_server not found: see docs/acp.md#antigravity)${RESET}`}`,
    )
    return { operator: hostedOperator('antigravity', options, antigravityPath) }
  }
  if (options.endpoint) return fromUrl(io, options.endpoint, options, timeoutMs)

  const [only] = servers
  if (servers.length === 1 && only) {
    io.print(`  ${c.success}✓${RESET} ${describeServer(only)}`)
    if (await confirm(io, '  Use it as the operator?', true)) {
      return fromServer(io, only, options, timeoutMs)
    }
  } else if (servers.length > 1) {
    io.print(`  ${c.success}✓${RESET} found ${servers.length} model servers:`)
    const items = [...servers.map(describeServer), 'none of these']
    const at = await pickNumber(
      io,
      '  Which one is the operator?',
      items,
      defaultServerIndex(servers),
    )
    const picked = servers[at]
    if (picked) return fromServer(io, picked, options, timeoutMs)
  } else {
    io.print(`  none on 127.0.0.1 ports ${MODEL_PORTS.join(', ')}`)
  }

  const hostedAvailable: Array<'antigravity' | 'claude' | 'codex'> = []
  if (hasAntigravity) hostedAvailable.push('antigravity')
  if (hasClaude) hostedAvailable.push('claude')
  if (hasCodex) hostedAvailable.push('codex')

  if (hostedAvailable.length === 1 && hostedAvailable[0]) {
    const kind = hostedAvailable[0]
    if (await confirm(io, `  Use ${HOSTED_LABELS[kind]} as the operator?`, true)) {
      return { operator: hostedOperator(kind, options, antigravityPath) }
    }
  } else if (hostedAvailable.length > 1) {
    const items = [...hostedAvailable.map((k) => HOSTED_LABELS[k]), 'enter a model server URL']
    const at = await pickNumber(io, '  Use a hosted operator instead?', items, 0)
    const kind = hostedAvailable[at]
    if (kind) return { operator: hostedOperator(kind, options, antigravityPath) }
  }

  const url =
    (await io.ask('  Model server URL? [http://127.0.0.1:8080]')) || 'http://127.0.0.1:8080'
  return fromUrl(io, url.replace(/\/+$/, ''), options, timeoutMs)
}
