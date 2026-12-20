import { basename, dirname, join, resolve } from 'node:path'
import type { CodeAgentChoice } from './args'
import type { EmbeddingsService, ModelServer } from './detect'

/** The context egirl plans for when the server doesn't say: llama-server's usual -c. */
export const FALLBACK_CONTEXT = 32768

export interface LocalOperator {
  kind: 'local'
  endpoint: string
  model: string
  contextLength: number
  /** False when contextLength is the fallback; the config then says to set the real value. */
  isContextKnown: boolean
  isHosted: boolean
  /** What answered, for the comment above the block: "llama-server", "Ollama", ... */
  serverLabel: string
}

export interface ClaudeOperator {
  kind: 'claude'
}

export interface CodexOperator {
  kind: 'codex'
  model?: string
}

export interface AntigravityOperator {
  kind: 'antigravity'
  binaryPath?: string
  model?: string
}

export type SetupOperator = LocalOperator | ClaudeOperator | CodexOperator | AntigravityOperator

export interface SetupPlan {
  workspace: string
  operator: SetupOperator
  codeAgent: CodeAgentChoice
  /** Resolved path to agy_acp_server when Antigravity is used. */
  antigravityPath?: string
  embeddings?: EmbeddingsService
}

const FLAVOR_LABELS: Record<string, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  vllm: 'vLLM',
  'openai-compatible': 'an OpenAI-compatible server',
}

export function serverLabel(server: ModelServer): string {
  return server.kind === 'llama' ? 'llama-server' : (FLAVOR_LABELS[server.flavor] ?? 'a server')
}

/** One line per server for the detection report and the numbered choice. */
export function describeServer(server: ModelServer): string {
  if (server.kind === 'llama') {
    const vision = server.hasVision ? ', vision' : ''
    return `llama-server at ${server.url}: ${server.model || 'no model named'}, context ${server.contextLength}${vision}`
  }
  if (server.needsKey) return `${serverLabel(server)} at ${server.url} (wants an API key)`
  const count = server.models.length
  const shown = server.models.slice(0, 3).join(', ') + (count > 3 ? `, +${count - 3} more` : '')
  return `${serverLabel(server)} at ${server.url}: ${shown || 'no models listed'}`
}

/** The default among several servers: the first llama-server, else the first that answered. */
export function defaultServerIndex(servers: ModelServer[]): number {
  const llama = servers.findIndex((server) => server.kind === 'llama')
  return llama === -1 ? 0 : llama
}

/**
 * The operator block for a detected server. A llama-server gets its own model name and per-slot
 * context; anything else is `hosted`, since egirl then names the model and sends only standard
 * OpenAI fields, which is what Ollama, LM Studio and vLLM need.
 */
export function operatorFromServer(server: ModelServer, model?: string): LocalOperator {
  if (server.kind === 'llama') {
    return {
      kind: 'local',
      endpoint: server.url,
      model: model ?? (server.model || 'local-model'),
      contextLength: server.contextLength,
      isContextKnown: true,
      isHosted: false,
      serverLabel: 'llama-server',
    }
  }
  const chosen = model ?? server.models[0] ?? 'the-model-id'
  const context = server.contexts[chosen]
  return {
    kind: 'local',
    endpoint: server.url,
    model: chosen,
    contextLength: context ?? FALLBACK_CONTEXT,
    isContextKnown: context !== undefined,
    isHosted: true,
    serverLabel: serverLabel(server),
  }
}

/**
 * A URL given by hand that didn't identify itself (down, or not answering a probe). A remote one
 * is most likely a hosted API; a local one most likely a llama-server not started yet.
 */
export function operatorFromUnknown(url: string, isLocal: boolean, model?: string): LocalOperator {
  return {
    kind: 'local',
    endpoint: url,
    model: model ?? (isLocal ? 'local-model' : 'the-model-id'),
    contextLength: FALLBACK_CONTEXT,
    isContextKnown: false,
    isHosted: !isLocal,
    serverLabel: 'nothing answered at setup time',
  }
}

export interface Destination {
  /** The file to write. */
  path: string
  /** The config egirl loads to see it: the checkout's egirl.toml for a fragment, else path. */
  loadPath: string
  isFragment: boolean
  /** Where a .env with the endpoint's key goes. */
  envDir: string
}

export interface DestinationInput {
  cwd: string
  home: string
  env: Record<string, string | undefined>
  configFlag?: string
  exists: (path: string) => boolean
}

/** A checkout has the repo's tracked egirl.toml beside src/. */
function isCheckout(dir: string, exists: (path: string) => boolean): boolean {
  return exists(join(dir, 'egirl.toml')) && exists(join(dir, 'src', 'index.ts'))
}

function fragmentOf(checkout: string): Destination {
  return {
    path: join(checkout, 'egirl.d', 'local.toml'),
    loadPath: join(checkout, 'egirl.toml'),
    isFragment: true,
    envDir: checkout,
  }
}

function standalone(path: string): Destination {
  return { path, loadPath: path, isFragment: false, envDir: dirname(path) }
}

/**
 * Where the config goes: wherever egirl will look for it (`findConfigFile`'s order). In a
 * checkout that is `egirl.d/local.toml`, since the tracked egirl.toml is a shared base; the
 * `egirl` launcher points EGIRL_CONFIG at a checkout's egirl.toml, so that counts too.
 */
export function chooseDestination(input: DestinationInput): Destination {
  const { cwd, home, env, exists } = input
  if (input.configFlag) {
    const path = resolve(cwd, input.configFlag)
    const parent = dirname(path)
    if (basename(parent) === 'egirl.d' && isCheckout(dirname(parent), exists)) {
      return { ...fragmentOf(dirname(parent)), path }
    }
    return standalone(path)
  }

  if (env.EGIRL_CONFIG) {
    const base = resolve(cwd, env.EGIRL_CONFIG)
    return isCheckout(dirname(base), exists) ? fragmentOf(dirname(base)) : standalone(base)
  }

  if (isCheckout(cwd, exists)) return fragmentOf(cwd)
  if (exists(join(cwd, 'egirl.toml'))) return standalone(join(cwd, 'egirl.toml'))

  const candidates = [
    join(home, '.egirl', 'egirl.toml'),
    join(home, '.config', 'egirl', 'egirl.toml'),
  ]
  return standalone(candidates.find(exists) ?? join(home, '.egirl', 'egirl.toml'))
}
