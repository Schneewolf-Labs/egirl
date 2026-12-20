import { isInsideWorkingDir, isSecretPath } from './sensitive-paths'
import type { PermissionRequest } from './supervisor'

/**
 * The deterministic read-only tier: requests that cannot change anything are allowed without
 * asking the judge. Every check here errs toward "not read-only": a miss only costs a judge call,
 * while a false positive would auto-allow a write.
 */

/** Claude Agent SDK tools that only read (or, for TodoWrite, touch the agent's own todo list). */
const CLAUDE_READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite'])

const CODEX_COMMAND_APPROVAL = 'item/commandExecution/requestApproval'

/** Characters that compose, substitute, redirect or background when unquoted. */
const UNQUOTED_FORBIDDEN = new Set([';', '&', '<', '>', '`', '$', '(', ')', '\\', '!', '{', '}'])
/** Glob characters: an expansion could inject a flag (a file named `-delete`, `--pre=sh`). */
const UNQUOTED_GLOB = new Set(['*', '?', '['])
/** Inside double quotes the shell still expands these. */
const DOUBLE_QUOTED_FORBIDDEN = new Set(['$', '`', '\\', '!'])

/**
 * Split a command into pipeline stages of argv tokens, or undefined if it uses anything beyond
 * plain words, simple quotes and single pipes.
 */
export function tokenizePipeline(command: string): string[][] | undefined {
  if (/[\n\r\0]/.test(command)) return undefined
  const stages: string[][] = []
  let stage: string[] = []
  let token = ''
  let hasToken = false
  let quote: "'" | '"' | undefined

  const endToken = (): void => {
    if (hasToken) stage.push(token)
    token = ''
    hasToken = false
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (quote === "'") {
      if (ch === "'") quote = undefined
      else token += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined
      else if (DOUBLE_QUOTED_FORBIDDEN.has(ch)) return undefined
      else token += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      endToken()
      continue
    }
    if (ch === '|') {
      // `||` and `|&` are rejected; a pipe must sit between two non-empty stages.
      const next = command[i + 1]
      if (next === '|' || next === '&') return undefined
      endToken()
      if (stage.length === 0) return undefined
      stages.push(stage)
      stage = []
      continue
    }
    if (UNQUOTED_FORBIDDEN.has(ch) || UNQUOTED_GLOB.has(ch)) return undefined
    // `#` starting a word begins a comment; `~` starting a word expands. Neither is needed.
    if ((ch === '#' || ch === '~') && !hasToken) return undefined
    token += ch
    hasToken = true
  }
  if (quote) return undefined
  endToken()
  if (stage.length === 0) return undefined
  stages.push(stage)
  return stages
}

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
  'grep',
])

/** `git branch` flags that only list. Any positional argument would create a branch. */
const GIT_BRANCH_LIST_FLAGS = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-l',
  '--list',
  '--show-current',
  '--no-color',
  '--contains',
  '--merged',
  '--no-merged',
])

/** `--ext-diff` and `--textconv` run configured programs on the diffed content. */
const GIT_EXEC_FLAGS = new Set(['--ext-diff', '--textconv'])

function isReadOnlyGit(args: string[]): boolean {
  const [sub, ...rest] = args
  // A global option before the subcommand (`-c core.pager=...`, `-C dir`) is not allowed.
  if (!sub || !GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return false
  // `--output=<file>` (diff/log/show) writes a file; `-O`/`--open-files-in-pager` (grep) runs one.
  if (rest.some((a) => a.startsWith('--output') || a.startsWith('--open-files-in-pager'))) {
    return false
  }
  if (rest.some((a) => GIT_EXEC_FLAGS.has(a))) return false
  if (sub === 'grep' && rest.some((a) => /^-[^-]*O/.test(a))) return false
  if (sub === 'branch') return rest.every((a) => GIT_BRANCH_LIST_FLAGS.has(a))
  return true
}

const FIND_WRITE_OR_EXEC = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

/** Commands whose operands are files or directories they read or list. */
const PATH_OPERAND_COMMANDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'grep',
  'rg',
  'find',
])
/**
 * Commands that print what their operands name, so every operand is checked for secrets (for git,
 * a `rev:path` operand prints a blob).
 */
const FILE_OPERAND_COMMANDS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'git'])

/** grep/rg flags whose value selects files to read (a glob, a pattern file, an ignore file). */
const SEARCH_FILE_FLAGS = new Set([
  '-f',
  '--file',
  '-g',
  '--glob',
  '--iglob',
  '--include',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--ignore-file',
])

function looksLikePath(token: string): boolean {
  return token.includes('/') || token.startsWith('.')
}

function isSafePath(path: string, workingDir: string): boolean {
  return isInsideWorkingDir(path, workingDir) && !isSecretPath(path)
}

/** grep/rg take the pattern as their first operand unless it comes from `-e`/`-f` (or `--files`). */
function takesPatternOperand(name: string, args: string[]): boolean {
  if (name !== 'grep' && name !== 'rg') return false
  return !args.some(
    (a) => /^--(regexp|file|files)(=|$)/.test(a) || (/^-[^-]/.test(a) && /[ef]/.test(a.slice(1))),
  )
}

/**
 * Whether every path an argv touches stays in the working directory and is not a secret. Operands
 * of file commands, operands after `--`, path-like operands of anything, and path-like `--flag=`
 * values are paths; the grep/rg search pattern is not.
 */
function argvPathsAreSafe(argv: string[], workingDir: string): boolean {
  const [name = '', ...args] = argv
  const isSearch = name === 'grep' || name === 'rg'
  let isPatternPending = takesPatternOperand(name, args)
  let isOperandsOnly = false
  let isFileValueNext = false
  for (const arg of args) {
    if (isFileValueNext) {
      isFileValueNext = false
      if (!isSafePath(arg, workingDir)) return false
      continue
    }
    if (!isOperandsOnly && arg === '--') {
      isOperandsOnly = true
      continue
    }
    if (!isOperandsOnly && arg.startsWith('-') && arg !== '-') {
      const eq = arg.indexOf('=')
      const flag = eq === -1 ? arg : arg.slice(0, eq)
      const isFileFlag = isSearch && SEARCH_FILE_FLAGS.has(flag)
      // A value glued to a short flag (`-f/etc/x`, `-g.env`) is too ambiguous to parse.
      if (eq === -1) {
        if (/[\\/]/.test(arg) || (name === 'rg' && /^-[^-].*g/.test(arg) && arg.length > 2)) {
          return false
        }
        isFileValueNext = isFileFlag
        continue
      }
      const value = arg.slice(eq + 1)
      if ((isFileFlag || looksLikePath(value)) && !isSafePath(value, workingDir)) return false
      continue
    }
    if (isPatternPending) {
      isPatternPending = false
      continue
    }
    const isPath = isOperandsOnly || looksLikePath(arg)
    if ((isPath || PATH_OPERAND_COMMANDS.has(name)) && !isInsideWorkingDir(arg, workingDir)) {
      return false
    }
    if ((isPath || FILE_OPERAND_COMMANDS.has(name)) && isSecretPath(arg)) return false
  }
  return true
}

/** One argv (no shell syntax left) that is on the read-only allowlist. */
function isReadOnlyArgv(argv: string[]): boolean {
  const [name, ...args] = argv
  switch (name) {
    case 'ls':
    case 'cat':
    case 'head':
    case 'tail':
    case 'wc':
    case 'pwd':
    case 'which':
    case 'echo':
    case 'stat':
    case 'grep':
      return true
    case 'file':
      // `-C` compiles a magic file, writing it.
      return !args.some((a) => a === '--compile' || /^-[^-]*C/.test(a))
    case 'rg':
      // `--pre <cmd>` runs a command on every searched file; `--hostname-bin <cmd>` runs one too.
      return !args.some((a) => a.startsWith('--pre') || a.startsWith('--hostname-bin'))
    case 'find':
      return !args.some((a) => FIND_WRITE_OR_EXEC.has(a))
    case 'git':
      return isReadOnlyGit(args)
    default:
      return false
  }
}

/**
 * Whether a shell command is a single read-only command (or a pipeline of them) that only touches
 * non-secret paths inside the working directory. Any shell composition that could hide a write
 * (`;`, `&&`, `||`, redirection, substitution, `&`, globs, newlines) makes it not read-only. Nothing
 * that runs repo code (tests, package scripts) is on the list.
 */
export function isReadOnlyShellCommand(command: string, workingDir: string): boolean {
  const stages = tokenizePipeline(command.trim())
  if (!stages) return false
  return stages.every((argv) => isReadOnlyArgv(argv) && argvPathsAreSafe(argv, workingDir))
}

function commandOf(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const fields = input as { command?: unknown; CommandLine?: unknown }
  if (typeof fields.command === 'string') return fields.command
  if (typeof fields.CommandLine === 'string') return fields.CommandLine
  return undefined
}

const CLAUDE_PATH_FIELDS = ['file_path', 'path', 'notebook_path']

const ACP_READ_ONLY_KINDS = new Set(['read', 'search', 'think'])
const ACP_PATH_FIELDS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'TargetFile',
  'AbsolutePath',
  'DirectoryPath',
  'SearchPath',
  'glob',
  'notebook_path',
]

/** Whether every path an ACP/Antigravity read or search tool names is safe and inside workingDir. */
function acpToolPathsAreSafe(input: unknown, workingDir: string): boolean {
  if (input === undefined) return true
  if (!input || typeof input !== 'object') return false
  const fields = input as Record<string, unknown>
  for (const field of ACP_PATH_FIELDS) {
    const value = fields[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || !isSafePath(value, workingDir)) return false
  }
  if (fields.uri !== undefined) {
    if (typeof fields.uri !== 'string' || !fields.uri.startsWith('file://')) return false
    const path = fields.uri.slice('file://'.length)
    if (!isSafePath(path, workingDir)) return false
  }
  return true
}

/** Whether every path a Claude read tool names is a non-secret path inside the working directory. */
function claudeToolPathsAreSafe(toolName: string, input: unknown, workingDir: string): boolean {
  if (input === undefined) return true
  if (!input || typeof input !== 'object') return false
  const fields = input as Record<string, unknown>
  const paths = CLAUDE_PATH_FIELDS.map((field) => fields[field])
  // Glob's pattern is a path glob; Grep's pattern is a regex, but its glob filter names files.
  if (toolName === 'Glob') paths.push(fields.pattern)
  if (toolName === 'Grep') paths.push(fields.glob)
  return paths.every(
    (path) => path === undefined || (typeof path === 'string' && isSafePath(path, workingDir)),
  )
}

/**
 * Whether a permission request is read-only and can be allowed deterministically. Covers Claude's
 * read-only tools and Bash, Codex command approvals, and ACP/Antigravity requests with structural
 * read/search/think/execute kinds. Anything else (opencode, file changes, untyped ACP calls) goes
 * to the judge, as does any read outside the working directory or of a secret-looking path.
 */
export function isReadOnlyRequest(request: PermissionRequest): boolean {
  if (request.kind !== 'permission' || !request.toolName) return false
  if (request.backend === 'claude') {
    if (CLAUDE_READ_ONLY_TOOLS.has(request.toolName)) {
      return claudeToolPathsAreSafe(request.toolName, request.toolInput, request.workingDir)
    }
    if (request.toolName !== 'Bash') return false
  } else if (request.backend === 'acp') {
    if (request.toolKind && ACP_READ_ONLY_KINDS.has(request.toolKind)) {
      return acpToolPathsAreSafe(request.toolInput, request.workingDir)
    }
    if (request.toolKind !== 'execute') return false
  } else if (request.backend !== 'codex' || request.toolName !== CODEX_COMMAND_APPROVAL) {
    return false
  }
  const command = commandOf(request.toolInput)
  return command !== undefined && isReadOnlyShellCommand(command, request.workingDir)
}
