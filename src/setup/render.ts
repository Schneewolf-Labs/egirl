import type { SetupOperator, SetupPlan } from './plan'

const DEFAULT_ANTIGRAVITY_PATH = '~/.egirl/antigravity/bin/agy_acp_server.par'

/** A TOML basic string. JSON's escapes are a subset of TOML's, so Windows paths survive. */
function str(value: string): string {
  return JSON.stringify(value)
}

function operatorBlock(operator: SetupOperator, hasApiKey: boolean): string[] {
  if (operator.kind === 'claude') {
    return [
      "# Claude on this machine's `claude login`: no model server (docs/getting-started.md option C).",
      '[operator]',
      'provider = "claude"            # every session is a Claude Code session on your subscription',
      '',
      '[local]',
      'provider = "claude"            # side work (memory extraction, the permission supervisor) on Claude too',
      'model = "haiku"',
    ]
  }
  if (operator.kind === 'codex') {
    const lines = [
      "# Codex on this machine's `codex login`: no model server.",
      '[operator]',
      'provider = "codex"             # every session is a Codex thread on your ChatGPT login',
    ]
    if (operator.model) lines.push(`model = ${str(operator.model)}`)
    lines.push(
      '',
      '[local]',
      'provider = "none"              # side work disabled (or set provider = "codex" with an explicit model)',
    )
    return lines
  }
  if (operator.kind === 'antigravity') {
    const lines = [
      '# Antigravity on your Google sign-in: no model server (run `egirl antigravity login` once).',
      '[operator]',
      'provider = "antigravity"       # every session is an Antigravity ACP session on your Google sign-in',
      `antigravity_path = ${str(operator.binaryPath ?? DEFAULT_ANTIGRAVITY_PATH)}`,
    ]
    if (operator.model) {
      lines.push(`model = ${str(operator.model)}`)
    } else {
      lines.push('# model = "gemini-3-pro"       # optional; must be one your account is offered')
    }
    lines.push(
      '',
      '[local]',
      'provider = "antigravity"       # side work (memory extraction, the permission supervisor) on Antigravity too',
    )
    return lines
  }

  const lines = [`# Found by setup: ${operator.serverLabel} at ${operator.endpoint}.`, '[local]']
  lines.push(`endpoint = ${str(operator.endpoint)}`)
  lines.push(
    operator.isHosted
      ? `model = ${str(operator.model)}   # the id the server lists at /v1/models`
      : `model = ${str(operator.model)}   # a label; doctor warns if it shares no word with what the server reports`,
  )
  lines.push(
    operator.isContextKnown
      ? `context_length = ${operator.contextLength}   # what the server reports per session`
      : `context_length = ${operator.contextLength}   # a guess: set it to the context the server really runs`,
  )
  if (operator.isHosted) {
    lines.push('hosted = true   # name the model and send only standard OpenAI fields')
  }
  if (hasApiKey) lines.push('# The key is in .env as EGIRL_LOCAL_API_KEY.')
  return lines
}

function embeddingsBlock(plan: SetupPlan): string[] {
  const chosen = plan.embeddings
  if (chosen?.provider === 'qwen3-vl') {
    return [
      '# Embeddings: memory recall by meaning. services/embeddings, found running by setup.',
      '[local.embeddings]',
      'provider = "qwen3-vl"',
      `endpoint = ${str(chosen.endpoint)}`,
      'model = "qwen3-vl-embedding-2b"',
      'dimensions = 2048',
      'multimodal = true',
    ]
  }
  if (chosen?.provider === 'llamacpp') {
    return [
      '# Embeddings: memory recall by meaning. nomic-embed-text on llama-server, found by setup.',
      '[local.embeddings]',
      'provider = "llamacpp"',
      `endpoint = ${str(chosen.endpoint)}`,
      'model = "nomic-embed-text-v1.5"',
      'dimensions = 768',
      'multimodal = false',
    ]
  }
  return [
    '# Embeddings: memory recall by meaning. Without them memory uses keyword search, and every',
    '# memory tool still works. How to run one: docs/optional-services.md#embeddings.',
    '# [local.embeddings]',
    '# provider = "llamacpp"            # nomic-embed-text-v1.5 on llama-server, CPU',
    '# endpoint = "http://127.0.0.1:8083"',
    '# model = "nomic-embed-text-v1.5"',
    '# dimensions = 768',
    '# multimodal = false',
  ]
}

function codeAgentBlock(plan: SetupPlan): string[] {
  if (plan.codeAgent === 'none') {
    return [
      '# Code agent: hand coding work to Antigravity, Claude Code, Codex or opencode. Off: none was chosen.',
      '# To turn it on: code_agent = true, and uncomment the block below.',
      '[tools]',
      'code_agent = false',
      'web_search = false              # needs [searxng] below; set true once it is configured',
      'tasks = true                    # background tasks, cron, the autonomy loop (default: off)',
      '# [channels.code_agent]',
      '# provider = "antigravity"       # "antigravity", "claude", "codex", "opencode" or "acp"',
      '# permission_mode = "default"',
    ]
  }
  const lines = [
    '# Code agent: the operator hands coding work to it. It uses its own CLI login; the first',
    '# delegation confirms that login.',
    '[tools]',
    'code_agent = true',
    'web_search = false              # needs [searxng] below; set true once it is configured',
    'tasks = true                    # background tasks, cron, the autonomy loop (default: off)',
    '',
    '[channels.code_agent]',
    `provider = ${str(plan.codeAgent)}`,
  ]
  if (plan.codeAgent === 'antigravity') {
    lines.push(`antigravity_path = ${str(plan.antigravityPath ?? DEFAULT_ANTIGRAVITY_PATH)}`)
  }
  lines.push(
    'permission_mode = "default"      # each permission request goes to the permission supervisor',
    '# working_dir = "~/projects/myrepo"',
  )
  return lines
}

const SAFETY = [
  '# ── Safety ── guardrails, not a sandbox: docs/safety.md.',
  '[safety]',
  'enabled = true',
  '',
  '[safety.command_filter]',
  'enabled = true',
  '',
  '[safety.path_sandbox]',
  'enabled = false',
  '# allowed_paths = ["{workspace}", "~/projects"]',
  '',
  '[safety.sensitive_files]',
  'enabled = true',
  '',
  '[safety.audit_log]',
  'enabled = true',
  'path = "{workspace}/audit.log"',
  '',
  '# Blocks tool calls that would send these (or secrets from .env) off the machine.',
  '[safety.egress]',
  'enabled = true',
  '# protect = ["you@example.org", "Your Name"]',
]

const OTHER_OPTIONAL = [
  '# Web search: the web_search tool through SearXNG. web_research (fetch a URL) works without it.',
  '# Uncomment, then set [tools] web_search = true.',
  '# [searxng]',
  '# url = "http://localhost:8888"',
  '',
  '# MCP servers, an auxiliary model for side work, chat channels (Discord, Matrix, ...), the HTTP',
  '# API and peers are all optional too: egirl.example.toml has a commented block for each.',
]

/** The config `egirl setup` writes: the chosen blocks, the rest commented with why. */
export function renderConfig(
  plan: SetupPlan,
  opts: { isFragment: boolean; hasApiKey?: boolean },
): string {
  const header = [
    '# Written by `egirl setup`. Re-run it with --force to detect again, or edit by hand.',
    '# Everything commented out is optional: docs/optional-services.md. Every key: docs/configuration.md.',
  ]
  if (opts.isFragment) {
    header.push(
      "# egirl.d/ is gitignored; this file is merged over the checkout's tracked egirl.toml.",
    )
  }

  const sections = [
    header,
    ['[workspace]', `path = ${str(plan.workspace)}`],
    operatorBlock(plan.operator, opts.hasApiKey ?? false),
    embeddingsBlock(plan),
    codeAgentBlock(plan),
    OTHER_OPTIONAL,
    SAFETY,
  ]
  return `${sections.map((lines) => lines.join('\n')).join('\n\n')}\n`
}
