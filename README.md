<p align="center">
  <img src="logo.png" alt="egirl" width="300" />
</p>

<p align="center">
  <strong>The human in your agent's loop.</strong><br>
  Local AI that drives code agents. Meet Kira.
</p>

---

## What This Is

egirl is the person a code agent needs around it: something that sets intent, approves or refuses risky actions, notices drift, remembers yesterday, hands work to other agents, and keeps whoever it answers to informed. It runs on your hardware as a long-running local AI agent and **delegates real engineering work to a code agent**. The local LLM plans and supervises; Claude Code, Codex, opencode, or an ACP-compatible agent executes.

Think of it as a competent colleague who lives in your cluster, knows your projects, and drives your coding agent so you don't have to write every prompt by hand.

**Default personality: Kira** — confident, sharp, gets stuff done. Will tease you when you push to main.

## The Mental Model

Everything flows through one idea:

> The local LLM is the operator. It escalates to **tools**, not to other models. The most important tool is `code_agent` — a wrapper around Claude Code, Codex, opencode, or any ACP-compatible agent.

No multi-model routing. No per-message cloud escalation. The local model solves it itself or calls a tool.

## Features

- **Local-first** — llama.cpp on your box, zero API cost for coordination
- **Code agent integration** — first-class `code_agent` tool that delegates engineering work to Claude Code, Codex, opencode, or an ACP-compatible agent using your local CLI auth
- **Long-running memory** — hybrid keyword + semantic search, SQLite-backed, with auto-extraction and temporal recall
- **Conversation persistence** — picks up where you left off across restarts
- **Background tasks** — cron-scheduled work with business-hours awareness and dependency ordering
- **Tools that feel like hands** — file ops, shell, git, GitHub, browser (Playwright), web research, screenshots
- **Six ways to talk to it** — interactive CLI, Discord DMs, self-hosted XMPP, Telegram, Matrix, or a minimal HTTP API (for scripts, automations, LAN access)
- **Skills** — reusable Markdown instruction sets; a skill can register itself as a slash command with a permission, on every surface, including Discord's command picker
- **Safety guardrails** — command filter, path sandbox, sensitive file guard, audit log (guardrails, not a sandbox)
- **Customizable personality** — Kira's the default, replace her with whoever

## Quick Start

egirl needs [Bun](https://bun.sh) and one operator model: a llama.cpp server, a hosted
OpenAI-compatible API, or Claude on your Claude login. Everything else (embeddings, a code
agent, web search, MCP servers, a second model for side work) is optional.

From npm:

```bash
bunx egirl setup          # or: bun add -g egirl && egirl setup
```

Or from a clone, to hack on it or follow `main`:

```bash
git clone https://github.com/Schneewolf-Labs/egirl.git
cd egirl
bun install
bun run setup
```

egirl needs Bun even when installed with npm (`npm i -g egirl`): the `egirl` command is a Bun
script. The install is large: the Claude Agent SDK ships a ~385 MB `claude` binary per
platform, and on Linux bun installs both the glibc and the musl build (it ignores the `libc`
field), about 750 MB of the ~900 MB install.

`setup` looks for a model server on the usual local ports, the code-agent CLIs on your PATH
(`claude`, `codex`, `opencode`) and a running embeddings service. It asks you to confirm what it
found, writes the config (`egirl.d/local.toml` in a clone, `~/.egirl/egirl.toml` from npm), runs
`doctor` on it, and in a clone offers to put `egirl` on your PATH.
With no model server, it offers Claude as the operator if Claude Code is installed. `--yes` takes
every default; `--help` lists the flags.

To start a model server first (llama.cpp):

```bash
# --jinja applies the model's chat template; -fa on enables flash attention;
# --cache-reuse lets the KV cache survive egirl's mid-conversation edits (see docs/deployment.md).
llama-server -m your-model.gguf -c 32768 -fa on --jinja --cache-reuse 256 --port 8080
```

Then `egirl cli` (from a clone without the launcher: `bun run cli`). The full walkthrough, including the hosted and Claude operators, writing the
config by hand, and what `doctor` should say: [docs/getting-started.md](docs/getting-started.md).
To add memory embeddings, a code agent and the rest:
[docs/optional-services.md](docs/optional-services.md).

## Configuration

`egirl.example.toml` is a minimal config: the operator block, with every optional service
commented out. See [docs/configuration.md](docs/configuration.md) for the full reference.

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

No `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` needed for egirl itself. The code-agent backends use their own local CLI auth.

## Commands

```bash
bun run cli                               # Interactive CLI
bun run src/index.ts init --provider codex # Create starter config
bun run src/index.ts doctor               # Check local setup
bun run src/index.ts --instance ops-big cli # Run a named instance
bun run src/index.ts cli -m "hello"       # Single message, then exit
bun run src/index.ts discord              # Discord bot only
bun run src/index.ts xmpp                 # XMPP bot only (self-hosted)
bun run src/index.ts telegram             # Telegram bot only
bun run src/index.ts matrix               # Matrix bot only (unencrypted rooms)
bun run src/index.ts api                  # HTTP API on localhost:3000 (configurable)
bun run src/index.ts serve                # Discord/XMPP/Telegram/Matrix + background task runner
bun run src/index.ts acp                  # Agent Client Protocol on stdio (Zed, JetBrains)
bun run src/index.ts claude-code          # Direct Claude Code bridge (alias: cc)
bun run src/index.ts cc -m "fix the tests"
bun run src/index.ts status               # Show config + connection status
bun run src/index.ts update               # Move to the latest release tag + bun install (--edge: follow main; --check to preview)
bun run src/index.ts help
```

## Architecture

```
egirl/
├── egirl.toml                # Config
├── src/
│   ├── agent/                # The local LLM's loop, memory-aware
│   ├── api.ts                # Minimal HTTP API (Bun.serve, ~200 lines)
│   ├── browser/              # Playwright browser automation
│   ├── channels/             # CLI, Discord, XMPP, Telegram, Matrix, Claude Code bridge
│   ├── commands/             # Command runners
│   ├── config/               # TOML loading + TypeBox validation
│   ├── conversation/         # Persisted conversation store (SQLite)
│   ├── memory/               # Hybrid keyword + embeddings search
│   ├── providers/            # llama.cpp (the only provider)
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
| **Delegation (primary)** | `code_agent` — drive the configured code agent |
| **Files** | `read_file`, `write_file`, `edit_file`, `glob_files` |
| **Shell** | `execute_command` |
| **Memory** | `memory_search`, `memory_get`, `memory_set`, `memory_delete`, `memory_list`, `memory_recall` |
| **Git** | `git_status`, `git_diff`, `git_log`, `git_commit`, `git_show` |
| **GitHub** | `gh_pr_*`, `gh_issue_*`, `gh_ci_status`, `gh_branch_create` |
| **Browser** | `browser_navigate`, `browser_click`, `browser_fill`, `browser_snapshot`, `browser_screenshot`, etc. |
| **Tasks** | `task_add`, `task_propose`, `task_list`, `task_run_now`, `task_history`, etc. |
| **Other** | `screenshot`, `web_research`, `web_search` |

See [docs/tools.md](docs/tools.md) for details.

## HTTP API

A small REST-ish API for scripts, automations, LAN clients, and mobile apps. Bun.serve, localhost-only by default, optional bearer auth via `EGIRL_API_TOKEN`.

```
GET    /                     → { service, version }
POST   /chat                 { message, session_id?, max_turns? } → agent response
GET    /sessions/:id         → messages
DELETE /sessions/:id         → clear session
GET    /memory?q=...&limit=  → search results
POST   /memory               { key, value, category? }
DELETE /memory/:key
GET    /tasks?status=...     → list
POST   /tasks                { name, prompt, kind, interval_ms?, cron? }
POST   /tasks/:id/run        → trigger a task immediately
GET    /v1/models            → the instance, as the one model
POST   /v1/chat/completions  OpenAI-compatible, stateless (see below)
```

Example:
```bash
curl -s http://localhost:3000/chat \
  -H 'content-type: application/json' \
  -d '{"message":"what did we work on yesterday?"}' | jq -r .content
```

A `/chat` run is capped at `conversation.max_turns` tool turns (default 10). A request can raise or lower that for itself with `max_turns` (a positive integer, clamped at 100; longer work belongs in a task). When the cap ends a run, the reply opens by saying it ran out of steps, and the response carries `turn_limit_reached: true` (on the stream, in the `run_end` frame); the field is absent otherwise.

`/v1/chat/completions` lets any OpenAI client (Open WebUI, SillyTavern, the `openai` SDK) use egirl as if she were a model. Point the client at `http://host:3000/v1` and use `EGIRL_API_TOKEN` as the API key. It is stateless: the client's history is replayed into a throwaway loop, her personality, memory and tools run behind the one call, and nothing is kept per conversation. The client's system prompt reaches her as a note, not as a replacement identity. She recalls from memory but doesn't learn from these chats unless `openai_extract = true` is set under `[channels.api]`. `model` is ignored and client-side `tools` are rejected. Content is only her answer, never the text she writes before a tool call; with `stream: true` it arrives whole when the run ends (the stream sends keepalives meanwhile), because a turn's text can't be known to be the answer until it ends without a tool call. `expose_progress = true` streams her reasoning, pre-tool text and tool calls as `reasoning_content` for UIs that show them. `temperature`, `top_p`, `seed`, `presence_penalty` and `frequency_penalty` apply to every model call of the run. `max_tokens` (or `max_completion_tokens`) caps each generation, tool calls included, so leave room for one (a few hundred tokens); an answer cut there finishes with `length` and is not continued. `stop` cuts the answer, not the tool calls. For a conversation she should own herself (compaction, tool results carried across turns), use `/chat`.

No OpenAPI spec, no versioned paths, no plugin framework. If you want to build something on top, talk to egirl over HTTP in whatever language you like.

## Documentation

| Document | Description |
|----------|-------------|
| [Getting Started](docs/getting-started.md) | Bun and one operator model, to a first turn |
| [Optional Services](docs/optional-services.md) | Embeddings, code agent, web search, MCP, auxiliary model: what each adds and what happens without it |
| [Architecture](docs/architecture.md) | System overview and module dependencies |
| [Configuration](docs/configuration.md) | `egirl.toml` and `.env` reference |
| [Memory](docs/memory.md) | Hybrid search, embeddings, storage |
| [Tools](docs/tools.md) | All built-in tools with parameters |
| [Background Tasks](docs/background-tasks.md) | Cron-scheduled task system |
| [Code Agent Integration](docs/code-agent.md) | The core delegation flow |
| [Agent Client Protocol](docs/acp.md) | egirl as an ACP agent for editors, and ACP agents as code agents |
| [Claude Code Bridge](docs/claude-code.md) | Direct Claude Code bridge channel |
| [Permission Supervisor](docs/permissions.md) | Code-agent permission policy and local-model decisions |
| [Skills](docs/skills.md) | Creating reusable skill files |
| [Safety](docs/safety.md) | Guardrails and their limits |
| [Tool Format](docs/tool-format.md) | Qwen3 native tool calling |
| [Personality](docs/personality.md) | Customizing Kira |
| [Deployment](docs/deployment.md) | Serving stack, context sizing, duplicating an instance to another box |
| [Development](docs/development.md) | Setup, testing, style |

## Requirements

- [Bun](https://bun.sh)
- One operator model: a [llama.cpp](https://github.com/ggerganov/llama.cpp) server (GPU with enough VRAM for your model), a hosted OpenAI-compatible API, or a Claude login
- Optional: an embedding service, a code agent CLI, SearXNG, MCP servers, Playwright browsers (`bunx playwright install chromium`), Python 3 for `services/embeddings`. See [docs/optional-services.md](docs/optional-services.md)

## License

MIT

---

<p align="center">
  Built by <a href="https://github.com/Schneewolf-Labs">Schneewolf Labs</a>
</p>
