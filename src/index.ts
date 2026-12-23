#!/usr/bin/env bun

import { formatBuild, getBuild } from './build'
import type { RuntimeConfig } from './config'
import { BOLD, colors, DIM, RESET } from './ui/theme'
import { applyLogLevel, parseGlobalArgs } from './util/args'
import { errorMessage } from './util/errors'
import { log } from './util/logger'

/** Commands that start a resident process: these announce which egirl is running. */
const LONG_RUNNING = new Set([
  'cli',
  'claude-code',
  'cc',
  'discord',
  'xmpp',
  'telegram',
  'matrix',
  'api',
  'serve',
  'acp',
  'switchboard',
])

async function main() {
  const parsed = parseGlobalArgs(process.argv.slice(2))
  const { command, commandArgs, instance } = parsed

  // Before loadConfig: setup writes the config, so there may be none yet. `init` is its old name.
  if (command === 'setup' || command === 'init') {
    try {
      const [{ runSetup }, { install, parseInstallArgs }, { terminalIO }] = await Promise.all([
        import('./commands/setup'),
        import('./commands/install'),
        import('./setup/prompt'),
      ])
      await runSetup(commandArgs, {
        io: terminalIO(),
        isTTY: process.stdin.isTTY === true,
        install: () => install(parseInstallArgs([])),
      })
    } catch (error) {
      console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
      process.exit(1)
    }
    return
  }

  // Runs before loadConfig on purpose: `new` edits the config that loadConfig would read, and
  // the instance it creates does not exist yet, so resolving one here would always fail.
  //
  // Caught here rather than left to the top-level handler, which hands the Error to the logger
  // and prints `{}` -- every failure this command has is a message the user needs to read
  // ("unknown profile", "instance already exists").
  if (command === 'new') {
    try {
      const { runNew } = await import('./commands/new')
      await runNew(commandArgs)
    } catch (error) {
      const c = colors()
      console.error(`${c.error}error${RESET} ${errorMessage(error)}`)
      process.exit(1)
    }
    return
  }

  if (command === 'version' || command === '--version') {
    console.log(formatBuild(await getBuild()))
    return
  }

  if (command === 'help' || command === '--help' || command === '-h') {
    await showHelp()
    return
  }

  // Before loadConfig too: putting egirl on PATH must not depend on a config that loads.
  if (command === 'install') {
    try {
      const { install, parseInstallArgs } = await import('./commands/install')
      for (const line of install(parseInstallArgs(commandArgs))) console.log(line)
    } catch (error) {
      console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
      process.exit(1)
    }
    return
  }

  // Before loadConfig as well: a keypair is generated, not read, and is meant to be pasted into
  // configs that may not load yet.
  if (command === 'push') {
    try {
      const { runPush } = await import('./commands/push')
      for (const line of runPush(commandArgs)) console.log(line)
    } catch (error) {
      console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
      process.exit(1)
    }
    return
  }

  // Also before loadConfig: an update that ships a config schema change must still be
  // installable by the binary that predates it.
  if (command === 'update' || command === 'upgrade') {
    try {
      const { runUpdate } = await import('./commands/update')
      await runUpdate(commandArgs)
    } catch (error) {
      const c = colors()
      console.error(`${c.error}error${RESET} ${errorMessage(error)}`)
      process.exit(1)
    }
    return
  }

  // Logs go to stderr, so this is safe for `cli -m --json` too: stdout stays the result alone.
  // The level is applied here, ahead of the command's own applyLogLevel, so --quiet holds.
  // Resolved asynchronously so spawning `git` never delays the prompt or server bind.
  if (LONG_RUNNING.has(command)) {
    applyLogLevel(commandArgs)
    void getBuild().then((build) => log.info('main', `egirl ${formatBuild(build)}`))
  }

  // Before loadConfig, because config expands $VAR from process.env: an instance whose Wald
  // token lives in .env.<instance> would otherwise resolve the shared one from .env.
  const [{ findConfigFile, loadConfig }, { loadInstanceEnv }] = await Promise.all([
    import('./config'),
    import('./config/env-files'),
  ])
  const instanceEnv = loadInstanceEnv(instance, findConfigFile() ?? undefined)
  if (instanceEnv) {
    log.info('main', `Loaded ${instanceEnv.path} (${instanceEnv.keys.length} var(s))`)
  }

  let config: RuntimeConfig
  try {
    config = loadConfig({ instance })
    const instanceLabel = config.source.instance ? ` instance=${config.source.instance}` : ''
    log.info('main', `Loaded config: workspace=${config.workspace.path}${instanceLabel}`)
  } catch (error) {
    log.error('main', 'Failed to load config:', error)
    process.exit(1)
  }

  // Interactive CLI bootstraps the workspace in the background so the prompt appears immediately.
  if (command === 'cli') {
    const { runCLI } = await import('./commands/cli')
    await runCLI(config, commandArgs)
    return
  }

  try {
    const { bootstrapWorkspace } = await import('./workspace/bootstrap')
    await bootstrapWorkspace(config.workspace.path)
  } catch (error) {
    log.warn('main', 'Failed to bootstrap workspace:', error)
  }

  switch (command) {
    case 'status': {
      const { showStatus } = await import('./commands/status')
      await showStatus(config)
      break
    }

    case 'doctor': {
      const { runDoctor } = await import('./commands/doctor')
      await runDoctor(config)
      break
    }

    case 'memory': {
      const { runMemory } = await import('./commands/memory')
      await runMemory(config, commandArgs)
      break
    }

    case 'pair':
    case 'tokens':
      // Caught here so a usage error reads as a message, not the logger's `{}`.
      try {
        if (command === 'pair') {
          const { runPair } = await import('./commands/pair')
          runPair(config, commandArgs)
        } else {
          const { runTokens } = await import('./commands/tokens')
          runTokens(config, commandArgs)
        }
      } catch (error) {
        console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
        process.exit(1)
      }
      break

    case 'claude-code':
    case 'cc': {
      const { runClaudeCode } = await import('./commands/claude-code')
      await runClaudeCode(config, commandArgs)
      break
    }

    case 'discord':
    case 'xmpp':
    case 'telegram':
    case 'matrix': {
      const { runServe } = await import('./commands/serve')
      await runServe(config, commandArgs, command)
      break
    }

    case 'api': {
      const { runAPI } = await import('./commands/api')
      await runAPI(config, commandArgs)
      break
    }

    case 'serve': {
      const { runServe } = await import('./commands/serve')
      await runServe(config, commandArgs)
      break
    }

    case 'acp': {
      const { runAcp } = await import('./commands/acp')
      await runAcp(config, commandArgs)
      break
    }

    case 'switchboard':
      try {
        const { runSwitchboard } = await import('./commands/switchboard')
        await runSwitchboard(config, commandArgs)
      } catch (error) {
        console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
        process.exit(1)
      }
      break

    case 'antigravity':
      try {
        const { runAntigravity } = await import('./commands/antigravity')
        await runAntigravity(config, commandArgs)
      } catch (error) {
        console.error(`${colors().error}error${RESET} ${errorMessage(error)}`)
        process.exit(1)
      }
      break

    default:
      log.error('main', `Unknown command: ${command}`)
      await showHelp()
      process.exit(1)
  }
}

async function showHelp(): Promise<void> {
  const c = colors()
  const build = formatBuild(await getBuild())

  console.log(`
${c.secondary}${BOLD}egirl${RESET} ${DIM}${build} — Local agents with a persona, a memory and hands.${RESET}

${c.primary}Usage${RESET}
  egirl ${DIM}[command] [options]${RESET}

${c.primary}Commands${RESET}
  ${c.accent}cli${RESET} ${DIM}[instance]${RESET}  Start interactive CLI ${DIM}(default; \`egirl cli juno\` = --instance juno)${RESET}
  ${c.accent}install${RESET}        Put an \`egirl\` command on PATH that runs this checkout from any directory ${DIM}(--bin-dir, --force)${RESET}
  ${c.accent}setup${RESET}          Detect a model server and code agent, write a config, run doctor ${DIM}(alias: init; --yes, --help)${RESET}
  ${c.accent}new${RESET}            Scaffold a new instance: persona files, config block, free API port
  ${c.accent}doctor${RESET}         Check local model, config, and code-agent setup
  ${c.accent}memory reembed${RESET} Re-embed memories whose vectors are missing or another size ${DIM}(--all: every memory)${RESET}
  ${c.accent}push keygen${RESET}    Print a Web Push (VAPID) keypair to share across instances ${DIM}([push] in egirl.toml)${RESET}
  ${c.accent}discord${RESET}        Start Discord bot
  ${c.accent}xmpp${RESET}           Start XMPP bot (self-hosted chat)
  ${c.accent}telegram${RESET}       Start Telegram bot
  ${c.accent}matrix${RESET}         Start Matrix bot (unencrypted rooms)
  ${c.accent}api${RESET}            Start HTTP API (localhost by default — scripts, automations, LAN access)
  ${c.accent}pair${RESET}           Mint a single-use code a device trades for its own API token ${DIM}(--name, --scope chat|admin)${RESET}
  ${c.accent}tokens${RESET}         List or revoke paired devices' API tokens ${DIM}(tokens list, tokens revoke <id>)${RESET}
  ${c.accent}serve${RESET}          Discord + XMPP + Telegram + Matrix + background task runner in one process
  ${c.accent}switchboard${RESET}    One Discord bot speaking for many agents through webhooks ${DIM}([switchboard] in egirl.toml)${RESET}
  ${c.accent}acp${RESET}            Serve the Agent Client Protocol on stdio ${DIM}(for Zed, JetBrains, other ACP editors)${RESET}
  ${c.accent}antigravity login${RESET} Sign the Antigravity code agent in to Google ${DIM}(provider = "antigravity")${RESET}
  ${c.accent}claude-code${RESET}    Bridge to Claude Code with local model supervision ${DIM}(alias: cc)${RESET}
  ${c.accent}status${RESET}         Show current configuration and status
  ${c.accent}update${RESET}         Move to the latest release and reinstall deps if needed ${DIM}(alias: upgrade; --edge follows main, --check previews)${RESET}
  ${c.accent}version${RESET}        Print the egirl version ${DIM}(alias: --version)${RESET}
  ${c.accent}help${RESET}           Show this help message

${c.primary}Options${RESET} ${DIM}(all commands)${RESET}
  ${c.accent}-v, --verbose${RESET}  Enable verbose/debug logging
  ${c.accent}-d, --debug${RESET}    Alias for --verbose
  ${c.accent}-q, --quiet${RESET}    Only show errors
  ${c.accent}--instance <name>${RESET} Select a named instance from egirl.toml

${c.primary}CLI / Code Agent Options${RESET}
  ${c.accent}-m <msg>${RESET}       Send a single message / run a single task and exit
  ${c.accent}--resume <id>${RESET}  Resume a previous Claude Code session

${c.primary}Examples${RESET}
  ${DIM}$${RESET} bun run setup                            ${DIM}# Detect and write a config${RESET}
  ${DIM}$${RESET} bun run start doctor                      ${DIM}# Check setup${RESET}
  ${DIM}$${RESET} bun run start new zero --profile big-box  ${DIM}# Scaffold an instance${RESET}
  ${DIM}$${RESET} bun run start --instance ops-big cli       ${DIM}# Run a named instance${RESET}
  ${DIM}$${RESET} bun run cli                              ${DIM}# Interactive chat${RESET}
  ${DIM}$${RESET} bun run start discord                    ${DIM}# Discord bot${RESET}
  ${DIM}$${RESET} bun run start serve                      ${DIM}# Discord + scheduler${RESET}
  ${DIM}$${RESET} bun run start cc -m "fix the tests"      ${DIM}# Direct Claude Code bridge${RESET}
`)
}

main().catch((error) => {
  log.error('main', 'Fatal error:', error)
  process.exit(1)
})
