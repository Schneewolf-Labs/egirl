import { hostname } from 'os'
import { join } from 'path'
import { BrowserManager } from './browser'
import { identityName } from './channels/cli-title'
import type { RuntimeConfig } from './config'
import { type ConversationStore, createConversationStore } from './conversation'
import type { McpConnection } from './mcp/client'
import {
  createEmbeddingProvider,
  createMemoryManager,
  createWorkingMemory,
  GC_INTERVAL_MS,
  indexDailyLogs,
  type MemoryManager,
  type WorkingMemory,
} from './memory'
import { discoverPeers, mergePeers, registerSelf } from './peers/discovery'
import { buildRuntimeCard, personaDescription, resolveSelfUrl } from './peers/registry-card'
import { createPermissionSupervisor, type PermissionSupervisor } from './permissions/supervisor'
import { createProviderRegistry, type ProviderRegistry } from './providers'
import {
  probeServerProps,
  serverContextLength,
  serverModelName,
  serverSupportsVision,
} from './providers/server-props'
import { resolveOperatorEndpoint } from './providers/witchgrid'
import { buildSafetyConfig } from './safety/config-bridge'
import { loadSkillsFromDirectories } from './skills'
import type { Skill } from './skills/types'
import { createTaskStore, type TaskStore } from './tasks'
import {
  type CodeAgentConfig,
  createDefaultToolExecutor,
  createProcessRegistry,
  type GitHubConfig,
  type ProcessRegistry,
  type ToolExecutor,
} from './tools'
import { setToolDialect } from './tools/dialects'
import { journalSessionEvents } from './tracking/journal'
import { initTraces } from './tracking/traces'
import { log } from './util/logger'
import { readIdentity } from './workspace/identity'

/**
 * Shared services created during app bootstrap.
 * Each command runner picks what it needs from this bag.
 */
export interface AppServices {
  config: RuntimeConfig
  providers: ProviderRegistry
  memory: MemoryManager | undefined
  workingMemory: WorkingMemory | undefined
  conversations: ConversationStore | undefined
  taskStore: TaskStore | undefined
  toolExecutor: ToolExecutor
  skills: Skill[]
  mcpConnections: McpConnection[]
  browser: BrowserManager
  processRegistry: ProcessRegistry
  /** The code agent's permission supervisor; `egirl api` routes its `ask_user` to /asks. */
  permissionSupervisor: PermissionSupervisor
  /**
   * Whether the operator can view images: true for a hosted operator (Claude, Codex, Antigravity),
   * the endpoint's reported vision for the local loop, undefined when the endpoint does not say.
   */
  canSeeImages?: boolean
}

/**
 * Create conversation store if enabled, run compaction on startup.
 */
function createConversations(config: RuntimeConfig): ConversationStore | undefined {
  if (!config.conversation.enabled) {
    log.info('main', 'Conversation persistence disabled')
    return undefined
  }

  try {
    const dbPath = join(config.workspace.path, 'conversations.db')
    const store = createConversationStore(dbPath)

    if (config.conversation.compactOnStartup) {
      setTimeout(() => {
        try {
          store.compact({
            maxAgeDays: config.conversation.maxAgeDays,
            maxMessages: config.conversation.maxMessages,
          })
        } catch (error) {
          log.warn('main', 'Startup conversation compaction failed:', error)
        }
      }, 0).unref()
    }

    log.debug(
      'main',
      `Conversation persistence enabled (${config.conversation.maxAgeDays}d retention, ${config.conversation.maxMessages} max messages)`,
    )
    return store
  } catch (error) {
    log.warn('main', 'Failed to initialize conversation store:', error)
    return undefined
  }
}

/**
 * Create the memory manager: hybrid (keyword + vector) search with embeddings configured,
 * keyword-only without them.
 *
 * No embeddings used to mean no memory at all, while memory_search and memory_get were still
 * offered as stubs that only ever answered "not initialized" -- an operator spent a whole
 * deployment hand-editing MEMORY.md because of it. The manager's search was built to run on
 * keyword (FTS) alone, so it does: the tools, recall and daily-log indexing all work, only
 * semantic matching is missing. An embedding provider that fails to construct degrades the
 * same way rather than taking memory down with it.
 */
export function createMemory(config: RuntimeConfig): MemoryManager | undefined {
  // Off means off: no memory.db opened, no embeddings client built. Every consumer already
  // takes an absent manager (recall, extraction, compaction flush, tasks, /memory, /info).
  if (config.memory?.enabled === false) {
    log.info('main', 'Memory: off ([memory] enabled = false)')
    return undefined
  }
  const workspaceDir = config.workspace.path
  const embeddingsConfig = config.local.embeddings
  if (embeddingsConfig) {
    try {
      const embeddings = createEmbeddingProvider(embeddingsConfig.provider, {
        endpoint: embeddingsConfig.endpoint,
        model: embeddingsConfig.model,
        dimensions: embeddingsConfig.dimensions,
        multimodal: embeddingsConfig.multimodal,
        apiKey: embeddingsConfig.apiKey,
        baseUrl: embeddingsConfig.baseUrl,
      })
      const memory = createMemoryManager({
        workspaceDir,
        embeddings,
        embeddingDimensions: embeddingsConfig.dimensions,
      })
      log.info(
        'main',
        `Memory system initialized: ${embeddingsConfig.provider}/${embeddingsConfig.model} @ ${embeddingsConfig.endpoint}`,
      )
      return memory
    } catch (error) {
      log.warn(
        'main',
        'Embedding provider failed to start; memory falls back to keyword search:',
        error,
      )
    }
  }

  try {
    const memory = createMemoryManager({ workspaceDir })
    if (!embeddingsConfig) {
      log.info('main', 'Memory system initialized with keyword search (no embeddings configured)')
    }
    return memory
  } catch (error) {
    log.warn('main', 'Failed to initialize memory system:', error)
    return undefined
  }
}

/**
 * Extract CodeAgentConfig from RuntimeConfig if a code agent channel is configured.
 */
export function getCodeAgentConfig(config: RuntimeConfig): CodeAgentConfig | undefined {
  const cc = config.channels.codeAgent
  if (!cc) return undefined
  return {
    provider: cc.provider,
    // Dropping this here silently disabled the configured failover chain.
    providers: cc.providers,
    permissionMode: cc.permissionMode,
    model: cc.model,
    workingDir: cc.workingDir,
    maxTurns: cc.maxTurns,
    timeoutMs: cc.timeoutMs,
    idleTimeoutMs: cc.idleTimeoutMs,
    acpCommand: cc.acpCommand,
    antigravityPath: cc.antigravityPath,
    antigravityHome: cc.antigravityHome,
  }
}

/**
 * Extract GitHubConfig from RuntimeConfig if GITHUB_TOKEN is set.
 */
function getGitHubConfig(config: RuntimeConfig): GitHubConfig | undefined {
  if (!config.github) return undefined
  return {
    token: config.github.token,
    defaultOwner: config.github.defaultOwner,
    defaultRepo: config.github.defaultRepo,
  }
}

/**
 * Load skills from bundled + configured directories.
 * Bundled skills are loaded first so user directories can override them.
 */
/** Where skills are loaded from: the bundled ones first (unless turned off), then the configured. */
export function skillDirs(skills: { dirs: string[]; bundled?: boolean }): string[] {
  const bundledDir = join(import.meta.dir, 'skills', 'bundled')
  return skills.bundled === false ? [...skills.dirs] : [bundledDir, ...skills.dirs]
}

async function loadSkills(config: RuntimeConfig): Promise<Skill[]> {
  const allDirs = skillDirs(config.skills)

  try {
    const skills = await loadSkillsFromDirectories(allDirs)
    const enabled = skills.filter((s) => s.enabled)
    if (enabled.length > 0) {
      log.info('main', `Skills loaded: ${enabled.map((s) => s.name).join(', ')}`)
    }
    return enabled
  } catch (error) {
    log.warn('main', 'Failed to load skills:', error)
    return []
  }
}

/**
 * Create task store if tasks are enabled.
 */
function createTasks(config: RuntimeConfig): TaskStore | undefined {
  if (!config.tasks.enabled) {
    log.info('main', 'Background tasks disabled')
    return undefined
  }

  try {
    const dbPath = join(config.workspace.path, 'tasks.db')
    const store = createTaskStore(dbPath)
    log.debug('main', `Task store initialized (max ${config.tasks.maxActiveTasks} active tasks)`)
    return store
  } catch (error) {
    log.warn('main', 'Failed to initialize task store:', error)
    return undefined
  }
}

/**
 * Bootstrap all shared services from config.
 */
export async function createAppServices(config: RuntimeConfig): Promise<AppServices> {
  // Load skills in parallel with endpoint resolution and server props probing.
  const skillsPromise = loadSkills(config)

  // Before anything reads the endpoint: the props probe, the providers and the tokenizer all
  // take config.local.endpoint, so resolving here is the only place that needs to know.
  if (config.local.witchgrid) {
    const { fallbackEndpoint, ...target } = config.local.witchgrid
    config.local.endpoint = await resolveOperatorEndpoint(target, fallbackEndpoint)
  }

  // The server's n_ctx is a hard limit — a prompt one token over is rejected wholesale, and
  // token estimates run enough below real counts that a config within a few percent of the
  // server window overflows it in practice. Clamp before anything downstream captures the
  // value (providers, budget tracker, fitting all read config.local.contextLength).
  // Subscription side work or disabled (`none`) has no llama-server to ask.
  const serverProps =
    config.local.isClaude ||
    config.local.isCodex ||
    config.local.isAntigravity ||
    config.local.isNone
      ? undefined
      : await probeServerProps(config.local.endpoint, config.local.apiKey)
  const serverCtx = serverContextLength(serverProps)
  // Kept for /context, which may not set a window larger than the server's slot.
  if (serverCtx !== undefined) config.local.serverContextLength = serverCtx
  if (serverCtx !== undefined && config.local.contextLength > serverCtx) {
    log.warn(
      'bootstrap',
      `Configured context_length (${config.local.contextLength}) exceeds server n_ctx (${serverCtx}) — clamping`,
    )
    config.local.contextLength = serverCtx
  }

  // Pick the tool-calling dialect before anything renders a system prompt: the syntax we
  // ask for has to be the syntax we parse (see src/tools/dialects.ts).
  const dialect = setToolDialect(config.local.toolFormat)
  const providers = createProviderRegistry(config)

  log.info('main', `Local provider: ${providers.local.name} (tool format: ${dialect.name})`)

  const memory = createMemory(config)

  // Tier 2: index daily conversation logs into vector search (async, non-blocking)
  if (memory) {
    indexDailyLogs(memory, memory.getFiles()).catch((error) => {
      log.warn('main', 'Daily log indexing failed:', error)
    })

    // Prune stale extracted memories shortly after startup and daily; unref'd so a one-shot run still exits.
    const runGc = (): void => {
      try {
        memory.collectGarbage()
      } catch (error) {
        log.warn('main', 'Memory GC failed:', error)
      }
    }
    setTimeout(runGc, 0).unref()
    setInterval(runGc, GC_INTERVAL_MS).unref()
  }

  // Working memory (transient context with TTL). A memory store too, so it stays closed with
  // memory off.
  let workingMemory: WorkingMemory | undefined
  if (config.memory?.enabled !== false) {
    try {
      const wmDbPath = join(config.workspace.path, 'working-memory.db')
      workingMemory = createWorkingMemory(wmDbPath)
      log.debug('main', 'Working memory initialized')
    } catch (error) {
      log.warn('main', 'Failed to initialize working memory:', error)
    }
  }

  const conversations = createConversations(config)
  const taskStore = createTasks(config)
  const skills = await skillsPromise
  const browser = new BrowserManager({
    useRealProfile: config.browser.useRealProfile,
    profileStoreDir: join(config.workspace.path, 'browser-profile'),
    ...(config.browser.executablePath ? { executablePath: config.browser.executablePath } : {}),
  })
  const processRegistry = createProcessRegistry()
  const codeAgentConfig = getCodeAgentConfig(config)
  const permissionSupervisor = createPermissionSupervisor({
    config: config.permissionSupervisor,
    // Deliberately the main model: the supervisor decides whether an action is safe to run,
    // which is not side work and must not silently drop to a smaller model.
    localProvider: providers.local,
    memory,
  })
  // Trace store first, so everything below is recorded from the start. Session runs reach it
  // through the bus: one subscriber for every entry point, every channel, every task.
  initTraces(
    join(config.workspace.path, 'traces.db'),
    config.tracing.verbosity,
    config.tracing.retentionDays,
  )
  journalSessionEvents()

  // Screenshot gating: unset in config means auto-detect from the endpoint's modalities.
  const visionSupported =
    config.tools.screenshot === 'auto' ? serverSupportsVision(serverProps) : undefined
  if (config.tools.screenshot === 'auto') {
    log.info(
      'bootstrap',
      `Endpoint vision support: ${visionSupported} — screenshot tool ${visionSupported ? 'enabled' : 'disabled'}`,
    )
  }
  const canSeeImages =
    (config.operator?.provider ?? 'local') !== 'local'
      ? true
      : serverProps?.modalities
        ? serverSupportsVision(serverProps)
        : undefined
  const toolExecutor = createDefaultToolExecutor(
    config,
    memory,
    codeAgentConfig
      ? { ...codeAgentConfig, localProvider: providers.local, memory, permissionSupervisor }
      : undefined,
    getGitHubConfig(config),
    browser,
    processRegistry,
    skills,
    conversations,
    visionSupported,
    canSeeImages,
  )
  // MCP tools join the same executor as the builtins, so safety and permissions apply to
  // them identically. A server that is down costs its own tools and nothing else.
  const mcpConnections: McpConnection[] = []
  if (config.mcp?.servers?.length) {
    const { connectMcpServers } = await import('./mcp/client')
    const { tools: mcpTools, connections } = await connectMcpServers(config.mcp.servers)
    mcpConnections.push(...connections)
    if (mcpTools.length > 0) toolExecutor.registerAll(mcpTools)

    // Peer discovery, once the registry's tools exist. Announce this instance, then resolve
    // peers from the registry and add any the config did not already name. Config wins on a
    // collision: a hand-pinned URL was pinned for a reason. The mailbox needs the same
    // registration, address or not: Wald refuses mail from, and holds none for, an unknown agent.
    //
    // Everything here is best-effort. A registry that is unreachable leaves the statically
    // configured peers exactly as they were -- an optional source of addresses must never be
    // able to stop the agent from starting.
    if (config.peerDiscovery?.enabled || config.peerDiscovery?.selfUrl || config.mailbox?.enabled) {
      try {
        const registry = config.peerDiscovery?.registry ?? config.mailbox?.registry ?? 'wald'
        const selfName = config.peerDiscovery?.selfName ?? config.source.instance ?? 'egirl'
        const self = resolveSelfUrl({
          selfUrl: config.peerDiscovery?.selfUrl,
          pairingUrl: config.pairing?.url,
          api: config.channels.api,
        })
        const identity = readIdentity(config.workspace.path)
        const agentCard = buildRuntimeCard({
          operatorProvider: config.operator?.provider ?? 'local',
          operatorModel: config.operator?.model,
          localModel: config.local.model,
          serverModel: serverModelName(serverProps),
          mailboxEnabled: config.mailbox?.enabled === true,
          peerDiscoveryEnabled: config.peerDiscovery?.enabled === true,
          host: hostname(),
        })
        await registerSelf({
          tools: mcpTools,
          selfName,
          registry,
          selfUrl: self.url,
          ...('reason' in self && { noUrlReason: self.reason }),
          description: config.peerDiscovery?.description,
          capabilities: config.peerDiscovery?.capabilities,
          defaultName: identityName(identity),
          defaultDescription: personaDescription(identity),
          hasMailbox: config.mailbox?.enabled,
          agentCard,
        })
        if (config.peerDiscovery?.enabled) {
          const found = await discoverPeers({ tools: mcpTools, selfName, registry })
          const before = config.peers?.length ?? 0
          config.peers = mergePeers(config.peers ?? [], found)
          if (config.peers.length !== before) {
            log.info(
              'peers',
              `Discovered ${config.peers.length - before} peer(s) from '${registry}': ${config.peers
                .slice(before)
                .map((p) => p.name)
                .join(', ')}`,
            )
          }
        }
      } catch (error) {
        log.warn(
          'peers',
          `Peer discovery failed, using configured peers: ${(error as Error).message}`,
        )
      }
    }
  }

  toolExecutor.setSafety(buildSafetyConfig(config))
  toolExecutor.setConfigPath(config.source.path)

  return {
    config,
    providers,
    memory,
    workingMemory,
    mcpConnections,
    conversations,
    taskStore,
    toolExecutor,
    skills,
    browser,
    processRegistry,
    permissionSupervisor,
    canSeeImages,
  }
}
