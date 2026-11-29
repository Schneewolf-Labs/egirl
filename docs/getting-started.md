# Getting Started

egirl needs two things: [Bun](https://bun.sh) and one operator model. The operator is the model
that runs every turn. Everything else (embeddings, a code agent, web search, MCP servers, a
second model for side work) is optional. egirl runs without it and says what is missing.

This guide gets you from nothing to a first turn in the terminal. When it works, add optional
services one at a time: [optional-services.md](optional-services.md).

Most people stop after step 2 and go straight to the [first turn](#6-first-turn). Steps 3 to 5
are the manual route: what `setup` writes, and how to write it yourself.

## 1. Install

From npm, which puts `egirl` on your PATH:

```bash
bun add -g egirl          # or: npm i -g egirl
```

`bunx egirl setup` runs setup without installing anything first. egirl needs Bun either way: the
`egirl` command is a Bun script, so an npm install runs it with Bun too. `egirl update` prints
the package manager's update command (`bun update -g egirl`); `egirl install` isn't needed.

The install is large. The Claude Agent SDK, a dependency, ships a ~385 MB `claude` binary per
platform, and on Linux bun installs both the glibc and the musl build because it ignores the
`libc` field: about 750 MB of a ~900 MB install.

Or from a git clone, to hack on egirl or follow `main` (`egirl update` moves it to the latest
release tag):

```bash
git clone https://github.com/Schneewolf-Labs/egirl.git
cd egirl
bun install
```

With an npm install, run `egirl setup` wherever this guide says `bun run setup`, and `egirl` for
`bun run start` / `bun src/index.ts`.

## 2. Run `setup`

Start your model server first if you have one (option A below), then:

```bash
bun run setup
```

```
Looking for a model server…
  ✓ llama-server at http://127.0.0.1:8080: your-model.gguf, context 32768
  Use it as the operator? [Y/n]
Code agent: found claude (Claude Code), codex
  Which one should egirl drive? [claude] / codex / none
Embeddings: none found. Memory will use keyword search (docs/optional-services.md#embeddings).

Wrote /path/to/egirl/egirl.d/local.toml
Running doctor…
  (doctor's report: step 5)
Add `egirl` to your PATH (~/.local/bin)? [Y/n]
Try it:  egirl cli     (or: bun run cli)
```

Every question has a default, so pressing Enter takes what was found. What it detects:

- **A model server** on 127.0.0.1 ports 8080, 8081, 8000, 1234 and 11434, plus
  `$EGIRL_LOCAL_ENDPOINT` if set. A llama-server gets its model name and its per-slot context
  (`/props` `n_ctx`). Ollama, LM Studio, vLLM and other OpenAI-compatible servers get
  `hosted = true` (see the note under option A), with the context the server reports when it
  reports one, or 32768 and a comment telling you to set it.
- **No model server:** if `claude` is on your PATH, it offers Claude as the operator (option C).
  Otherwise it asks for a URL.
- **A code agent:** `claude`, `codex` or `opencode` on your PATH, in that order, or none. It
  doesn't check the login; the first delegation does.
- **Embeddings:** services/embeddings on port 8082, or nomic-embed-text on llama-server on port
  8083, if one is already running. Setup never starts anything.

In a checkout it writes `egirl.d/local.toml`; anywhere else, and from an npm install,
`~/.egirl/egirl.toml`. From npm it doesn't offer the PATH launcher, and ends on `egirl cli`. It never
replaces an existing file: it prints what would change and stops, and `--force` writes it. It
loads what it wrote through egirl's own config loader, and removes it again if that fails.

`--yes` takes every default without asking, as does running with no terminal on stdin. The
other flags (`--endpoint`, `--model`, `--operator local|claude`, `--code-agent`, `--config`,
`--no-doctor`, `--no-install`) are listed by `bun run setup --help`. `egirl init` is the old
name and still works; its `--provider` flag is `--code-agent`.

Then go to [step 6](#6-first-turn).

## The manual route

The same result by hand, or what to change after `setup` has run.

## 3. Pick an operator

| Option | You run | Config |
|--------|---------|--------|
| A. llama.cpp | `llama-server` on this machine or your LAN | `[local] endpoint`, `model` |
| B. Hosted OpenAI-compatible API | nothing; you need an API key | `[local] hosted = true` |
| C. Claude | nothing; you need Claude Code signed in on this machine | `[operator] provider = "claude"`, `[local] provider = "claude"` |

The choice is made once per instance. egirl never switches operators per message.

### A. llama.cpp

Start a server with a model that can call tools:

```bash
llama-server -m your-model.gguf -c 32768 -fa on --jinja --cache-reuse 256 --port 8080
```

`--jinja` makes the server apply the model's own chat template. For the other flags and for
sizing the context, see [deployment.md](deployment.md).

```toml
[local]
endpoint = "http://localhost:8080"
model = "qwen3-32b"       # a label; doctor warns if it shares no word with what the server reports
context_length = 32768    # the window egirl plans for
```

If the server reports a smaller `n_ctx` than `context_length`, egirl lowers `context_length` to
match at startup and logs a warning.

Other local OpenAI-compatible servers (vLLM, Ollama, LM Studio) are not llama-server. egirl
leaves `model` out of its requests and adds llama.cpp's own fields. If your server needs the
model named, or rejects fields it doesn't know, set `hosted = true` as in option B.

### B. A hosted OpenAI-compatible API

```toml
[local]
endpoint = "https://api.example.com"   # the bare host: egirl appends /v1/chat/completions
model = "the-model-id"                 # must be one the API lists at /v1/models
context_length = 32768
hosted = true
```

Put the key in `.env` beside the config:

```bash
EGIRL_LOCAL_API_KEY=sk-...
```

With `hosted = true`, egirl names the model on every request and sends only standard OpenAI
fields. You lose what depended on llama.cpp: `/think` cannot switch thinking, sessions are not
pinned to cache slots, and token counts are estimates.

### C. Claude on your Claude login

```toml
[operator]
provider = "claude"

[local]
provider = "claude"
model = "haiku"
```

`[operator] provider = "claude"` runs each session as a Claude Code session on your
subscription. `[local] provider = "claude"` puts the side work (memory extraction, the
permission supervisor, task self-review) on Claude too, using the model named in `model`. With
both, no model server is needed. You need Claude Code signed in on this machine
(`claude login`). egirl needs no `ANTHROPIC_API_KEY`.

Without `[local] provider = "claude"`, a Claude operator still sends side work to the `[local]`
endpoint. If nothing answers there, memory extraction fails, and the permission supervisor
denies every code-agent permission request its policy rules don't settle.

What a Claude instance keeps and what it leaves to Claude Code:
[configuration.md](configuration.md#operator).

`[operator] provider = "codex"` also exists: a Codex app-server thread on your ChatGPT login
(`codex` CLI 0.163 or later). A Codex operator still needs a `[local]` model (option A or B) for
side work, since `[local] provider = "claude"` is only allowed on a Claude instance.

## 4. Write the config

In the checkout, copy the example into `egirl.d/`:

```bash
mkdir -p egirl.d
cp egirl.example.toml egirl.d/local.toml
```

Edit `egirl.d/local.toml` and keep one of the three operator blocks. Everything else in it is
commented out.

Why `egirl.d/`: the repo's own `egirl.toml` is tracked in git and is a shared base (safety
settings, `[tools] code_agent = true`, `[tools] tasks = true`). Files in `egirl.d/` are
gitignored and merged over it in filename order.

egirl uses the first config it finds:

1. the file named by `EGIRL_CONFIG`
2. `./egirl.toml`
3. `~/.egirl/egirl.toml`
4. `~/.config/egirl/egirl.toml`

plus any `egirl.d/*.toml` beside it. `bun run setup` follows the same order: in a checkout it
writes `egirl.d/local.toml` rather than touching the tracked `egirl.toml`.

## 5. Check it with `doctor`

```bash
bun run start doctor
```

A real run (egirl with PR #259 or later): option A, llama-server serving `B6-27B-Q8_0.gguf`,
`model = "b6-27b"`, the example config with nothing else turned on:

```
  ok config /path/to/egirl.toml
  ok endpoint configured: http://127.0.0.1:8195
  ok local model http://127.0.0.1:8195 is reachable
  skip code agent tool off (optional: docs/optional-services.md#code-agent)
  ok permissions supervised, default=allow
  ok served model B6-27B-Q8_0.gguf
setup looks usable
```

| Line | What it means |
|------|---------------|
| `config` | Which file was loaded |
| `endpoint` | The configured `[local] endpoint`. Only its form is checked |
| `local model` | `GET /v1/models` on that endpoint answered. On option C it reads `side work on Claude (haiku)` |
| `code agent tool`, `code agent config`, `<name> cli` | The code agent. Off is `skip`. On but with no `[channels.code_agent]` is `warn`; the repo's base `egirl.toml` turns the tool on, so a checkout shows that warning until you configure one. A configured provider whose CLI is missing is `fail` |
| `permissions` | The permission supervisor's mode |
| `served model` | What the server says it is serving, compared with your `model` label (`warn` if they don't match). On a hosted API, whether your model is in its list |

Lines for embeddings, an auxiliary model, MCP servers and the API port show up once you
configure them. `skip` and `warn` lines don't count as issues. Only `fail` makes doctor exit
with status 1.

**Before PR #259**, the same setup printed `fail` for the unconfigured code agent and exited 1.
It also warned `served model serving B6-27B-Q8_0.gguf, config says b6-27b`, because the name
check ignored words shorter than four characters, and labelled the endpoint line `ok endpoint
<url>`. None of that means anything is wrong.

Doctor doesn't check a Claude or Codex login. Your first turn does.

When the operator is down, doctor's behaviour depends on the version:

- **Before PR #259**, doctor stops after the `local model` line. It skips the served-model,
  embeddings, auxiliary, MCP and API-port checks.
- **With PR #259 or later**, it probes every dependency anyway. Only the `served model` check
  shows as `skip`. Interactive `cli`, `serve` and `api` also print one `[deps]` warning at
  startup for each configured dependency that is down.

## 6. First turn

```bash
bun run cli
```

Or send one message and exit:

```bash
bun run start cli -m "hello"
```

On the first run egirl creates the workspace (`~/.egirl/workspace` by default) and fills it with
starter personality files: `SOUL.md`, `IDENTITY.md`, `USER.md`, `AGENTS.md` and the rest. Edit
them to make the agent yours: [personality.md](personality.md).

On a minimal config, two startup warnings are expected:

- `[tools] web_search = true but no [searxng] url is configured`: web search needs SearXNG.
  `web_research` (fetching a URL) works without it.
- `[tools] code_agent = true but no [channels.code_agent] ...`: this comes from the repo's shared
  base `egirl.toml`.

Each warning names the setting that silences it.

To run `egirl` from any directory, `bun run start install` puts a launcher in `~/.local/bin`.

## What you don't need yet

| Service | Without it |
|---------|------------|
| Embeddings | Memory uses keyword search (SQLite FTS5). `memory_*` tools, recall and log indexing all work. Only matching by meaning is missing |
| Code agent | No `code_agent` tool. The operator still has the shell, files, git and the web |
| SearXNG | No `web_search` tool. `web_research` still fetches pages |
| MCP servers | No extra tools |
| Auxiliary model | Side work (compaction summaries, memory extraction) runs on the operator |
| Python | Only the Python embedding service (`services/embeddings`) needs it. The llama.cpp embedding option doesn't |
| A GPU | Only a local operator needs one. Options B and C need none |

Add them in roughly this order of value: embeddings, a code agent, web search or MCP, then an
auxiliary model. How to run each one, and what happens when it goes down:
[optional-services.md](optional-services.md).
