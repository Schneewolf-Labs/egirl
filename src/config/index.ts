import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { resolve } from 'path'
import { parse } from 'smol-toml'
import { peerTokenEnvKey } from '../peers/protocol'
import { resolveSwitchboardConfig } from '../switchboard/config'
import { setTheme } from '../ui/theme'
import { log } from '../util/logger'
import { parseCorsOrigins } from './cors'
import { deprecationWarnings } from './deprecations'
import { resolveReactionSets } from './discord-reactions'
import { resolveEscalationTo } from './escalation'
import { loadConfigFragments } from './fragments'
import { resolveImageGenConfig } from './image-gen'
import { resolveInboundImagesConfig } from './inbound-images'
import { resolvePrincipal } from './principal'
import { resolvePushConfig } from './push'
import { resolveRooms, resolveTeam } from './rooms'
import {
  type CodeAgentProvider,
  ConfigFragmentSchema,
  DEFAULT_MAX_TURNS,
  type EgirlConfig,
  InstanceFragmentSchema,
  type RuntimeConfig,
  type ThinkingLevel,
} from './schema'

export type { EgirlConfig, ImageBackendConfig, RuntimeConfig, ThinkingLevel } from './schema'

export interface LoadConfigOptions {
  instance?: string
}

type ConfigFragment = Record<string, unknown>

function getXmppDomain(service: string): string {
  try {
    return new URL(service).hostname
  } catch {
    // Fallback: strip protocol and port
    return (
      service
        .replace(/^[a-z]+:\/\//, '')
        .split(':')[0]
        ?.split('/')[0] ?? service
    )
  }
}

function parseThresholdEnv(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number between 0 and 1 (got "${raw}")`)
  }
  return value
}

function expandPath(path: string, workspaceDir?: string): string {
  let result = path.replace(/^~/, homedir())

  if (workspaceDir && result.includes('{workspace}')) {
    result = result.replace(/\{workspace\}/g, workspaceDir)
  }

  return resolve(result)
}

export function findConfigFile(): string | null {
  // EGIRL_CONFIG names the config file outright, bypassing the search below. The bench harness
  // uses it to run one-shot tasks against a hermetic config rather than the live persona's:
  // without it every ladder task lands in the operator's conversations.db, memory.db and audit
  // log, and the next run recalls the last one's tasks as prior context.
  const explicit = process.env.EGIRL_CONFIG
  if (explicit) return resolve(explicit)

  const candidates = [
    resolve(process.cwd(), 'egirl.toml'),
    resolve(homedir(), '.egirl', 'egirl.toml'),
    resolve(homedir(), '.config', 'egirl', 'egirl.toml'),
  ]

  for (const path of candidates) {
    if (existsSync(path)) return path
  }

  return null
}

function loadTomlConfig(path: string): EgirlConfig {
  const content = readFileSync(path, 'utf-8')
  return parse(content) as unknown as EgirlConfig
}

function isRecord(value: unknown): value is ConfigFragment {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMerge<T extends ConfigFragment>(base: T, ...overrides: unknown[]): T {
  const result: ConfigFragment = { ...base }

  for (const override of overrides) {
    if (!isRecord(override)) continue

    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) continue

      const existing = result[key]
      if (isRecord(existing) && isRecord(value)) {
        result[key] = deepMerge(existing, value)
      } else {
        result[key] = value
      }
    }
  }

  return result as T
}

/**
 * Substitute `$VAR` from the environment inside a string, anywhere it appears.
 *
 * The obvious shape for an auth header is `"Bearer $WALD_TOKEN"`, and matching only when the
 * whole value is `$VAR` sends that through verbatim — the server then rejects a token that
 * reads, literally, `Bearer $WALD_TOKEN`. That failure looks like a bad credential rather
 * than a config bug, which is a long way to walk for a missing substitution.
 *
 * An unset variable expands to empty rather than staying literal: a header that is visibly
 * missing its token fails immediately and legibly, where `$WALD_TOKEN` reaching the wire
 * invites the reader to think the value was somehow sent.
 */
export function expandEnvVars(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [
      k,
      v.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_, name) => process.env[name] ?? ''),
    ]),
  )
}

function stripCompositionSections(toml: EgirlConfig): ConfigFragment {
  const {
    defaults: _defaults,
    profiles: _profiles,
    personas: _personas,
    instances: _instances,
    ...rest
  } = toml as EgirlConfig & ConfigFragment
  return rest as ConfigFragment
}

function getNamedFragment(
  collection: unknown,
  name: string,
  label: string,
  schema: TSchema,
): ConfigFragment {
  if (!isRecord(collection)) {
    throw new Error(`Config references ${label} "${name}", but no [${label}s] are defined`)
  }

  const value = collection[name]
  if (!isRecord(value)) {
    const known = Object.keys(collection).join(', ')
    throw new Error(`Config references unknown ${label} "${name}" (known: ${known || 'none'})`)
  }

  if (!Value.Check(schema, value)) {
    const [first] = [...Value.Errors(schema, value)]
    const detail = first ? `${first.path || '/'} ${first.message}` : 'invalid config'
    throw new Error(`Invalid ${label} "${name}": ${detail}`)
  }

  return value
}

function resolveTomlConfig(
  toml: EgirlConfig,
  options: LoadConfigOptions = {},
): {
  toml: EgirlConfig
  instance?: string
  profile?: string
  persona?: string
} {
  const defaults = isRecord(toml.defaults) ? toml.defaults : {}
  const selectedInstance =
    options.instance ?? (typeof defaults.instance === 'string' ? defaults.instance : undefined)
  const instance = selectedInstance
    ? getNamedFragment(toml.instances, selectedInstance, 'instance', InstanceFragmentSchema)
    : undefined

  const selectedProfile =
    (instance && typeof instance.profile === 'string' ? instance.profile : undefined) ??
    (typeof defaults.profile === 'string' ? defaults.profile : undefined)
  const selectedPersona =
    (instance && typeof instance.persona === 'string' ? instance.persona : undefined) ??
    (typeof defaults.persona === 'string' ? defaults.persona : undefined)

  const profile = selectedProfile
    ? getNamedFragment(toml.profiles, selectedProfile, 'profile', ConfigFragmentSchema)
    : undefined
  const persona = selectedPersona
    ? getNamedFragment(toml.personas, selectedPersona, 'persona', ConfigFragmentSchema)
    : undefined

  const workspaceRoot =
    typeof defaults.workspace_root === 'string' ? defaults.workspace_root : '~/.egirl'
  const personaWithWorkspace = persona
    ? deepMerge(
        {},
        typeof selectedPersona === 'string' && !persona.workspace
          ? { workspace: { path: `${workspaceRoot}/personas/${selectedPersona}` } }
          : {},
        persona,
      )
    : undefined

  const instanceFragment = instance ? { ...instance } : undefined
  if (instanceFragment) {
    delete instanceFragment.profile
    delete instanceFragment.persona
  }

  const merged = deepMerge(
    stripCompositionSections(toml),
    profile,
    personaWithWorkspace,
    instanceFragment,
  )

  return {
    toml: merged as unknown as EgirlConfig,
    instance: selectedInstance,
    profile: selectedProfile,
    persona: selectedPersona,
  }
}

const defaultToml: EgirlConfig = {
  workspace: { path: '~/.egirl/workspace' },
  local: {
    endpoint: 'http://localhost:8080',
    model: 'qwen2.5-32b-instruct',
    context_length: 32768,
    max_concurrent: 2,
    tool_format: 'auto',
  },
  conversation: {
    enabled: true,
    max_age_days: 30,
    max_messages: 1000,
    compact_on_startup: true,
    context_compaction: true,
    context_rollover: false,
    consolidation_interval: 0,
    max_turns: 10,
  },
  skills: {
    dirs: ['~/.egirl/skills', '{workspace}/skills'],
    bundled: true,
  },
}

export function loadConfig(options: LoadConfigOptions = {}): RuntimeConfig {
  const configPath = findConfigFile()
  const baseToml: EgirlConfig = configPath ? loadTomlConfig(configPath) : defaultToml

  // Fragments merge over the base in filename order, so `egirl.d/zero.toml` can define an
  // instance without the main config being touched. Composition is by deep merge rather than
  // replacement: two fragments adding different instances both land, and a fragment overriding
  // one key of a profile leaves the rest of it alone.
  const fragments = configPath ? loadConfigFragments(configPath) : []
  const loadedToml = (
    fragments.length > 0
      ? deepMerge(baseToml as unknown as ConfigFragment, ...fragments.map((f) => f.toml))
      : baseToml
  ) as EgirlConfig

  const resolved = resolveTomlConfig(loadedToml, options)
  const toml = resolved.toml

  const workspacePath = expandPath(toml.workspace?.path ?? defaultToml.workspace.path)
  // [memory] enabled = false is the whole system off: it wins over the per-feature switches
  // below and over [tools] memory, so nothing downstream has to check two keys.
  const isMemoryEnabled = toml.memory?.enabled !== false

  if (!existsSync(workspacePath)) {
    mkdirSync(workspacePath, { recursive: true })
  }

  // Deprecated keys still load through 1.x, each with one warning (./deprecations).
  for (const warning of deprecationWarnings(toml)) log.warn('config', warning)

  // One KV slot per concurrent request by default: fewer pins concurrent sessions to the same
  // slot, where they evict each other's prompt cache. 0 (no pinning) is deliberate, not a warning.
  const localMaxConcurrent = toml.local?.max_concurrent ?? defaultToml.local.max_concurrent
  const cacheSlots = toml.local?.cache_slots ?? localMaxConcurrent
  if (cacheSlots > 0 && cacheSlots < localMaxConcurrent) {
    log.warn(
      'config',
      `[local] cache_slots = ${cacheSlots} is below max_concurrent = ${localMaxConcurrent}: concurrent sessions will share KV cache slots and evict each other's prompt cache`,
    )
  }

  const themeName = toml.theme ?? 'egirl'
  try {
    setTheme(themeName)
  } catch {
    // Falls back to default 'egirl' theme
  }

  const config: RuntimeConfig = {
    source: {
      ...(configPath && { path: configPath }),
      ...(fragments.length > 0 && { fragments: fragments.map((fragment) => fragment.path) }),
      ...(resolved.instance && { instance: resolved.instance }),
      ...(resolved.profile && { profile: resolved.profile }),
      ...(resolved.persona && { persona: resolved.persona }),
      codeAgentUsesClaudeCodeFallback: !toml.channels?.code_agent && !!toml.channels?.claude_code,
      tasksConfiguredButGated: !!toml.tasks && !toml.tools?.tasks,
    },
    theme: themeName,
    thinking: {
      level: (toml.thinking?.level ?? 'off') as ThinkingLevel,
      budgetTokens: toml.thinking?.budget_tokens,
      showThinking: toml.thinking?.show_thinking ?? true,
    },
    cli: {
      isTerminalTitle: toml.cli?.terminal_title ?? true,
    },
    workspace: {
      path: workspacePath,
    },
    ...(toml.user?.name ? { user: { name: toml.user.name } } : {}),
    local: {
      // EGIRL_LOCAL_ENDPOINT / EGIRL_LOCAL_MODEL point a single run at a different llama-server
      // without touching egirl.toml. That is what makes it possible to bench the same cases
      // against another machine — a 4090 running a Q4 quant, say — and compare the results,
      // rather than only ever measuring the box that happens to hold the config file.
      endpoint:
        process.env.EGIRL_LOCAL_ENDPOINT ?? toml.local?.endpoint ?? defaultToml.local.endpoint,
      model: process.env.EGIRL_LOCAL_MODEL ?? toml.local?.model ?? defaultToml.local.model,
      contextLength: toml.local?.context_length ?? defaultToml.local.context_length,
      maxConcurrent: localMaxConcurrent,
      cacheSlots,
      toolFormat: toml.local?.tool_format ?? defaultToml.local.tool_format ?? 'auto',
      staleStreamTimeoutMs: toml.local?.stale_stream_timeout_ms ?? 300_000,
      // Secret prefers .env; toml is a fallback for a fully-local setup.
      ...((process.env.EGIRL_LOCAL_API_KEY ?? toml.local?.api_key) && {
        apiKey: process.env.EGIRL_LOCAL_API_KEY ?? toml.local?.api_key,
      }),
      ...(toml.local?.hosted && { isHosted: true }),
      ...(toml.local?.provider === 'claude' && { isClaude: true }),
      ...(toml.local?.provider === 'codex' && { isCodex: true }),
      ...(toml.local?.provider === 'antigravity' && { isAntigravity: true }),
      ...(toml.local?.provider === 'none' && { isNone: true }),
      // EGIRL_LOCAL_ENDPOINT still wins outright: a one-off run pointed at a specific server
      // (the bench) must not be redirected to whatever the fleet is serving.
      ...(toml.local?.witchgrid &&
        !process.env.EGIRL_LOCAL_ENDPOINT && {
          witchgrid: {
            url: toml.local.witchgrid.url,
            profile: toml.local.witchgrid.profile,
            ...(toml.local.endpoint && { fallbackEndpoint: toml.local.endpoint }),
            ...((process.env.WITCHGRID_SHARED_SECRET ?? toml.local.witchgrid.token) && {
              token: process.env.WITCHGRID_SHARED_SECRET ?? toml.local.witchgrid.token,
            }),
          },
        }),
      // Undefined means "let the server decide", which is llama.cpp's 0.8. Set 0 to make runs
      // reproducible — see EGIRL_LOCAL_TEMPERATURE, which the bench uses.
      ...(process.env.EGIRL_LOCAL_TEMPERATURE !== undefined || toml.local?.temperature !== undefined
        ? {
            temperature:
              process.env.EGIRL_LOCAL_TEMPERATURE !== undefined
                ? Number(process.env.EGIRL_LOCAL_TEMPERATURE)
                : toml.local?.temperature,
          }
        : {}),
      ...(toml.local?.auxiliary && {
        auxiliary: {
          // Defaults to the main endpoint: the common setup is one llama-server holding both
          // models, or a second server on another port.
          endpoint:
            toml.local.auxiliary.endpoint ?? toml.local.endpoint ?? defaultToml.local.endpoint,
          model: toml.local.auxiliary.model,
          maxConcurrent: toml.local.auxiliary.max_concurrent,
          temperature: toml.local.auxiliary.temperature,
        },
      }),
      ...(toml.local?.embeddings && {
        embeddings: {
          provider: toml.local.embeddings.provider ?? 'qwen3-vl',
          endpoint: toml.local.embeddings.endpoint,
          model: toml.local.embeddings.model,
          dimensions: toml.local.embeddings.dimensions ?? 2048,
          multimodal: toml.local.embeddings.multimodal ?? true,
          apiKey: toml.local.embeddings.api_key,
          baseUrl: toml.local.embeddings.base_url,
        },
      }),
    },
    conversation: {
      enabled: toml.conversation?.enabled ?? true,
      maxAgeDays: toml.conversation?.max_age_days ?? 30,
      maxMessages: toml.conversation?.max_messages ?? 1000,
      compactOnStartup: toml.conversation?.compact_on_startup ?? true,
      contextCompaction: toml.conversation?.context_compaction ?? true,
      contextRollover: toml.conversation?.context_rollover ?? false,
      consolidationInterval: toml.conversation?.consolidation_interval ?? 0,
      maxTurns: toml.conversation?.max_turns ?? DEFAULT_MAX_TURNS,
      turnTimestamps: toml.conversation?.turn_timestamps ?? true,
    },
    recovery: {
      continuationRetries: toml.recovery?.continuation_retries ?? 3,
      nudgeRetries: toml.recovery?.nudge_retries ?? 3,
      emptyRetries: toml.recovery?.empty_retries ?? 2,
    },
    channels: {},
    safety: {
      enabled: toml.safety?.enabled ?? true,
      commandFilter: {
        enabled: toml.safety?.command_filter?.enabled ?? true,
        mode: (toml.safety?.command_filter?.mode as 'block' | 'allow') ?? 'block',
        blockedPatterns: toml.safety?.command_filter?.blocked_patterns ?? [],
        extraAllowed: toml.safety?.command_filter?.extra_allowed ?? [],
      },
      pathSandbox: {
        enabled: toml.safety?.path_sandbox?.enabled ?? true,
        allowedPaths: (toml.safety?.path_sandbox?.allowed_paths ?? [workspacePath]).map((p) =>
          expandPath(p, workspacePath),
        ),
      },
      sensitiveFiles: {
        enabled: toml.safety?.sensitive_files?.enabled ?? true,
        patterns: toml.safety?.sensitive_files?.patterns ?? [],
      },
      auditLog: {
        enabled: toml.safety?.audit_log?.enabled ?? true,
        path: toml.safety?.audit_log?.path
          ? expandPath(toml.safety.audit_log.path, workspacePath)
          : undefined,
      },
      permissionRules: {
        allow: toml.safety?.permission_rules?.allow ?? [],
        deny: toml.safety?.permission_rules?.deny ?? [],
      },
      egress: {
        enabled: toml.safety?.egress?.enabled ?? true,
        protect: toml.safety?.egress?.protect ?? [],
        secretsFromEnv: toml.safety?.egress?.secrets_from_env ?? true,
        blockFromHeader: toml.safety?.egress?.block_from_header ?? true,
      },
      notifyUser: toml.safety?.notify_user ?? true,
    },
    memory: {
      enabled: isMemoryEnabled,
      proactiveRetrieval: isMemoryEnabled && (toml.memory?.proactive_retrieval ?? true),
      scoreThreshold:
        parseThresholdEnv('EGIRL_MEMORY_SCORE_THRESHOLD') ?? toml.memory?.score_threshold ?? 0.35,
      minMatchQuality:
        parseThresholdEnv('EGIRL_MEMORY_MIN_MATCH_QUALITY') ??
        toml.memory?.min_match_quality ??
        0.25,
      maxResults: toml.memory?.max_results ?? 5,
      maxTokensBudget: toml.memory?.max_tokens_budget ?? 2000,
      autoExtract: isMemoryEnabled && (toml.memory?.auto_extract ?? true),
      extractionMinMessages: toml.memory?.extraction_min_messages ?? 2,
      extractionMaxPerTurn: toml.memory?.extraction_max_per_turn ?? 5,
    },
    tasks: {
      enabled: toml.tasks?.enabled ?? true,
      tickIntervalMs: toml.tasks?.tick_interval_ms ?? 30000,
      maxActiveTasks: toml.tasks?.max_active_tasks ?? 20,
      maxPendingAt: toml.tasks?.max_pending_at ?? 50,
      maxConcurrentTasks: toml.tasks?.max_concurrent_tasks ?? 1,
      taskTimeoutMs: toml.tasks?.task_timeout_ms ?? 1_800_000,
      selfReview: toml.tasks?.self_review ?? true,
      skipNoopExtraction: toml.tasks?.skip_noop_extraction ?? true,
      extensions: toml.tasks?.extensions ?? true,
      maxExtensions: toml.tasks?.max_extensions ?? 2,
      maxExtensionRatio: toml.tasks?.max_extension_ratio ?? 1.0,
      discoveryEnabled: toml.tasks?.discovery_enabled ?? true,
      discoveryIntervalMs: toml.tasks?.discovery_interval_ms ?? 7_200_000,
      idleThresholdMs: toml.tasks?.idle_threshold_ms ?? 600000,
      heartbeat: {
        enabled: toml.tasks?.heartbeat?.enabled ?? true,
        schedule: toml.tasks?.heartbeat?.schedule ?? '*/30 * * * *',
        businessHours: toml.tasks?.heartbeat?.business_hours,
      },
    },
    permissionSupervisor: {
      mode: toml.permission_supervisor?.mode ?? 'supervised',
      defaultAction: toml.permission_supervisor?.default_action ?? 'allow',
      thinkBeforeDeciding: toml.permission_supervisor?.think_before_deciding ?? true,
      minConfidence: toml.permission_supervisor?.min_confidence ?? 0.65,
      askUserBelowConfidence: toml.permission_supervisor?.ask_user_below_confidence ?? false,
      readOnlyTier: toml.permission_supervisor?.read_only_tier ?? true,
      // Off by default: recalled project memories made the judge enforce procedure instead of risk.
      memoryRecall: toml.permission_supervisor?.memory_recall ?? false,
      memoryWrite: toml.permission_supervisor?.memory_write ?? false,
      escalation: {
        timeoutMs: toml.permission_supervisor?.escalation?.timeout_ms ?? 600000,
        onUnanswered: toml.permission_supervisor?.escalation?.on_unanswered ?? 'continue',
      },
      policy: {
        allow: toml.permission_supervisor?.policy?.allow ?? [],
        deny: toml.permission_supervisor?.policy?.deny ?? [],
        askUser: toml.permission_supervisor?.policy?.ask_user ?? [],
      },
    },
    browser: {
      useRealProfile: toml.browser?.use_real_profile ?? false,
      ...(toml.browser?.executable_path
        ? { executablePath: expandPath(toml.browser.executable_path, workspacePath) }
        : {}),
    },
    tools: {
      files: toml.tools?.files ?? true,
      exec: toml.tools?.exec ?? true,
      calculate: toml.tools?.calculate ?? true,
      runCode: toml.tools?.run_code ?? false,
      process: toml.tools?.process ?? false,
      git: toml.tools?.git ?? true,
      memory: isMemoryEnabled && (toml.tools?.memory ?? true),
      browser: toml.tools?.browser ?? false,
      github: toml.tools?.github ?? false,
      tasks: toml.tools?.tasks ?? false,
      codeAgent: toml.tools?.code_agent ?? false,
      peers: toml.tools?.peers ?? true,
      consult: toml.tools?.consult ?? true,
      consultFiles: toml.tools?.consult_files ?? true,
      webResearch: toml.tools?.web_research ?? true,
      webResearchPrivate: toml.tools?.web_research_private ?? true,
      webSearch: toml.tools?.web_search ?? true,
      screenshot: toml.tools?.screenshot ?? 'auto',
      sessionSearch: toml.tools?.session_search ?? true,
      skillManage: toml.tools?.skill_manage ?? true,
    },
    tracing: {
      verbosity: toml.tracing?.verbosity ?? 'verbose',
      retentionDays: toml.tracing?.retention_days ?? 14,
    },
    skills: {
      dirs: (toml.skills?.dirs ?? defaultToml.skills.dirs).map((d) => expandPath(d, workspacePath)),
      bundled: toml.skills?.bundled ?? true,
    },
    runCode: {
      languages: toml.run_code?.languages ?? ['python'],
      timeoutMs: toml.run_code?.timeout_ms ?? 10_000,
      memoryMb: toml.run_code?.memory_mb ?? 512,
      binaries: Object.fromEntries(
        Object.entries(toml.run_code?.binaries ?? {}).map(([k, v]) => [
          k,
          expandPath(v, workspacePath),
        ]),
      ),
    },
  }

  const inboundImages = resolveInboundImagesConfig(toml.inbound_images, workspacePath)
  if (inboundImages) config.inboundImages = inboundImages

  const discordToken = process.env.DISCORD_TOKEN

  if (discordToken && toml.channels?.discord) {
    config.channels.discord = {
      token: discordToken,
      allowedChannels: toml.channels.discord.allowed_channels ?? ['dm'],
      allowedUsers: toml.channels.discord.allowed_users ?? [],
      ...(toml.channels.discord.dm_users && { dmUsers: toml.channels.discord.dm_users }),
      ownerUsers: toml.channels.discord.owner_users ?? [],
      passiveChannels: toml.channels.discord.passive_channels ?? [],
      batchWindowMs: toml.channels.discord.batch_window_ms ?? 3000,
      wakeWords: toml.channels.discord.wake_words ?? [],
      conversationWindowMs: toml.channels.discord.conversation_window_ms ?? 120000,
      requireWake: toml.channels.discord.require_wake ?? true,
      attachImagesFrom: toml.channels.discord.attach_images_from ?? [],
      workspacePath,
      builtinPermission: toml.channels.discord.builtin_permission ?? 'everyone',
      streamReplies: toml.channels.discord.stream_replies ?? true,
      reactOnlyReplies: toml.channels.discord.react_only_replies ?? true,
      threads: toml.channels.discord.threads ?? true,
      pins: toml.channels.discord.pins ?? true,
      teamChannels: toml.channels.discord.team_channels ?? [],
      maxBotHops: toml.channels.discord.max_bot_hops ?? 6,
      ...(inboundImages && {
        saveInboundImages: {
          workspaceDir: workspacePath,
          dir: inboundImages.saveDir,
          keep: inboundImages.keep,
        },
      }),
      reactions: resolveReactionSets(
        toml.channels.discord.reactions,
        resolved.profile ? `[profiles.${resolved.profile}]` : '[channels.discord]',
      ),
      // Public to every guild the bot is in: only an explicit enabled = true turns it on.
      ...(toml.channels.discord.presence?.enabled === true && {
        presence: {
          enabled: true,
          ...(typeof toml.channels.discord.presence.idle_text === 'string' && {
            idleText: toml.channels.discord.presence.idle_text,
          }),
        },
      }),
    }
  }

  const xmppUsername = process.env.XMPP_USERNAME
  const xmppPassword = process.env.XMPP_PASSWORD

  if (xmppUsername && xmppPassword && toml.channels?.xmpp) {
    const xmppConf = toml.channels.xmpp
    const service = xmppConf.service ?? 'xmpp://localhost:5222'
    config.channels.xmpp = {
      service,
      domain: xmppConf.domain ?? getXmppDomain(service),
      username: xmppUsername,
      password: xmppPassword,
      resource: xmppConf.resource,
      allowedJids: xmppConf.allowed_jids ?? [],
    }
  }

  const telegramToken = process.env.TELEGRAM_BOT_TOKEN

  if (telegramToken && toml.channels?.telegram) {
    config.channels.telegram = {
      token: telegramToken,
      allowedUsers: toml.channels.telegram.allowed_users ?? [],
    }
  }

  const matrixToken = process.env.MATRIX_ACCESS_TOKEN
  const matrixUsername = process.env.MATRIX_USERNAME
  const matrixPassword = process.env.MATRIX_PASSWORD
  const hasMatrixAuth = !!matrixToken || !!(matrixUsername && matrixPassword)

  if (hasMatrixAuth && toml.channels?.matrix) {
    const matrixConf = toml.channels.matrix
    config.channels.matrix = {
      homeserver: matrixConf.homeserver ?? 'https://matrix.org',
      ...(matrixToken ? { accessToken: matrixToken } : {}),
      ...(matrixUsername ? { username: matrixUsername } : {}),
      ...(matrixPassword ? { password: matrixPassword } : {}),
      allowedUsers: matrixConf.allowed_users ?? [],
      allowedRooms: matrixConf.allowed_rooms ?? [],
      autoJoin: matrixConf.auto_join ?? true,
    }
  }

  if (toml.channels?.api) {
    const bearerToken = process.env.EGIRL_API_TOKEN
    // A relay token equal to the admin token would let every admin client assert callers.
    const relayToken = process.env.EGIRL_RELAY_TOKEN
    if (relayToken && relayToken === bearerToken) {
      throw new Error('EGIRL_RELAY_TOKEN must differ from EGIRL_API_TOKEN')
    }
    config.channels.api = {
      host: toml.channels.api.host ?? '127.0.0.1',
      port: toml.channels.api.port ?? 3000,
      openaiExtract: toml.channels.api.openai_extract ?? false,
      exposeProgress: toml.channels.api.expose_progress ?? false,
      corsOrigins: parseCorsOrigins(toml.channels.api.cors_origins ?? []),
      ...(bearerToken && { bearerToken }),
      ...(relayToken && { relayToken }),
      ...(toml.channels.api.max_sessions && { maxSessions: toml.channels.api.max_sessions }),
    }
  }

  if (toml.channels?.claude_code) {
    const cc = toml.channels.claude_code
    config.channels.claudeCode = {
      permissionMode: cc.permission_mode ?? 'bypassPermissions',
      model: cc.model,
      workingDir: cc.working_dir ? expandPath(cc.working_dir, workspacePath) : workspacePath,
      maxTurns: cc.max_turns,
    }
  }

  const codeAgentChannel = toml.channels?.code_agent ?? toml.channels?.claude_code
  if (codeAgentChannel) {
    const cc = codeAgentChannel
    config.channels.codeAgent = {
      provider: cc.provider ?? 'claude',
      // `claude_code` is the legacy alias for this channel and has no providers list.
      providers: 'providers' in cc ? (cc.providers as CodeAgentProvider[] | undefined) : undefined,
      permissionMode: cc.permission_mode ?? 'bypassPermissions',
      model: cc.model,
      workingDir: cc.working_dir ? expandPath(cc.working_dir, workspacePath) : workspacePath,
      maxTurns: cc.max_turns,
      timeoutMs: 'timeout_ms' in cc ? (cc.timeout_ms as number | undefined) : undefined,
      idleTimeoutMs:
        'idle_timeout_ms' in cc ? (cc.idle_timeout_ms as number | undefined) : undefined,
      acpCommand: 'acp_command' in cc ? (cc.acp_command as string[] | undefined) : undefined,
      antigravityPath:
        'antigravity_path' in cc && typeof cc.antigravity_path === 'string'
          ? expandPath(cc.antigravity_path, workspacePath)
          : undefined,
      antigravityHome:
        'antigravity_home' in cc && typeof cc.antigravity_home === 'string'
          ? expandPath(cc.antigravity_home, workspacePath)
          : undefined,
    }
  }

  const githubToken = process.env.GITHUB_TOKEN
  if (githubToken) {
    config.github = {
      token: githubToken,
      defaultOwner: toml.github?.default_owner,
      defaultRepo: toml.github?.default_repo,
    }
  }

  if (toml.searxng?.url) {
    const searxngApiKey = process.env.SEARXNG_API_KEY
    config.searxng = {
      url: toml.searxng.url,
      ...(searxngApiKey && { apiKey: searxngApiKey }),
    }
  }

  if (toml.peers && toml.peers.length > 0) {
    config.peers = toml.peers.map((p) => {
      const token = process.env[peerTokenEnvKey(p.name)]
      return {
        name: p.name,
        url: p.url.replace(/\/+$/, ''),
        ...(token && { token }),
        timeoutMs: p.timeout_ms ?? 120_000,
      }
    })
  }

  if (toml.consultants && toml.consultants.length > 0) {
    config.consultants = toml.consultants.map((c) => {
      const apiKey = process.env[`EGIRL_CONSULTANT_${c.name.toUpperCase()}_KEY`]
      return {
        name: c.name,
        endpoint: c.endpoint.replace(/\/+$/, ''),
        model: c.model,
        contextLength: c.context_length ?? 131072,
        maxTokens: c.max_tokens ?? 8192,
        timeoutMs: c.timeout_ms ?? 600_000,
        ...(c.temperature !== undefined && { temperature: c.temperature }),
        ...(c.vision && { vision: true }),
        ...(apiKey && { apiKey }),
      }
    })
  }

  if (toml.operator) {
    const provider = toml.operator.provider ?? 'local'
    if (
      provider !== 'local' &&
      provider !== 'claude' &&
      provider !== 'codex' &&
      provider !== 'antigravity'
    ) {
      throw new Error(
        `[operator] provider must be "local", "claude", "codex" or "antigravity", got "${provider}"`,
      )
    }
    if (toml.operator.image_generation && provider !== 'codex' && provider !== 'antigravity') {
      throw new Error('[operator] image_generation needs provider = "codex" or "antigravity"')
    }
    config.operator = {
      provider,
      ...(toml.operator.model && { model: toml.operator.model }),
      ...(toml.operator.image_generation && { imageGeneration: true }),
      ...(toml.operator.antigravity_path && {
        antigravityPath: expandPath(toml.operator.antigravity_path, workspacePath),
      }),
      ...(toml.operator.antigravity_home && {
        antigravityHome: expandPath(toml.operator.antigravity_home, workspacePath),
      }),
    }
  }

  const { imageGen, antigravityImageGen } = resolveImageGenConfig(toml.image_gen, process.env, {
    antigravityOperator: config.operator?.provider === 'antigravity',
  })
  if (imageGen) config.imageGen = imageGen
  if (antigravityImageGen && config.operator) {
    config.operator.imageGeneration = true
  }

  // EGIRL_TUTOR_ENDPOINT + EGIRL_TUTOR_MODEL switch the tutor on for one run without a
  // [tutor] section, the way EGIRL_LOCAL_* repoint the operator — a bench run opts in from env.
  const tutorEndpoint = process.env.EGIRL_TUTOR_ENDPOINT ?? toml.tutor?.endpoint
  const tutorModel = process.env.EGIRL_TUTOR_MODEL ?? toml.tutor?.model
  if (tutorEndpoint && tutorModel) {
    const apiKey = process.env.EGIRL_TUTOR_API_KEY
    config.tutor = {
      // The provider appends /v1/chat/completions; accept the base URL hosted APIs document.
      endpoint: tutorEndpoint.replace(/\/+$/, '').replace(/\/v1$/, ''),
      model: tutorModel,
      maxConcurrent: toml.tutor?.max_concurrent ?? 4,
      timeoutMs: toml.tutor?.timeout_ms ?? 600_000,
      ...(toml.tutor?.temperature !== undefined && { temperature: toml.tutor.temperature }),
      ...(apiKey && { apiKey }),
    }
  }
  const isHostedOperator = (config.operator?.provider ?? 'local') !== 'local'
  if (config.local.isClaude && config.operator?.provider !== 'claude') {
    throw new Error(
      '[local] provider = "claude" needs [operator] provider = "claude": Claude does the side work only on an instance that is Claude already',
    )
  }
  if (config.local.isCodex) {
    if (config.operator?.provider !== 'codex') {
      throw new Error('[local] provider = "codex" needs [operator] provider = "codex"')
    }
    if (!(process.env.EGIRL_LOCAL_MODEL ?? toml.local?.model)?.trim()) {
      throw new Error('[local] provider = "codex" requires an explicit Codex model')
    }
    if (config.local.auxiliary || config.local.witchgrid || config.local.isHosted) {
      throw new Error('[local] provider = "codex" cannot use auxiliary, witchgrid or hosted')
    }
  }
  if (config.local.isAntigravity) {
    if (config.operator?.provider !== 'antigravity') {
      throw new Error('[local] provider = "antigravity" needs [operator] provider = "antigravity"')
    }
    if (config.local.auxiliary || config.local.witchgrid || config.local.isHosted) {
      throw new Error('[local] provider = "antigravity" cannot use auxiliary, witchgrid or hosted')
    }
    // Without an explicit [local] model, clear the llama default so Antigravity uses its account default.
    if (!(process.env.EGIRL_LOCAL_MODEL ?? toml.local?.model)?.trim()) {
      config.local.model = ''
    }
  }
  if (config.local.isNone && !isHostedOperator) {
    throw new Error(
      '[local] provider = "none" requires a hosted [operator] (claude, codex or antigravity)',
    )
  }
  // A hosted operator that leaves [local] unconfigured (no endpoint or subscription helper)
  // runs without a local llama-server rather than probing the default localhost:8080.
  if (
    isHostedOperator &&
    !config.local.isClaude &&
    !config.local.isCodex &&
    !config.local.isAntigravity &&
    !config.local.isNone &&
    !process.env.EGIRL_LOCAL_ENDPOINT &&
    !toml.local?.endpoint &&
    !toml.local?.witchgrid
  ) {
    config.local.isNone = true
  }

  if (toml.report?.to) {
    config.report = {
      to: toml.report.to,
      askTimeoutMs: toml.report.ask_timeout_ms ?? 1_800_000,
    }
  }
  const principal = resolvePrincipal(toml.principal)
  if (principal) config.principal = principal
  const homeChannels = [
    ...(config.channels.discord?.allowedChannels ?? []),
    ...(config.channels.discord?.passiveChannels ?? []),
  ]
  const rooms = resolveRooms(toml.rooms, homeChannels)
  if (rooms) config.rooms = rooms
  const team = resolveTeam(toml.team)
  if (team) config.team = team
  const escalationTo = resolveEscalationTo(
    toml.permission_supervisor?.escalation?.to,
    config.report?.to,
  )
  if (escalationTo) config.permissionSupervisor.escalation.to = escalationTo

  if (toml.pairing?.link || toml.pairing?.url) {
    config.pairing = {
      ...(toml.pairing.link && { link: toml.pairing.link }),
      ...(toml.pairing.url && { url: toml.pairing.url.replace(/\/+$/, '') }),
    }
  }

  // Read even when discovery is off: a mailbox registers too, and announces the same card.
  if (toml.peer_discovery) {
    config.peerDiscovery = {
      enabled: toml.peer_discovery.enabled === true,
      ...(toml.peer_discovery.registry && { registry: toml.peer_discovery.registry }),
      ...(toml.peer_discovery.self_name && { selfName: toml.peer_discovery.self_name }),
      ...(toml.peer_discovery.self_url && { selfUrl: toml.peer_discovery.self_url }),
      ...(toml.peer_discovery.description && { description: toml.peer_discovery.description }),
      ...(toml.peer_discovery.capabilities && {
        capabilities: toml.peer_discovery.capabilities,
      }),
    }
  }

  if (toml.mailbox?.enabled) {
    const trustedSenders = toml.mailbox.trusted_senders
      ?.map((s) => s.trim())
      .filter((s) => s.length > 0)
    config.mailbox = {
      enabled: true,
      registry: toml.mailbox.registry ?? 'wald',
      schedule: toml.mailbox.schedule ?? '*/5 * * * *',
      ...(trustedSenders && trustedSenders.length > 0 && { trustedSenders }),
    }
  }

  if (toml.switchboard) config.switchboard = resolveSwitchboardConfig(toml.switchboard)

  const push = resolvePushConfig(toml.push, process.env, (p) => expandPath(p, workspacePath))
  // One [push] section: the VAPID pair/subject (resolvePushConfig) and include_text.
  if (push || toml.push) config.push = { ...push, includeText: toml.push?.include_text ?? false }

  if (toml.mcp?.servers && toml.mcp.servers.length > 0) {
    config.mcp = {
      servers: toml.mcp.servers.map((m) => ({
        name: m.name,
        ...(m.command && { command: m.command }),
        ...(m.args && { args: m.args }),
        // $VAR is read from the environment, so a token lives in .env rather than in a config
        // file that gets committed.
        ...(m.env && { env: expandEnvVars(m.env) }),
        ...(m.url && { url: m.url }),
        ...(m.headers && { headers: expandEnvVars(m.headers) }),
        timeoutMs: m.timeout_ms ?? 30_000,
      })),
    }
  }

  return config
}
