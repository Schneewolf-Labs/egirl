<p align="center">
  <img src="logo.png" alt="egirl" width="300" />
</p>

<p align="center">
  <strong>Agents that live on your hardware.</strong><br>
  Local agents with a persona, a memory and hands. Meet Kira.
</p>

---

## What This Is

egirl turns a model you run into someone: an agent with a persona, a long memory, tools that work like hands, and its own sessions, schedules and judgment. You talk to it however you like: the terminal, Discord or another chat app, a web page, a vtuber stage, or your own code over an OpenAI-compatible API. Run your own model for zero per-turn fees, or connect a hosted operator.

The same runtime powers very different instances. What changes is the persona, the tools you hand it, and who it answers to:

| Shape | What it is | Example in the lab |
|---|---|---|
| **A character** | a persona with a voice and a memory, behind your app | Riko, a vtuber on [Stage](https://github.com/Schneewolf-Labs/stage) |
| **A public assistant** | a locked-down chat for strangers, many sessions at once | Luna, on chat.swl.ai |
| **An operator** | your engineering lead: plans, delegates to a code agent, checks the work, reports back | Kira, Juno |

For an operator instance, egirl is the human in your agent's loop: it sets intent for Codex, OpenCode, Antigravity or an ACP agent, approves or refuses what they ask, notices drift, and checks the real artifact instead of the agent's claim. That's one shape, not the whole product. [docs/human-in-the-loop.md](docs/human-in-the-loop.md) is its design guide.

**Default personality: Kira** — confident, sharp, gets stuff done. Will tease you when you push to main.

## The Mental Model

Everything flows through one idea:

> One model is the operator. It escalates to tools, not to other models.

No multi-model routing. No per-message cloud escalation. The operator handles the turn itself or calls a tool: search the web, run code, remember, message a peer, ask its principal, or hand engineering work to a code agent. Which tools an instance gets is configuration: Luna gets search, a calculator and a Python sandbox; Kira gets the shell, git and `code_agent`.

## Features

- **Local-first** — run the local loop against llama.cpp or an OpenAI-compatible API, or choose Codex or Antigravity as the operator
- **Persona** — Markdown files define who it is; Kira's the default, replace her with whoever
- **Memory and continuity** — hybrid keyword + semantic search, SQLite-backed, with auto-extraction and temporal recall; conversations pick up where you left off across restarts
- **Talk to it anywhere** — interactive CLI, Discord DMs, self-hosted XMPP, Telegram, Matrix, or an HTTP API with sessions, an OpenAI-compatible endpoint and a web console
- **Tools that feel like hands** — web research, a calculator, sandboxed code, file ops, shell, git, GitHub, browser (Playwright), screenshots, MCP, and skills: reusable Markdown instruction sets that can register as slash commands on every surface, including Discord's command picker
- **Background tasks and autonomy** — cron-scheduled work with business-hours awareness and dependency ordering
- **Peers and reporting** — hand work to other agents, keep its principal informed, ask when a decision isn't its own
- **Code agent** — for operator instances, the `code_agent` tool delegates engineering work to Codex, OpenCode, Antigravity or any ACP-compatible agent
- **Safety guardrails and public lockdown** — command filter, path sandbox, sensitive file guard, audit log (guardrails, not a sandbox), and a locked-down config for public instances ([docs/public-instance.md](docs/public-instance.md))

## Quick Start

egirl needs [Bun](https://bun.sh) 1.1.0 or later and one operator. The default `local` loop
uses llama.cpp or an OpenAI-compatible endpoint. You can also use Codex on your ChatGPT login
or Antigravity on your Google sign-in. A separate code agent is optional.

From npm:

```bash
bunx egirl-agent setup          # or: bun add -g egirl-agent && egirl setup
```

Or from a clone, to hack on it or follow `main`:

```bash
git clone https://github.com/Schneewolf-Labs/egirl.git
cd egirl
bun install
bun run setup
```

egirl needs Bun even when installed with npm (`npm i -g egirl-agent`): the `egirl` command is a Bun
script. Install the CLI or server for your chosen backend separately. These instructions
track `main`. Use the clone if the published package has different setup options.

`setup` looks for a model server and a running embeddings service. If you don't select a
server, it offers detected hosted operators (Antigravity, then Codex) or asks for a URL.
For coding tasks it separately looks for Codex, OpenCode and Antigravity, in that order.
For example, after `codex login`, use `egirl setup --operator codex --code-agent none`
to chat through Codex without delegation. Configure generic ACP agents
[by hand](docs/acp.md#egirl-as-an-acp-client-the-acp-provider).

After confirmation, setup writes `egirl.d/local.toml` in a clone or `~/.egirl/egirl.toml` from
npm, runs `doctor` and, in a clone, offers to put `egirl` on your PATH. `--yes` takes every
default. `--help` lists the flags.

To start a model server first (llama.cpp):

```bash
# --jinja applies the model's chat template; -fa on enables flash attention;
# --cache-reuse lets the KV cache survive egirl's mid-conversation edits (see docs/deployment.md).
llama-server -m your-model.gguf -c 32768 -fa on --jinja --cache-reuse 256 --port 8080
```

Start a chat with `egirl cli` (or `bun run cli` in a clone). See
[Getting Started](docs/getting-started.md) for login steps, manual configuration and
`doctor` output. [Optional Services](docs/optional-services.md) covers embeddings and delegation.

## Configuration

`egirl.example.toml` sets up a workspace, a local operator and safety defaults. Optional
services are commented out. See the [configuration reference](docs/configuration.md) and
[migration notes](docs/code-agent.md#migration-notes) for older configs.

### .env

```bash
EGIRL_LOCAL_API_KEY=... # for a hosted or keyed operator endpoint
DISCORD_TOKEN=...     # for Discord bot
XMPP_USERNAME=...     # for XMPP bot
XMPP_PASSWORD=...
TELEGRAM_BOT_TOKEN=... # for Telegram bot (from @BotFather)
MATRIX_ACCESS_TOKEN=... # for Matrix bot (or MATRIX_USERNAME + MATRIX_PASSWORD)
EGIRL_API_TOKEN=...   # optional bearer token for the HTTP API (required if exposing on LAN)
GITHUB_TOKEN=...      # for gh_* tools
```

Use `codex login` for Codex or `egirl antigravity login` after configuring Antigravity. OpenCode and external ACP agents use their own authentication.

## Commands

```bash
egirl setup                       # Detect a model server and code agent, write a config, run doctor (alias: init; --yes, --help)
egirl cli                         # Interactive CLI (the default command)
egirl cli juno                    # Same as --instance juno cli
egirl cli -m "hello"              # Single message, then exit
egirl doctor                      # Check configuration, model endpoints and configured dependencies
egirl version                     # Print the version (alias: --version)
egirl new zero --profile big-box  # Scaffold an instance: persona files, config block, free API port (--theme, --endpoint, --model, --port)
egirl install                     # Put an `egirl` launcher for this checkout on PATH (--bin-dir, --force)
egirl update                      # Move to the latest release tag (alias: upgrade; --edge follows main, --check previews)
egirl status                      # Show config and connection status
egirl memory reembed              # Re-embed memories whose vectors are missing or another size (--all: every memory)
egirl discord                     # Discord bot only
egirl xmpp                        # XMPP bot only (self-hosted)
egirl telegram                    # Telegram bot only
egirl matrix                      # Matrix bot only (unencrypted rooms)
egirl api                         # HTTP API and web console on localhost:3000 (configurable)
egirl serve                       # Discord/XMPP/Telegram/Matrix + background task runner
egirl acp                         # Agent Client Protocol on stdio (Zed, JetBrains)
egirl switchboard                 # One Discord bot speaking for many agents through webhooks
egirl antigravity login           # Sign the configured Antigravity server in to Google
egirl help                        # This list (alias: --help, -h)
```

Every command takes `--instance <name>`, `-v` / `--verbose` (alias `-d` / `--debug`) and
`-q` / `--quiet`. From a clone without the launcher, use `bun run start <command>`.

## Architecture

```
egirl/
├── egirl.toml                # Config
├── src/
│   ├── agent/                # The local LLM's loop, memory-aware
│   ├── api.ts                # HTTP API and web console (Bun.serve)
│   ├── browser/              # Playwright browser automation
│   ├── channels/             # CLI, Discord, XMPP, Telegram, Matrix
│   ├── commands/             # Command runners
│   ├── config/               # TOML loading + TypeBox validation
│   ├── conversation/         # Persisted conversation store (SQLite)
│   ├── memory/               # Hybrid keyword + embeddings search
│   ├── operator/             # Local loop, Codex or Antigravity
│   ├── providers/            # Model endpoints and hosted side-work providers
│   ├── safety/               # Command filter, path guard, audit log
│   ├── skills/               # Skill loading
│   ├── standup/              # Morning workspace context
│   ├── tasks/                # Cron scheduler, heartbeat, discovery
│   ├── tools/                # Built-in tools (file, git, github, browser, code_agent)
│   ├── tracking/             # Stats and JSONL transcripts
│   ├── ui/                   # 256-color theme
│   ├── util/                 # Logger, args, async helpers
│   └── workspace/            # Workspace bootstrapping
├── services/embeddings/      # Python Qwen3-VL-Embedding service
└── workspace/                # Personality templates (copied on first run)
```

## Customizing Kira

Personality files live in `~/.egirl/workspace/`:

- `IDENTITY.md` — Name, appearance, role
- `SOUL.md` — Personality, voice, behavior
- `USER.md` — Info about you
- `AGENTS.md` — Operating instructions

Edit to customize, or replace Kira entirely. See [docs/personality.md](docs/personality.md).

## Tools

egirl ships with tools across six categories. Format: Qwen3 native tool calling ([docs/tool-format.md](docs/tool-format.md)).

| Category | Tools |
|----------|-------|
| **Files** | `read_file`, `write_file`, `edit_file`, `glob_files` |
| **Shell** | `execute_command` |
| **Memory** | `memory_search`, `memory_get`, `memory_set`, `memory_delete`, `memory_list`, `memory_recall` |
| **Git** | `git_status`, `git_diff`, `git_log`, `git_commit`, `git_show` |
| **GitHub** | `gh_pr_*`, `gh_issue_*`, `gh_ci_status`, `gh_branch_create` |
| **Browser** | `browser_navigate`, `browser_click`, `browser_fill`, `browser_snapshot`, `browser_screenshot`, etc. |
| **Tasks** | `task_add`, `task_propose`, `task_list`, `task_run_now`, `task_history`, etc. |
| **Delegation** | `code_agent` — drive the configured code agent (the most important tool for an operator instance) |
| **Other** | `screenshot`, `web_research`, `web_search` |

See [docs/tools.md](docs/tools.md) for details.

## HTTP API

`egirl api` serves a small HTTP API for scripts, automations, LAN clients and other egirl
instances: `POST /chat` (JSON or SSE), sessions, memory, tasks, the `egirl-peer/1` routes, and an
OpenAI-compatible `/v1/chat/completions`. Localhost-only by default, with optional bearer auth via
`EGIRL_API_TOKEN`. A `/chat` run is capped at `[conversation] max_turns` tool turns (default 40);
a request can set its own `max_turns`, up to 100.

The same server hosts the web console: open `http://localhost:3000/` in a browser to chat, watch
running sessions, answer the agent's questions and manage tasks.

```bash
curl -s http://localhost:3000/chat \
  -H 'content-type: application/json' \
  -d '{"message":"what did we work on yesterday?"}' | jq -r .content
```

Routes, request and response shapes: [docs/api.md](docs/api.md).

## Stability

egirl follows semver from 1.0.0. [What 1.0 promises](docs/api.md#what-10-promises) lists what
a major version protects: config keys, the public HTTP routes, the peer protocol, the commands
above, workspace file names and the skill format.

## Documentation

| Document | Description |
|----------|-------------|
| [Getting Started](docs/getting-started.md) | Bun and one operator model, to a first turn |
| [Optional Services](docs/optional-services.md) | Embeddings, code agent, web search, MCP, auxiliary model: what each adds and what happens without it |
| [Architecture](docs/architecture.md) | System overview and module dependencies |
| [Configuration](docs/configuration.md) | `egirl.toml` and `.env` reference |
| [HTTP API](docs/api.md) | Routes, the web console, and what 1.0 promises |
| [Remote Access](docs/remote-access.md) | Reaching an instance on another machine: HTTPS via Tailscale, the token, CORS for a browser app |
| [Memory](docs/memory.md) | Hybrid search, embeddings, storage |
| [Tools](docs/tools.md) | All built-in tools with parameters |
| [Background Tasks](docs/background-tasks.md) | Cron-scheduled task system |
| [Code Agent Integration](docs/code-agent.md) | The operator's delegation flow |
| [Agent Client Protocol](docs/acp.md) | egirl as an ACP agent for editors, and ACP agents as code agents |
| [Discord Switchboard](docs/switchboard.md) | One Discord bot for many agents: a channel and a webhook persona each |
| [Permission Supervisor](docs/permissions.md) | Code-agent permission policy and local-model decisions |
| [Skills](docs/skills.md) | Creating reusable skill files |
| [Safety](docs/safety.md) | Guardrails and their limits |
| [Tool Format](docs/tool-format.md) | Qwen3 native tool calling |
| [Personality](docs/personality.md) | Customizing Kira |
| [Deployment](docs/deployment.md) | Serving stack, context sizing, duplicating an instance to another box |
| [Development](docs/development.md) | Setup, testing, style |

## Requirements

- [Bun](https://bun.sh) 1.1.0 or later
- One operator from [Getting Started](docs/getting-started.md#3-pick-an-operator) — llama.cpp or an OpenAI-compatible API on the local loop, Codex, or Antigravity
- Optional: an embedding service, a code agent CLI, SearXNG, MCP servers, Playwright browsers (`bunx playwright install chromium`), Python 3 for `services/embeddings`. See [docs/optional-services.md](docs/optional-services.md)

## License

MIT

---

<p align="center">
  Built by <a href="https://github.com/Schneewolf-Labs">Schneewolf Labs</a>
</p>
