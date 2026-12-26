# Getting Started

egirl runs local agents with a persona, a memory and hands. It needs two things:
[Bun](https://bun.sh) 1.1.0 or later and one operator model. The operator is the model that runs every turn. Everything else (embeddings, a code agent, web search, MCP servers, a
second model for side work) is optional. egirl runs without it and says what is missing.

This guide gets you from nothing to a first turn in the terminal. When it works, add optional
services one at a time: [optional-services.md](optional-services.md).

Most people stop after step 2 and go straight to the [first turn](#6-first-turn). Steps 3 to 5
are the manual route: what `setup` writes, and how to write it yourself.

## 1. Install

From npm, which puts `egirl` on your PATH:

```bash
bun add -g egirl-agent          # or: npm i -g egirl-agent
```

`bunx egirl-agent setup` runs setup without installing anything first. egirl needs Bun either way: the
`egirl` command is a Bun script, so an npm install runs it with Bun too. `egirl update` prints
the package manager's update command (`bun update -g egirl-agent`); `egirl install` isn't needed.

Install the model server or CLI for your operator separately. The
[operator options](#3-pick-an-operator) below list what each one needs.

To follow `main`, use a git clone. The published package may differ from this guide.
`egirl update` moves a clone to the latest release tag unless you pass `--edge`.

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
Code agent: found codex, opencode
  Which one should egirl drive? [codex] / opencode / none
  The first delegation will confirm the login.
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
- **No server selected.** Setup offers Antigravity (option D) and Codex (option C) when
  detected, in that order. Otherwise it asks for a server URL.
- **An optional code agent.** Setup looks for `codex` and `opencode` on PATH, then Antigravity
  (`agy_acp_server` or `agy_acp_server.par` on PATH, or the server in `~/.egirl/antigravity/bin`).
  It defaults to the first one found, or `none`. The first delegation checks the login.
- **Embeddings:** services/embeddings on port 8082, or nomic-embed-text on llama-server on port
  8083, if one is already running. Setup never starts anything.

In a checkout it writes `egirl.d/local.toml`; anywhere else, and from an npm install,
`~/.egirl/egirl.toml`. From npm it doesn't offer the PATH launcher, and ends on `egirl cli`. It never
replaces an existing file: it prints what would change and stops, and `--force` writes it. It
loads what it wrote through egirl's own config loader, and removes it again if that fails.

Use `--operator local|codex|antigravity` to select the operator and
`--code-agent codex|opencode|antigravity|none` to choose delegation independently.
For example, to chat through Codex without a code agent:

```bash
codex login
bun run setup --operator codex --code-agent none
```

For a generic [ACP agent](acp.md#egirl-as-an-acp-client-the-acp-provider), start with
`--code-agent none`, then enable the tool and add its command in the config.

`--yes` takes every default, as does running without a terminal on stdin. See
`bun run setup --help` for all flags. `egirl init` and `--provider` remain aliases for
`egirl setup` and `--code-agent` respectively.

If you chose Antigravity, run `egirl antigravity login` (or `bun run start antigravity login`)
before the [first turn](#6-first-turn).

## The manual route

The same result by hand, or what to change after `setup` has run.

## 3. Pick an operator

| Option | You run | Config |
|--------|---------|--------|
| A. llama.cpp | `llama-server` on this machine or your LAN | `[local] endpoint`, `model` |
| B. Hosted OpenAI-compatible API | an OpenAI-compatible service, with a key if required | `[local] hosted = true` |
| C. Codex | `codex app-server` via the Codex CLI, signed in to ChatGPT | `[operator] provider = "codex"` |
| D. Antigravity | Google's Antigravity ACP server, signed in to Google | `[operator] provider = "antigravity"`, `antigravity_path` |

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

If required, put the key in `.env` beside the config:

```bash
EGIRL_LOCAL_API_KEY=sk-...
```

With `hosted = true`, egirl names the model on every request and sends only standard OpenAI
fields. You lose what depended on llama.cpp: `/think` cannot switch thinking, sessions are not
pinned to cache slots, and token counts are estimates.

### C. Codex

Install the Codex CLI, put `codex` on PATH and run `codex login` with your ChatGPT account.
`bun run setup --operator codex` writes the equivalent of:

```toml
[operator]
provider = "codex"

[local]
provider = "none"
```

This runs without a model server. Side work such as memory extraction and model-based
permission decisions is off. To enable it, set `[local] provider = "codex"` and supply an
explicit `[local] model` from your [Codex catalog](configuration.md#codex-as-the-operator).

### D. Antigravity

[Install the Antigravity ACP server](acp.md#antigravity), then run
`bun run setup --operator antigravity` or set the path yourself:

```toml
[operator]
provider = "antigravity"
antigravity_path = "~/.egirl/antigravity/bin/agy_acp_server.par"

[local]
provider = "antigravity"
```

After saving the config, run `egirl antigravity login` (in a clone,
`bun run start antigravity login`) and complete the Google sign-in. Setup puts side work on
Antigravity too. Use `[local] provider = "none"` to disable it.

Both hosted operators can instead use an endpoint from A or B for side work. See
[operator configuration](configuration.md#operator) for details.

## 4. Write the config

In the checkout, copy the example into `egirl.d/`:

```bash
mkdir -p egirl.d
cp egirl.example.toml egirl.d/local.toml
```

Edit `egirl.d/local.toml` and select one of the four operator options.
Comment out option A before uncommenting another option.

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

A real run: option A, llama-server serving `B6-27B-Q8_0.gguf`,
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
| `endpoint` | Checks the form of the model endpoint. Skipped for subscription helpers or disabled side work |
| `local model` | For A and B, `GET /v1/models` answered. With setup defaults, C reports `none (side work disabled)` and D checks the Antigravity helper binary |
| `code agent tool`, `code agent config`, `<name> cli` | The code agent. Off is `skip`. On but with no `[channels.code_agent]` is `warn`; the repo's base `egirl.toml` turns the tool on, so a checkout shows that warning until you configure one. A configured provider whose CLI is missing is `fail` |
| `permissions` | The permission supervisor's mode |
| `served model` | What the server says it is serving, compared with your `model` label (`warn` if they don't match). On a hosted API, whether your model is in its list |

Lines for embeddings, an auxiliary model, MCP servers and the API port show up once you
configure them. `skip` and `warn` lines don't count as issues. Only `fail` makes doctor exit
with status 1.

A successful check does not verify a Codex or Antigravity login. Send a first message to test it.

When the operator is down, doctor still probes every other dependency. Only the `served model`
check shows as `skip`. Interactive `cli`, `serve` and `api` also print one `[deps]` warning at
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

If you wrote the config by hand from `egirl.example.toml` (the manual route), two startup
warnings are expected:

- `[tools] web_search = true but no [searxng] url is configured`: web search needs SearXNG.
  `web_research` (fetching a URL) works without it.
- `[tools] code_agent = true but no [channels.code_agent] ...`: this comes from the repo's shared
  base `egirl.toml`.

Each warning names the setting that silences it. A config written by `setup` shows neither: it
sets `web_search = false` until SearXNG is configured, and either configures the code agent or
turns the tool off.

To run `egirl` from any directory, `bun run start install` puts a launcher in `~/.local/bin`.

To reach the HTTP API (`egirl api`) from another machine, or from a browser app on its own
origin, see [remote-access.md](remote-access.md).

## What you don't need yet

| Service | Without it |
|---------|------------|
| Embeddings | Memory uses keyword search (SQLite FTS5). `memory_*` tools, recall and log indexing all work. Only matching by meaning is missing |
| Code agent | No `code_agent` tool. The operator still has the shell, files, git and the web |
| SearXNG | No `web_search` tool. `web_research` still fetches pages |
| MCP servers | No extra tools |
| Auxiliary model | Side work uses the main `[local]` provider when enabled |
| Python | Only the Python embedding service (`services/embeddings`) needs it. The llama.cpp embedding option doesn't |
| A GPU | A remote endpoint, Codex or Antigravity needs no local GPU |

Add them in roughly this order of value: embeddings, a code agent, web search or MCP, then an
auxiliary model. How to run each one, and what happens when it goes down:
[optional-services.md](optional-services.md).
