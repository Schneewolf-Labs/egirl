import type { CodeAgentName } from './detect'

export type CodeAgentChoice = CodeAgentName | 'none'
export type OperatorFlag = 'local' | 'claude' | 'codex' | 'antigravity'

export interface SetupOptions {
  /** Take every default without asking. */
  isYes: boolean
  endpoint?: string
  model?: string
  codeAgent?: CodeAgentChoice
  operator?: OperatorFlag
  configPath?: string
  workspace: string
  isForce: boolean
  shouldRunDoctor: boolean
  shouldInstall: boolean
}

const CODE_AGENT_CHOICES: CodeAgentChoice[] = ['claude', 'codex', 'opencode', 'antigravity', 'none']
const OPERATOR_CHOICES: OperatorFlag[] = ['local', 'claude', 'codex', 'antigravity']

/**
 * `egirl setup` flags. `egirl init`'s flags still work: `--provider` is `--code-agent`, and
 * `--endpoint`, `--workspace` and `--force` mean what they did.
 */
export function parseSetupArgs(args: string[]): SetupOptions {
  const options: SetupOptions = {
    isYes: false,
    workspace: '~/.egirl/workspace',
    isForce: false,
    shouldRunDoctor: true,
    shouldInstall: true,
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const value = (): string => {
      const next = args[++i]
      if (!next || next.startsWith('--')) throw new Error(`${arg} requires a value`)
      return next
    }

    switch (arg) {
      case '--yes':
      case '-y':
        options.isYes = true
        break
      case '--force':
      case '-f':
        options.isForce = true
        break
      case '--no-doctor':
        options.shouldRunDoctor = false
        break
      case '--no-install':
        options.shouldInstall = false
        break
      case '--endpoint':
        options.endpoint = value().replace(/\/+$/, '')
        break
      case '--model':
        options.model = value()
        break
      case '--config':
        options.configPath = value()
        break
      case '--workspace':
        options.workspace = value()
        break
      case '--code-agent':
      case '--provider': {
        const choice = value() as CodeAgentChoice
        if (!CODE_AGENT_CHOICES.includes(choice)) {
          throw new Error(`${arg} must be one of: ${CODE_AGENT_CHOICES.join(', ')}`)
        }
        options.codeAgent = choice
        break
      }
      case '--operator': {
        const choice = value() as OperatorFlag
        if (!OPERATOR_CHOICES.includes(choice)) {
          throw new Error(`--operator must be one of: ${OPERATOR_CHOICES.join(', ')}`)
        }
        options.operator = choice
        break
      }
      default:
        throw new Error(`Unknown setup option: ${arg}`)
    }
  }

  return options
}

export const SETUP_HELP = `egirl setup: find a model server and a code agent, write a config, check it.

  --yes, -y               take every detected default without asking (implied with no TTY)
  --endpoint <url>        the operator's model server, instead of detecting one
  --model <name>          the model label (or, on a hosted API, the model id)
  --operator <name>       local (default), antigravity, claude or codex
  --code-agent <name>     claude, codex, opencode, antigravity or none (default: first found)
  --config <path>         where to write (default: egirl.d/local.toml in a checkout,
                          else ~/.egirl/egirl.toml)
  --workspace <path>      the workspace directory (default ~/.egirl/workspace)
  --force, -f             replace an existing config file
  --no-doctor             don't run doctor afterwards
  --no-install            don't offer the PATH launcher

\`egirl init\` is an alias. Its --provider flag is --code-agent; its old default (codex) is now
whichever code agent is found first.`
