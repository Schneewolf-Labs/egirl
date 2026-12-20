import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What `egirl setup` can find on this machine before it asks anything.
 *
 * Every probe is a GET with a short timeout, and every probe runs at once: a port with nothing on
 * it fails in a millisecond, and one that accepts the connection and never answers is cut off by
 * the timeout, so detecting six servers costs about as long as the slowest single request.
 */

/** No probe waits longer than this; setup is meant to feel instant. */
export const PROBE_TIMEOUT_MS = 1000

/** The ports local model servers default to: llama-server, a second llama, vLLM, LM Studio, Ollama. */
export const MODEL_PORTS = [8080, 8081, 8000, 1234, 11434]

export interface LlamaServer {
  kind: 'llama'
  url: string
  model: string
  /** Per-slot context from /props default_generation_settings.n_ctx: what one session gets. */
  contextLength: number
  hasVision: boolean
}

export interface OpenAiServer {
  kind: 'openai'
  url: string
  /** What it looks like: Ollama and LM Studio have their own APIs beside /v1. */
  flavor: 'ollama' | 'lmstudio' | 'vllm' | 'openai-compatible'
  models: string[]
  /** Runtime context per model id, where the server reports one cheaply. */
  contexts: Record<string, number>
  /** /v1/models answered 401 or 403: there is a server, and it wants a key. */
  needsKey?: boolean
}

export type ModelServer = LlamaServer | OpenAiServer

export function localServerUrls(env: Record<string, string | undefined>): string[] {
  const urls = MODEL_PORTS.map((port) => `http://127.0.0.1:${port}`)
  const extra = env.EGIRL_LOCAL_ENDPOINT?.replace(/\/+$/, '')
  return extra && !urls.includes(extra) ? [extra, ...urls] : urls
}

export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '[::1]' || host.startsWith('127.')
  } catch {
    return false
  }
}

interface Fetched {
  status: number
  body?: unknown
}

async function getJson(
  url: string,
  path: string,
  timeoutMs: number,
  headers: Record<string, string>,
): Promise<Fetched | undefined> {
  try {
    const response = await fetch(new URL(path, url), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { status: response.status }
    return { status: response.status, body: await response.json() }
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/**
 * Identify one server. llama-server is the one with `/props`; anything else that lists models at
 * `/v1/models` is an OpenAI-compatible server. Undefined when nothing model-shaped answers.
 *
 * `/v1/models` `meta.n_ctx_train` is never read: it is what the weights were trained for
 * (262144 on a Qwen3.5), not what the server will run.
 */
export async function probeModelServer(
  url: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  apiKey?: string,
): Promise<ModelServer | undefined> {
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
  const [props, models, ollama, lmstudio] = await Promise.all([
    getJson(url, '/props', timeoutMs, headers),
    getJson(url, '/v1/models', timeoutMs, headers),
    getJson(url, '/api/ps', timeoutMs, headers),
    getJson(url, '/api/v0/models', timeoutMs, headers),
  ])
  const listed = isRecord(models?.body) ? records(models.body.data) : []
  const ids = listed.map((m) => m.id).filter((id): id is string => typeof id === 'string')

  const settings = isRecord(props?.body) ? props.body.default_generation_settings : undefined
  if (isRecord(props?.body) && isRecord(settings)) {
    const modelPath = props.body.model_path
    const nCtx = settings.n_ctx
    const modalities = props.body.modalities
    return {
      kind: 'llama',
      url,
      model:
        typeof modelPath === 'string' && modelPath ? basename(modelPath) : basename(ids[0] ?? ''),
      contextLength: typeof nCtx === 'number' && nCtx > 0 ? nCtx : 32768,
      hasVision: isRecord(modalities) && modalities.vision === true,
    }
  }

  if (models?.status === 401 || models?.status === 403) {
    return {
      kind: 'openai',
      url,
      flavor: 'openai-compatible',
      models: [],
      contexts: {},
      needsKey: true,
    }
  }
  if (!isRecord(models?.body) || !Array.isArray(models.body.data)) return undefined

  const contexts: Record<string, number> = {}
  let flavor: OpenAiServer['flavor'] = 'openai-compatible'
  // vLLM puts its --max-model-len on every /v1/models entry.
  for (const entry of listed) {
    if (typeof entry.id === 'string' && typeof entry.max_model_len === 'number') {
      contexts[entry.id] = entry.max_model_len
      flavor = 'vllm'
    }
  }
  // Ollama: /api/ps lists loaded models with the context they were loaded with. /api/show only
  // knows the trained maximum, which is the n_ctx_train mistake again.
  if (isRecord(ollama?.body) && Array.isArray(ollama.body.models)) {
    flavor = 'ollama'
    for (const entry of records(ollama.body.models)) {
      const name = typeof entry.name === 'string' ? entry.name : entry.model
      if (typeof name === 'string' && typeof entry.context_length === 'number') {
        contexts[name] = entry.context_length
      }
    }
  }
  // LM Studio: loaded_context_length on a loaded model (max_context_length is the trained one).
  if (isRecord(lmstudio?.body) && Array.isArray(lmstudio.body.data)) {
    flavor = 'lmstudio'
    for (const entry of records(lmstudio.body.data)) {
      if (typeof entry.id === 'string' && typeof entry.loaded_context_length === 'number') {
        contexts[entry.id] = entry.loaded_context_length
      }
    }
  }
  return { kind: 'openai', url, flavor, models: ids, contexts }
}

/** Probe every URL at once; the ones that answer, in the order given. */
export async function detectModelServers(
  urls: string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ModelServer[]> {
  const found = await Promise.all(urls.map((url) => probeModelServer(url, timeoutMs)))
  return found.filter((server): server is ModelServer => server !== undefined)
}

export const CODE_AGENTS = ['claude', 'codex', 'opencode', 'antigravity'] as const
export type CodeAgentName = (typeof CODE_AGENTS)[number]

/** Locate Google's Antigravity ACP server binary on PATH or in ~/.egirl/antigravity/bin. */
export function detectAntigravityBinary(
  which: (command: string) => string | null = Bun.which,
  home?: string,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  for (const name of ['agy_acp_server', 'agy_acp_server.par']) {
    const found = which(name)
    if (found) return found
  }
  if (!home) return undefined
  const binDir = join(home, '.egirl', 'antigravity', 'bin')
  for (const name of ['agy_acp_server.par', 'agy_acp_server', 'agy_acp_server.exe']) {
    const candidate = join(binDir, name)
    if (exists(candidate)) return candidate
  }
  return undefined
}

/** The code-agent CLIs on PATH (plus Antigravity if installed), in preference order. */
export function detectCodeAgents(
  which: (command: string) => string | null = Bun.which,
  opts: { antigravityPath?: string } = {},
): CodeAgentName[] {
  const found: CodeAgentName[] = []
  for (const name of ['claude', 'codex', 'opencode'] as const) {
    if (which(name) !== null) found.push(name)
  }
  if (
    opts.antigravityPath ||
    which('agy_acp_server') !== null ||
    which('agy_acp_server.par') !== null
  ) {
    found.push('antigravity')
  }
  return found
}

export interface EmbeddingsService {
  provider: 'qwen3-vl' | 'llamacpp'
  endpoint: string
}

export interface EmbeddingsTargets {
  /** services/embeddings: answers GET /health. */
  qwen3vl: string
  /** nomic-embed-text on llama-server: answers POST /v1/embeddings. */
  llamacpp: string
}

export const DEFAULT_EMBEDDINGS: EmbeddingsTargets = {
  qwen3vl: 'http://127.0.0.1:8082',
  llamacpp: 'http://127.0.0.1:8083',
}

async function answers(url: string, init: RequestInit, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

/** The embedding services already running, services/embeddings first. Nothing is started. */
export async function detectEmbeddings(
  targets: EmbeddingsTargets = DEFAULT_EMBEDDINGS,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<EmbeddingsService[]> {
  const [qwen, llama] = await Promise.all([
    answers(new URL('/health', targets.qwen3vl).href, {}, timeoutMs),
    answers(
      new URL('/v1/embeddings', targets.llamacpp).href,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'egirl setup probe' }),
      },
      timeoutMs,
    ),
  ])
  const found: EmbeddingsService[] = []
  if (qwen) found.push({ provider: 'qwen3-vl', endpoint: targets.qwen3vl })
  if (llama) found.push({ provider: 'llamacpp', endpoint: targets.llamacpp })
  return found
}
