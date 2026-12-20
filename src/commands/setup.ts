/**
 * `egirl setup`: detect first, ask second. Finds a model server, a code agent and an embeddings
 * service, asks only to confirm what it found, writes the config where egirl will look for it,
 * loads it through the real loader, and runs doctor on it. Detection, the decisions and the
 * rendering are pure (src/setup/); this file is the conversation around them.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { RuntimeConfig } from '../config'
import { type InstallMode, installMode, SOURCE_ROOT } from '../install-mode'
import { type CodeAgentChoice, parseSetupArgs, SETUP_HELP, type SetupOptions } from '../setup/args'
import {
  type CodeAgentName,
  DEFAULT_EMBEDDINGS,
  detectAntigravityBinary,
  detectCodeAgents,
  detectEmbeddings,
  detectModelServers,
  type EmbeddingsTargets,
  localServerUrls,
  PROBE_TIMEOUT_MS,
} from '../setup/detect'
import { lineDiff } from '../setup/diff'
import { checkoutNextCommand, packageNextCommand } from '../setup/next-command'
import { chooseOperator } from '../setup/operator'
import { chooseDestination, type SetupPlan } from '../setup/plan'
import { autoIO, choose, confirm, type PromptIO } from '../setup/prompt'
import { renderConfig } from '../setup/render'
import { writeAndValidate, writeApiKey } from '../setup/write'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { isOptionalDepInstalled } from '../util/optional-dep'

export interface SetupDeps {
  io: PromptIO
  isTTY: boolean
  cwd?: string
  home?: string
  env?: Record<string, string | undefined>
  /** Where this egirl runs from, for the next-command hint and the install mode. */
  repoDir?: string
  /** Checkout or package; read from repoDir when not given. */
  installMode?: InstallMode
  serverUrls?: string[]
  embeddingTargets?: EmbeddingsTargets
  which?: (command: string) => string | null
  timeoutMs?: number
  doctor?: (config: RuntimeConfig) => Promise<void>
  install?: () => string[]
}

export type SetupOutcome =
  | { status: 'written'; path: string; plan: SetupPlan }
  | { status: 'exists'; path: string; diff: string[] }
  | { status: 'invalid'; path: string; error: string }
  | { status: 'help' }

const AGENT_LABELS: Record<CodeAgentName, string> = {
  claude: 'claude (Claude Code)',
  codex: 'codex',
  opencode: 'opencode',
  antigravity: 'antigravity (agy_acp_server)',
}

async function chooseCodeAgent(
  io: PromptIO,
  options: SetupOptions,
  found: CodeAgentName[],
): Promise<CodeAgentChoice> {
  const c = colors()
  if (options.codeAgent) {
    const isMissing = options.codeAgent !== 'none' && !found.includes(options.codeAgent)
    io.print(
      `Code agent: ${options.codeAgent}${isMissing ? ` ${c.warning}(not on PATH; doctor will flag it)${RESET}` : ''}`,
    )
    return options.codeAgent
  }
  if (found.length === 0) {
    io.print(
      `Code agent: none found ${DIM}(antigravity, claude, codex or opencode; docs/optional-services.md#code-agent)${RESET}`,
    )
    return 'none'
  }
  io.print(`Code agent: found ${found.map((name) => AGENT_LABELS[name]).join(', ')}`)
  const fallback = found[0] ?? 'none'
  const choice = await choose(io, '  Which one should egirl drive?', [...found, 'none'], fallback)
  if (choice !== 'none') io.print(`  ${DIM}The first delegation will confirm the login.${RESET}`)
  return choice
}

export async function runSetup(args: string[], deps: SetupDeps): Promise<SetupOutcome> {
  const c = colors()
  if (args.includes('--help') || args.includes('-h')) {
    deps.io.print(SETUP_HELP)
    return { status: 'help' }
  }
  const options = parseSetupArgs(args)
  if (!deps.isTTY && !options.isYes) {
    deps.io.print(`${DIM}No terminal on stdin: taking the detected defaults (as --yes).${RESET}`)
    options.isYes = true
  }
  const io = options.isYes ? autoIO(deps.io.print) : deps.io
  const cwd = deps.cwd ?? process.cwd()
  const env = deps.env ?? process.env
  const home = deps.home ?? homedir()
  const repoDir = deps.repoDir ?? SOURCE_ROOT
  const mode = deps.installMode ?? installMode(repoDir)
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS
  const dest = chooseDestination({
    cwd,
    home,
    env,
    ...(options.configPath && { configFlag: options.configPath }),
    exists: existsSync,
  })

  const isProbingServers = !options.endpoint && (!options.operator || options.operator === 'local')
  if (isProbingServers) io.print('Looking for a model server…')
  const antigravityPath = detectAntigravityBinary(deps.which, home, existsSync)
  const [servers, agents, embeddingsFound] = await Promise.all([
    isProbingServers
      ? detectModelServers(deps.serverUrls ?? localServerUrls(env), timeoutMs)
      : Promise.resolve([]),
    Promise.resolve(detectCodeAgents(deps.which, { antigravityPath })),
    detectEmbeddings(deps.embeddingTargets ?? DEFAULT_EMBEDDINGS, timeoutMs),
  ])

  const { operator, apiKey } = await chooseOperator(
    io,
    options,
    servers,
    agents,
    timeoutMs,
    antigravityPath,
  )
  const codeAgent = await chooseCodeAgent(io, options, agents)

  const [embeddings] = embeddingsFound
  let useEmbeddings = false
  if (embeddings) {
    const name =
      embeddings.provider === 'qwen3-vl'
        ? 'services/embeddings'
        : 'nomic-embed-text on llama-server'
    io.print(`Embeddings: found ${name} at ${embeddings.endpoint}`)
    useEmbeddings = await confirm(io, '  Use it for memory recall?', true)
  }
  if (!useEmbeddings) {
    io.print(
      `Embeddings: ${embeddings ? 'not used' : 'none found'}. Memory will use keyword search ${DIM}(docs/optional-services.md#embeddings)${RESET}.`,
    )
  }

  const plan: SetupPlan = {
    workspace: options.workspace,
    operator,
    codeAgent,
    ...(antigravityPath && { antigravityPath }),
    ...(useEmbeddings && embeddings && { embeddings }),
  }
  const content = renderConfig(plan, { isFragment: dest.isFragment, hasApiKey: !!apiKey })

  io.print('')
  if (existsSync(dest.path) && !options.isForce) {
    const diff = lineDiff(readFileSync(dest.path, 'utf-8'), content)
    if (diff.length === 0) {
      io.print(`${dest.path} already says this. Nothing to change.`)
    } else {
      io.print(`${c.warning}${dest.path} exists${RESET}; setup would change:`)
      for (const line of diff) io.print(`  ${line}`)
      io.print(`${DIM}Re-run with --force to write it.${RESET}`)
    }
    return { status: 'exists', path: dest.path, diff }
  }

  // The key goes in the environment first, so the validation load and doctor both see it.
  if (apiKey) process.env.EGIRL_LOCAL_API_KEY = apiKey
  const result = writeAndValidate(dest, content)
  if (!result.ok) {
    io.print(
      `${c.error}error${RESET} the written config does not load, so it was removed: ${result.error}`,
    )
    process.exitCode = 1
    return { status: 'invalid', path: dest.path, error: result.error }
  }
  io.print(`${c.success}Wrote${RESET} ${dest.path}`)
  if (apiKey) {
    const env = writeApiKey(dest.envDir, apiKey, options.isForce)
    io.print(
      env.isWritten
        ? `${c.success}Wrote${RESET} ${env.path} ${DIM}(EGIRL_LOCAL_API_KEY, mode 600)${RESET}`
        : `${c.warning}${env.path} already has EGIRL_LOCAL_API_KEY${RESET}; left as is (--force replaces it)`,
    )
    if (env.isWritten && resolve(dest.envDir) !== resolve(cwd)) {
      io.print(
        `${DIM}Bun loads .env from the working directory: run egirl from ${dest.envDir}, or export the key.${RESET}`,
      )
    }
  }

  if (options.shouldRunDoctor) {
    io.print('Running doctor…')
    const doctor = deps.doctor ?? (await import('./doctor')).runDoctor
    await doctor(result.config)
  }

  const needsClaudeSdk =
    (plan.operator.kind === 'claude' || plan.codeAgent === 'claude') &&
    !isOptionalDepInstalled('@anthropic-ai/claude-agent-sdk')
  if (needsClaudeSdk) {
    io.print(
      `\n${c.warning}Note:${RESET} Claude needs the optional SDK — run: ${mode === 'package' ? 'bun add -g' : 'bun add'} @anthropic-ai/claude-agent-sdk`,
    )
  }

  if (plan.operator.kind === 'antigravity' || plan.codeAgent === 'antigravity') {
    io.print(
      `\n${c.info}Note:${RESET} Sign Antigravity in to Google once before the first turn: egirl antigravity login`,
    )
  }

  if (mode === 'package') {
    // The package manager put `egirl` on PATH; a launcher would pin the package's directory.
    io.print(
      `\n${c.primary}Try it:${RESET}  ${packageNextCommand(dest.loadPath, repoDir, cwd, home, env)}`,
    )
    return { status: 'written', path: dest.path, plan }
  }

  let isInstalled = false
  if (options.shouldInstall && deps.install) {
    io.print('')
    if (await confirm(io, 'Add `egirl` to your PATH (~/.local/bin)?', true)) {
      try {
        for (const line of deps.install()) io.print(line)
        isInstalled = true
      } catch (error) {
        io.print(`${c.warning}install skipped${RESET} ${errorMessage(error)}`)
      }
    }
  }

  io.print(
    `\n${c.primary}Try it:${RESET}  ${checkoutNextCommand(dest.loadPath, repoDir, cwd, isInstalled)}`,
  )
  return { status: 'written', path: dest.path, plan }
}
