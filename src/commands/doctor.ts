import { existsSync } from 'fs'
import { join } from 'path'
import { formatBuild, getBuild } from '../build'
import type { RuntimeConfig } from '../config'
import { CLAUDE_CODE_FALLBACK_WARNING } from '../config/deprecations'
import { type CheckResult, runPreflight } from '../instances/preflight'
import { countStale, readVectorStats } from '../memory/reembed'
import { REEMBED_COMMAND } from '../memory/search'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { isOptionalDepInstalled } from '../util/optional-dep'
import { checkWorkspaceCodeAgentText } from '../workspace/code-agent-text'

function commandExists(command: string): boolean {
  return Bun.which(command) !== null
}

function endpointUsesBindAddress(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    return url.hostname === '0.0.0.0'
  } catch {
    return false
  }
}

async function checkLocalEndpoint(config: RuntimeConfig): Promise<CheckResult> {
  if (config.local.isClaude) {
    return {
      label: 'local model',
      level: 'ok',
      message: `side work on Claude (${config.local.model})`,
    }
  }
  if (config.local.isCodex) {
    const binary =
      process.env.EGIRL_CODEX_BIN ?? (process.platform === 'win32' ? 'codex.exe' : 'codex')
    const found = commandExists(binary)
    return {
      label: 'local model',
      level: found ? 'ok' : 'fail',
      message: found
        ? 'side work on Codex (' + config.local.model + '); CLI found, login not checked'
        : 'Codex helper needs ' + binary + '; install Codex and run codex login',
    }
  }
  if (config.local.isAntigravity) {
    const binary = config.operator?.antigravityPath ?? config.channels.codeAgent?.antigravityPath
    const found = binary ? existsSync(binary) || commandExists(binary) : false
    const modelLabel = config.local.model ? ` (${config.local.model})` : ''
    return {
      label: 'local model',
      level: found ? 'ok' : 'fail',
      message: found
        ? `side work on Antigravity${modelLabel}; binary found, login not checked`
        : binary
          ? `Antigravity helper binary not found: ${binary}`
          : 'Antigravity helper needs antigravity_path in [operator] or [channels.code_agent]',
    }
  }
  if (config.local.isNone) {
    return {
      label: 'local model',
      level: 'ok',
      message: 'none (side work disabled)',
    }
  }
  try {
    const url = new URL('/v1/models', config.local.endpoint)
    const response = await fetch(url, {
      headers: config.local.apiKey ? { Authorization: `Bearer ${config.local.apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      return {
        label: 'local model',
        level: 'fail',
        message: `${config.local.endpoint} returned HTTP ${response.status}`,
      }
    }
    return { label: 'local model', level: 'ok', message: `${config.local.endpoint} is reachable` }
  } catch (error) {
    return {
      label: 'local model',
      level: 'fail',
      message: `${config.local.endpoint}: ${errorMessage(error)}`,
    }
  }
}

/**
 * Stored vectors against the configured `dimensions`. A mismatch fails nothing visibly: those
 * memories are matched by keyword only, and memories saved while the service was down never
 * get a vector. Both are fixed by the re-embed command, so say so.
 */
export function checkStoredVectors(config: RuntimeConfig): CheckResult | undefined {
  const dimensions = config.local.embeddings?.dimensions
  if (dimensions === undefined || !config.workspace?.path) return undefined
  if (config.memory?.enabled === false) return undefined
  const stats = readVectorStats(join(config.workspace.path, 'memory.db'))
  if (!stats) return undefined

  const label = 'embeddings stored vectors'
  if (countStale(stats, dimensions) === 0) {
    const n = stats.bySize.get(dimensions) ?? 0
    return { label, level: 'ok', message: `${n} at ${dimensions} dims` }
  }
  const parts = [...stats.bySize]
    .filter(([size]) => size !== dimensions)
    .map(([size, n]) => `${n} at ${size} dims`)
  if (stats.missing > 0) parts.push(`${stats.missing} with no embedding`)
  return {
    label,
    level: 'warn',
    message: `${parts.join(', ')}, config says ${dimensions} — run ${REEMBED_COMMAND}`,
  }
}

/**
 * Verify that any optional peerDependencies required by the active config are installed.
 * Only checks packages needed by enabled features so minimal installs stay green.
 */
export function checkOptionalDeps(
  config: RuntimeConfig,
  isInstalled: (pkg: string) => boolean = isOptionalDepInstalled,
): CheckResult[] {
  const needed: Array<{ pkg: string; feature: string }> = []

  const usesClaude =
    config.operator?.provider === 'claude' ||
    config.local.isClaude ||
    (config.tools.codeAgent &&
      config.channels.codeAgent !== undefined &&
      (config.channels.codeAgent.provider ?? 'claude') === 'claude')
  if (usesClaude) {
    needed.push({ pkg: '@anthropic-ai/claude-agent-sdk', feature: 'Claude integration' })
  }
  if (config.tools.browser) {
    needed.push({ pkg: 'playwright', feature: 'browser tools' })
  }
  if (config.channels.discord?.token) {
    needed.push({ pkg: 'discord.js', feature: 'Discord channel' })
  }
  if (config.channels.xmpp?.service) {
    needed.push({ pkg: '@xmpp/client', feature: 'XMPP channel' })
  }

  return needed.map(({ pkg, feature }) =>
    isInstalled(pkg)
      ? { label: pkg, level: 'ok', message: `installed (${feature})` }
      : {
          label: pkg,
          level: 'fail',
          message: `required for ${feature} — install with: bun add -g ${pkg}`,
        },
  )
}

function printResult(result: CheckResult): void {
  const c = colors()
  const status =
    result.level === 'ok'
      ? `${c.success}ok${RESET}`
      : result.level === 'warn'
        ? `${c.warning}warn${RESET}`
        : result.level === 'skip'
          ? `${c.muted}skip${RESET}`
          : `${c.error}fail${RESET}`
  console.log(`  ${status} ${DIM}${result.label}${RESET} ${result.message}`)
}

export async function runDoctor(config: RuntimeConfig): Promise<void> {
  const c = colors()
  const results: CheckResult[] = []

  console.log(`\n${c.secondary}egirl${RESET} ${DIM}Doctor${RESET}\n`)

  results.push({ label: 'egirl', level: 'ok', message: formatBuild(await getBuild()) })

  results.push({
    label: 'config',
    level: 'ok',
    message:
      config.source.path ?? 'using built-in defaults; run `egirl setup` to create egirl.toml',
  })

  if (config.source.instance || config.source.profile || config.source.persona) {
    results.push({
      label: 'instance',
      level: 'ok',
      message: `${config.source.instance ?? 'default'} (profile=${config.source.profile ?? 'top-level'}, persona=${config.source.persona ?? 'top-level'})`,
    })
  }

  if (config.operator?.provider === 'antigravity') {
    const binary = config.operator.antigravityPath ?? config.channels.codeAgent?.antigravityPath
    const found = binary ? existsSync(binary) || commandExists(binary) : false
    results.push({
      label: 'operator',
      level: found ? 'ok' : 'fail',
      message: found
        ? `antigravity (${binary})`
        : binary
          ? `antigravity binary not found: ${binary}`
          : 'antigravity operator needs antigravity_path in [operator] or [channels.code_agent]',
    })
  }

  if (config.local.isClaude) {
    results.push({
      label: 'endpoint',
      level: 'skip',
      message: 'Claude helper uses subscription auth',
    })
  } else if (config.local.isCodex) {
    results.push({
      label: 'endpoint',
      level: 'skip',
      message: 'Codex helper uses subscription auth',
    })
  } else if (config.local.isAntigravity) {
    results.push({
      label: 'endpoint',
      level: 'skip',
      message: 'Antigravity helper uses Google sign-in',
    })
  } else if (config.local.isNone) {
    results.push({
      label: 'endpoint',
      level: 'skip',
      message: 'no local side-work model configured',
    })
  } else if (endpointUsesBindAddress(config.local.endpoint)) {
    results.push({
      label: 'endpoint',
      level: 'fail',
      message: `${config.local.endpoint} uses 0.0.0.0; clients should use localhost or a LAN IP`,
    })
  } else {
    // Only the URL's shape is checked here; whether anything answers there is the next line.
    results.push({
      label: 'endpoint',
      level: 'ok',
      message: `configured: ${config.local.endpoint}`,
    })
  }

  results.push(await checkLocalEndpoint(config))

  // The code agent is optional: off is a skip, not a failure. Only a half-done setup warns.
  if (!config.tools.codeAgent) {
    results.push({
      label: 'code agent tool',
      level: config.channels.codeAgent ? 'warn' : 'skip',
      message: config.channels.codeAgent
        ? '[channels.code_agent] is configured but [tools] code_agent is off'
        : 'off (optional: docs/optional-services.md#code-agent)',
    })
  } else {
    results.push({ label: 'code agent tool', level: 'ok', message: 'enabled' })
  }

  if (!config.channels.codeAgent) {
    if (config.tools.codeAgent) {
      results.push({
        label: 'code agent config',
        level: 'warn',
        message: 'missing [channels.code_agent]; the tool is not registered until one is set',
      })
    }
  } else {
    const provider = config.channels.codeAgent.provider ?? 'claude'
    const binary =
      provider === 'acp'
        ? (config.channels.codeAgent.acpCommand?.[0] ?? 'acp_command')
        : provider === 'antigravity'
          ? (config.channels.codeAgent.antigravityPath ?? 'antigravity_path')
          : provider === 'codex'
            ? 'codex'
            : provider === 'opencode'
              ? 'opencode'
              : 'claude'
    const binaryFound =
      provider === 'antigravity'
        ? Boolean(config.channels.codeAgent.antigravityPath) &&
          (existsSync(binary) || commandExists(binary))
        : commandExists(binary)
    results.push({
      label: 'code agent config',
      level: 'ok',
      message: `${provider}, permission_mode=${config.channels.codeAgent.permissionMode}`,
    })
    results.push({
      label: `${binary} cli`,
      level: binaryFound ? 'ok' : 'fail',
      message: binaryFound
        ? provider === 'antigravity'
          ? `${binary} found`
          : `${binary} found on PATH`
        : provider === 'antigravity'
          ? `${binary} not found (set antigravity_path in [channels.code_agent])`
          : `${binary} not found on PATH`,
    })
  }

  // The same condition that registers the tool (src/tools/index.ts).
  const hasCodeAgent = config.tools.codeAgent && config.channels.codeAgent !== undefined
  if (config.workspace?.path) {
    results.push(checkWorkspaceCodeAgentText(config.workspace.path, hasCodeAgent))
  }

  results.push({
    label: 'permissions',
    level: 'ok',
    message: `${config.permissionSupervisor.mode}, default=${config.permissionSupervisor.defaultAction}`,
  })

  if (config.source.codeAgentUsesClaudeCodeFallback) {
    results.push({
      label: 'migration',
      level: 'warn',
      message: CLAUDE_CODE_FALLBACK_WARNING,
    })
  }

  // The rest of the dependency graph: auxiliary, embeddings, MCP, API port, and what the
  // operator endpoint is really serving. Each is its own service and is probed regardless; only
  // the served-model check depends on the operator endpoint, and it reports itself skipped.
  const isOperatorUp = results.some(
    (result) => result.label === 'local model' && result.level === 'ok',
  )
  results.push(...(await runPreflight(config, { isOperatorUp })))
  results.push(...checkOptionalDeps(config))
  const storedVectors = checkStoredVectors(config)
  if (storedVectors) results.push(storedVectors)

  for (const result of results) printResult(result)

  const failed = results.filter((result) => result.level === 'fail')
  const warned = results.filter((result) => result.level === 'warn')
  if (failed.length > 0) {
    const suffix = warned.length > 0 ? `, ${warned.length} warning(s)` : ''
    console.log(`\n${c.error}${failed.length} issue(s) found${RESET}${suffix}`)
    process.exitCode = 1
  } else if (warned.length > 0) {
    console.log(`\n${c.warning}usable, ${warned.length} warning(s)${RESET}`)
  } else {
    console.log(`\n${c.success}setup looks usable${RESET}`)
  }
}
