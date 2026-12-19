# Configuration Reference

egirl is configured through two files: `egirl.toml` for application settings and `.env` for secrets.

## When a change takes effect

| What | Read | To apply a change |
|------|------|-------------------|
| `egirl.toml`, `egirl.d/*.toml`, `.env` | once, at startup | restart the instance |
| Skills | at startup | restart |
| Workspace files (`SOUL.md`, `AGENTS.md`, `USER.md`, …) | at startup, and again on `/wipe` | restart, or `/wipe` in the terminal |
| `/think`, `/maxturns`, `/auto`, `/reasoning`, `/stats`, `/markdown`, `/theme`, `/log`, `/tools`, `/verbose`, `/quiet` | when typed | immediate, for this session only; a restart goes back to the config |
| `/context <size>` | when typed | from the next turn, for every session of the instance; a restart (or `/context default`) goes back to `context_length` |

Nothing watches the config files: an edit to `max_turns` while an instance runs does nothing until it restarts. `/settings` lists what is set now (grouped: set by command, the model, and what needs a restart), each with the command that changes it, and names any config file edited, added or removed since startup.

## egirl.toml

### Top-level

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `theme` | string | `"egirl"` | CLI color theme. Built in: `egirl` (purple/pink, default), `vapor`, `midnight`, `neon`, `mono`, `dracula`, `nord`, `gruvbox`, `catppuccin`, `solarized`, `tokyonight`, `rosepine`, `sakura`, `crescent`, `synthwave`, `matcha`, `ember`, `ocean`, `amber`, `paper` (for light backgrounds). In the terminal, `/theme` lists them with swatches and `/theme <name>` switches for the session |

### `[thinking]`

Controls Qwen3 `/think` mode (extended reasoning).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `level` | `"off"` \| `"low"` \| `"medium"` \| `"high"` | `"off"` | Thinking level. Sent explicitly, including `off` -- an omitted setting would leave the chat template's own default in charge, and Qwen3's is on |
| `budget_tokens` | number | (auto from level) | Override the thinking token budget directly |
| `show_thinking` | bool | `true` | Display thinking output in CLI |

On llama.cpp the level is a switch: anything but `off` sends `chat_template_kwargs: {"enable_thinking": true}` (the template variable; a top-level `enable_thinking` is silently ignored, which is what made `off` not off), and there is no per-request budget or effort knob (`--reasoning-budget` on the server is the only lever, and it is global). Override per session with `/think <on|off|default>` -- from the terminal, the web console, or any chat channel; it is the same setting wherever it is changed.

### `[cli]`

The interactive terminal (`egirl cli`).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `terminal_title` | bool | `true` | Name the terminal tab `egirl - <name>` while the CLI runs |

The name is the one under `## Name` in the workspace's `IDENTITY.md`, else the instance name, else the title is plain `egirl`; control characters are stripped. While the tab is in the background it says what is going on: `⏳ egirl - Juno` while a turn runs, `❓ egirl - Juno` while she waits on an answer at the terminal (a permission request, `/plan`'s approval), plain at the prompt. The title is set with OSC 0 rather than OSC 2 because Terminal.app and iTerm2 label the tab from the icon name, which only OSC 0 (or 1) sets. The title in place before is pushed onto the xterm title stack at start and popped back on every way out (`/exit`, Ctrl-C, SIGTERM, a crash); a terminal without the stack ignores both and keeps egirl's title until something else sets one. Under tmux the title reaches the outer terminal when tmux's `set-titles` is on. `process.title` is set too, which is what legacy Windows conhost shows.

Only written when stdout is a terminal and `TERM` is not `dumb`: never piped, and never in one-shot `-m` / `--json` runs. `EGIRL_TERMINAL_TITLE=0` turns it off without editing the config.

### `[workspace]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `path` | string | `~/.egirl/workspace` | Directory for personality files, memory database, logs, and skills. Tilde (`~`) is expanded to the user's home directory. |

The workspace directory is created automatically on first run and populated with default templates (IDENTITY.md, SOUL.md, AGENTS.md, USER.md, MEMORY.md, TOOLS.md).

### `[inbound_images]`

Images a person attaches in chat, saved into the workspace so a tool can use one by path. A
text-only model can't look at a photo, but it can hand the file to a tool that can: an MCP
tool that edits photos, `run_code`, `execute_command`. Top level or per profile; today Discord
is the transport that takes attachments.

```toml
[inbound_images]
save_dir = "uploads"   # relative to the workspace
keep = 50
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `save_dir` | string | unset (off) | Workspace-relative directory the images are written to, created on first save. Unset: nothing is saved, as before. A path that leaves the workspace (`../x`, an absolute path elsewhere) or is the workspace itself is refused at load with a warning, and saving stays off |
| `keep` | integer | `50` | Most saved images kept. After each save the oldest beyond it are deleted (never one from the same message). Only files with egirl's generated names are touched. Below 1: a warning, and `50` |

Each accepted image (the usual limits apply: at most 4 per message, 10 MB each, a 15 s
download) is downloaded once and written as `<save_dir>/<yyyymmddThhmmssZ>-<8 hex>.<ext>`, the
time in UTC and the extension from the file's magic bytes (PNG, JPEG, GIF or WebP; anything
else is not saved). The name is generated, never taken from the attachment. The turn text gets
one line per saved image, workspace-relative with forward slashes:

```
[image attached: uploads/20261209T151200Z-a1b2c3d4.png]
```

The line is part of the user's message, so it stays in the conversation history. A model that
can see images still gets them as before, plus the lines. One that can't gets
`[The user attached 1 image, but this model can't view images: you can't see it, but a tool can use it by the path below.]`
ahead of them. An image sent while a turn is running is saved too, and the message handed to
that turn names its path instead of asking for it to be sent again. A failed download or save
leaves a note in the turn in place of the line; the message still goes through.

### `[local]`

The operator model's endpoint: a llama.cpp server by default, or a hosted OpenAI-compatible API (`hosted = true`). On a Claude instance, `provider = "claude"` puts the side work on Claude instead. The minimal setup for each is in [getting-started.md](getting-started.md).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `endpoint` | string | `http://localhost:8080` | URL of the llama.cpp HTTP server |
| `model` | string | `qwen2.5-32b-instruct` | Model name (for display/logging — the server decides which model to load) |
| `context_length` | number | `32768` | Maximum context window in tokens. Should match your llama.cpp server's `-c` flag (per slot: `-c` divided by `-np`); egirl clamps it to the slot the server reports. `/context <size>` changes it while the instance runs (see below) |
| `max_concurrent` | number | `2` | Maximum concurrent requests to the local server |
| `cache_slots` | number | `max_concurrent` | KV cache slots the server exposes (llama-server `-np`). Each session is pinned to its own slot (`id_slot`) so its prompt prefix stays cached; match the server's `-np`. Fewer slots than `max_concurrent` makes concurrent sessions evict each other's cache (warned at load). `0` turns pinning off and lets the server pick |
| `stale_stream_timeout_ms` | number | `300000` | Kill a streaming request that has produced no new tokens for this long |
| `api_key` | string | — | Bearer token for a llama-server started with `--api-key` (a shared/keyed operator endpoint). Prefer the `EGIRL_LOCAL_API_KEY` env var over putting the secret in the toml |
| `hosted` | bool | `false` | The endpoint is a hosted OpenAI-compatible API (e.g. `https://uncensuredai.com`), not a llama-server. Names `model` on every request and drops llama.cpp's own request fields (`chat_template_kwargs`, `id_slot`, `return_progress`), so `/think` cannot switch the model's thinking there. Give the bare host; egirl appends `/v1/chat/completions` |
| `provider` | `"llamacpp"` \| `"claude"` \| `"codex"` \| `"none"` | `"llamacpp"` | Side-work backend for extraction, summaries, permission supervision and task self-review. `"claude"` uses `claude login`; `"codex"` uses the ChatGPT subscription through `codex app-server`. Both require the matching `[operator] provider` and ignore `endpoint`. Codex requires an explicit `model` from its catalog and rejects `auxiliary`, `witchgrid` and `hosted`. `"none"` disables side work and is the default when a hosted operator leaves `[local]` unconfigured |

#### Changing the window at runtime: `/context <size>`

`context_length` is how much history every turn may send, and the window egirl compacts to. A big one is not free on a hosted endpoint: each turn resends up to that much, which is slow and costs per token. To try a smaller (or larger) window without a restart, send `/context` with a size from the terminal or any chat channel:

```
/context 64k        # presets: 16k 32k 48k 64k 96k 128k (k = 1024)
/context 50000      # or any token count, or Nk
/context default    # back to context_length
/context            # how full it is, the window, and where that came from
```

It applies to every session of the instance from its next turn, and lasts until restart, like `/think`. A history already over the new window is compacted by that next turn. It is refused below what the system prompt, the tool definitions and the output reserve need (the reply names the minimum), and above the per-slot `n_ctx` a llama-server reports (the reply names the maximum). A hosted endpoint does not report its limit, so any size is accepted there, with a note when it is above `context_length`. A hosted operator (`[operator] provider = "claude"`, `"codex"` or `"antigravity"`) runs its own window, so `/context <size>` changes nothing there and says so. In the terminal, typing `/context ` lists the presets with what each means against the configured value, the current one marked. `/settings` shows the window, where it came from, and the server's slot size when known.

### `[local.witchgrid]`

Find the operator model through a [Witchgrid](https://github.com/Schneewolf-Labs/Witchgrid)
control plane instead of a fixed `endpoint`. Optional; when absent, `endpoint` is used as-is.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `url` | string | — | Control plane base URL, e.g. `http://witchgrid.lan:8765` |
| `profile` | string | — | Witchgrid profile or alias serving the operator model |
| `token` | string | — | The CP's `WITCHGRID_SHARED_SECRET`, needed when it gates reads (`WITCHGRID_AUTH_PROTECT_READ`, which covers `/resolve`). Prefer the `WITCHGRID_SHARED_SECRET` env var, which wins over the toml |

```toml
[local]
model = "qwen3-32b"
# endpoint = "http://gpu-box:18001"   # optional: used only if the control plane is unreachable

[local.witchgrid]
url = "http://witchgrid.lan:8765"
profile = "chat-qwen"
```

At startup egirl calls `GET {url}/resolve/{profile}`:

- **Running** — egirl talks to the returned `base_url` directly. The control plane stays off the
  hot path; Witchgrid's proxy queries every node on each request, which is the wrong cost for the
  tokenize and chat calls egirl makes constantly.
- **Not running (404)** — egirl uses the proxy `{url}/v1/llama/{profile}`, and the first request
  through it has Witchgrid spawn the model. If the control plane gates inference
  (`WITCHGRID_AUTH_PROTECT_INFERENCE`), set `api_key` / `EGIRL_LOCAL_API_KEY` to the shared secret:
  the proxy checks it and does not forward it to llama-server. While on the proxy, egirl checks
  `/resolve` again before a request (at most every 30 s) and moves to the direct `base_url` as
  soon as the model is up, so only the first requests pay the proxy's fan-out.
- **Unknown profile** — `/resolve` 404s for a name that does not exist too, so egirl asks
  `GET {url}/api/profiles/{profile}`; a typo is an error naming the profile, not a proxy URL that
  fails at the first chat.
- **Reads gated (401)** — with `WITCHGRID_AUTH_PROTECT_READ` on, `/resolve` needs the shared
  secret: set `WITCHGRID_SHARED_SECRET` (or `token`). The error says so.
- **Unreachable, or any of the errors above** — startup fails with the reason, unless `endpoint` is set explicitly, in which
  case egirl logs a warning and uses it. A named endpoint is a deliberate choice and the model may
  still be up; the default `localhost:8080` is not, so it is never guessed.

If the direct address later refuses connections (the model restarted on another port or moved
to another node), egirl re-resolves once and retries the request at the new address, or at the
proxy if nothing is running any more. HTTP errors from a reachable server are not retried.

`EGIRL_LOCAL_ENDPOINT` bypasses Witchgrid for that run, so a bench pointed at one specific
server is never redirected. `status` and `doctor` show the configured `endpoint`, not the
resolved one. `[local.auxiliary]` keeps its own fixed `endpoint`.

### `[local.auxiliary]`

Optional smaller model for side work: compaction summaries, memory and lesson extraction. Setup, trade-offs, and what happens when it is down: [optional-services.md](optional-services.md#auxiliary-model).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `endpoint` | string | the `[local]` endpoint | URL of the auxiliary llama-server |
| `model` | string | (required) | Model name (for display/logging) |
| `max_concurrent` | number | `1` | Maximum concurrent requests to the auxiliary |
| `temperature` | number | (none) | Set, it is the temperature of every request the auxiliary serves, overriding the `0.1` each side-work caller asks for. Unset, those callers' `0.1` applies |

When the auxiliary is unreachable, side work falls back to the operator model. With
`[local.auxiliary] temperature` set, those requests run at the operator's own temperature
(`[local] temperature`, or the server's default when that is unset): the auxiliary value is about
the auxiliary model, so it is not carried over to a different one. With it unset, nothing changes:
fallback requests go as the caller sent them, with its `0.1`.

### `[local.embeddings]`

Optional. If omitted, memory runs on keyword search (SQLite FTS5): the memory tools, recall and log indexing all work, and only matching by meaning is missing. Setup, both service options, and what happens when the service is down: [optional-services.md](optional-services.md#embeddings).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `provider` | `"qwen3-vl"` \| `"llamacpp"` \| `"openai"` | `"qwen3-vl"` | Which embedding backend to use. `qwen3-vl` is the `services/embeddings` Python service (`POST /embed`); `llamacpp` is a `llama-server --embedding` (`POST /v1/embeddings`) |
| `endpoint` | string | (none; set it) | URL of the embedding server. The schema lists `http://localhost:8082`, but the loader does not apply it: leave it out and doctor's probe fails |
| `model` | string | (none; set it) | Embedding model name (for logging) |
| `dimensions` | number | `2048` | Embedding vector size. Sent to the `qwen3-vl` service, which truncates to it; not checked against what a server returns. Changing it (or the model) leaves stored vectors that no longer match; see [optional-services.md](optional-services.md#changing-the-model-or-the-dimensions) |
| `multimodal` | boolean | `true` | Whether the embedding model accepts image inputs. Set `false` for a text model. Nothing embeds images today |
| `api_key` | string | — | API key (only used by the `openai` provider) |
| `base_url` | string | — | Custom base URL (only used by the `openai` provider) |

`doctor`, `status` and the startup probe check each provider where it sends requests: `GET {endpoint}/health` for `qwen3-vl` and `llamacpp`, `GET {base_url}/models` with the `api_key` as a bearer token for `openai`. An `openai` block without `api_key` is reported as `configured; not probed (needs api_key)`. The key is never printed.

### `[operator]`

Which model drives this instance's sessions. Omit it for the local loop, which is the default and
the one the rest of this document describes.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `provider` | `"local"` \| `"claude"` \| `"codex"` | `"local"` | `local` runs sessions on the llama.cpp loop. `claude` runs each session as a Claude Code session through the Claude Agent SDK on your own Claude subscription (`claude login`). `codex` runs each session as a thread on `codex app-server` on your own ChatGPT login (`codex login`). Both hosted operators get egirl's tools and only those |
| `model` | string | (harness default) | Model override, e.g. `"opus"` for Claude or a Codex model name. Ignored by `local`. Claude Fable 5.2 works as `"claude-fable-5-2"` or the alias `"fable"`, which resolves to it, with `@anthropic-ai/claude-agent-sdk` 0.3.337 or newer (older SDKs refuse the ID and resolve `fable` to Fable 5.1) |
| `image_generation` | boolean | `false` | Codex or Antigravity: keep the operator's built-in image generation tool. See [Image generation (Codex)](#image-generation-codex) and [Image generation (Antigravity)](#image-generation-antigravity) |

```toml
[operator]
provider = "claude"
model = "opus"
```

This is identity, not routing: an instance has one operator and never falls back to the other
for a turn. A Claude instance and a local instance are two instances (see
[Multi-Instance Config](#multi-instance-config)), each with its own workspace, memory and
persona, that can talk to each other as peers.

What a hosted instance (Claude or Codex) keeps from egirl: the system prompt built from the workspace files
(for a hosted instance, `SOUL.md` is usually a few lines: who it is, who its principal is), the
whole tool registry run through the same executor and safety layer, proactive memory recall on
each turn and memory extraction after it, the conversation mirror the web console and
`egirl sessions` read, and the harness's session id so a restart resumes the same conversation
(`<workspace>/claude-sessions.json` or `<workspace>/codex-sessions.json`).

The session sees no settings, `CLAUDE.md` files or MCP servers from the machine's own Claude Code
setup, only egirl's tools. It does still see the Claude account it runs on: Claude Code adds the
login's email address and organization to every session, and no SDK option removes them. Don't
put a Claude instance where untrusted people can talk to it (see
[Public instance](public-instance.md)); a visitor can ask for the email address and get it.

What it leaves to Claude Code: the loop, the transcript and the context window. The local
loop's nudges, spiral and repetition guards, compaction and rollover do not run; `/context`
reports the SDK's own token usage against a 200k window, and `/compact` is not available.

A message sent while a turn runs (a Discord or terminal interjection, `POST
/sessions/:id/interrupt` with `action = "inject"`) reaches Claude at its next step: each turn's
prompt is an SDK input stream, and the message goes down it. Claude Code shows it to the model as
the user's own mid-turn message, so egirl adds no wrapper of its own; a "[System: ...]" note
sitting beside a tool result reads to Claude as a prompt injection. Once the turn has its result
the stream is closed and the message waits for the next turn. A message absorbed too late for the
model's last step runs as one more turn on the same query, and its result is the reply.

Background tasks, the heartbeat and discovery run on the Claude operator too, each task run in
its own Claude session (`task:<id>`). A run starts a new session by the same rule the local
loop starts from an empty transcript: it continues only with `persist_conversation`, or to pick
up a bounded run that hit its time limit. `request_extension`, `end_task`, a report ask that
parks the task, and the deadline wrap-up warning all work. The warning rides on the first tool
result inside the wrap-up margin rather than as a turn of its own, so a run that calls no tool
in that window meets the hard timeout unwarned. Context rollover and consolidation breaks are
local-loop features and do not apply.

`[local]` is still used: memory extraction, the permission supervisor and a task's
self-review run on it. On a Claude instance, `[local] provider = "claude"` runs them on Claude.
On a Codex instance, `[local] provider = "codex"` runs them on a separate Codex helper model.
Neither setup needs a llama-server. Hosted instances can also disable side work with
`[local] provider = "none"`; omitting an unconfigured `[local]` defaults to that.
The OpenAI-compatible endpoint (`POST /v1/chat/completions`) also uses `[local]`: its client owns
the transcript, and a Claude session cannot yet be seeded with one, so on a Claude instance those
requests are answered by the local model.

#### Codex as the operator

For subscription side work, choose a helper model explicitly from the installed Codex catalog
(`model/list` on app-server), independently of the operator model:

```toml
[operator]
provider = "codex"
# model = "<your operator model>"

[local]
provider = "codex"
model = "gpt-6.2-sol" # use an available Sol ID from your catalog
```

The helper uses the existing `codex login` ChatGPT account; API-key accounts are rejected.
Each request starts a separate ephemeral thread outside the workspace with no tools, apps,
MCP servers, shell, browser, images, skills or persistent conversation. Tool descriptions are
not exposed; message history is rendered as text. Failures, malformed responses and missing
final text throw, so the permission supervisor retains its existing fail-closed behavior.
A 60-second deadline covers startup and generation; cancellation interrupts an active turn
and the app-server process is closed on every exit. Reasoning effort is supported; temperature
and token caps are not app-server fields and are not forwarded. This is a fixed role selection,
not routing between models per message. `doctor` checks the helper binary without inference
or a login probe. Use an app-server compatible with the existing Codex operator protocol.

egirl's tools reach Codex as app-server "dynamic tools": Codex calls them back over the same
JSON-RPC pipe egirl spawned it on, so there is no MCP server to run. Codex's own tools are
switched off for the thread (the shell, sub-agents, goals, asking the user directly, hosted web
search), every turn runs with no environment, and the sandbox is read-only with no approvals,
so the only way it can act is through egirl. The workspace prompt replaces Codex's own as base
instructions and is resent on every resume, so an edited `SOUL.md` applies to a continuing
thread.

The thread sees nothing of the machine's own Codex setup, only egirl's tools: no MCP servers
from `~/.codex/config.toml` (each is switched off by name), no ChatGPT connectors or apps
(GitHub and the rest), no plugins, skills, hooks, `notify` program or Codex memories, no
`AGENTS.md` project docs and no `developer_instructions`. egirl passes these as `-c` overrides
when it starts `codex app-server`, and leaves `CODEX_HOME` alone because the login lives
there. The read-only sandbox applies only to Codex's own tools; egirl's run in egirl's process
under its own permission supervisor, and the model is not told about Codex's sandbox, so it
does not report its environment as read-only. Model settings in `~/.codex/config.toml`
(`model` when `[operator] model` is unset, the default reasoning effort, `service_tier`) still
apply.

A few Codex built-ins have no switch and stay listed, inert without an environment or an MCP
server: `apply_patch`, `view_image`, `clock__curr_time` and the MCP resource listers. Newer
Codex models also take their tools through Codex's `exec` code-mode wrapper, which calls
egirl's tools the same way.

Differences from the Claude operator:

- A message sent into a running turn (`POST /sessions/:id/interrupt` with `action = "inject"`)
  is steered in with `turn/steer`, as on the local loop. On the Claude operator it goes down the
  turn's SDK input stream instead (below).
- The turn cap counts tool calls: after `max_turns` of them the turn is interrupted and what
  Codex last said stands. app-server has no cap of its own.
- `/think off` sends no reasoning effort and leaves the model's default, since Codex models
  always reason. `low`, `medium` and `high` pass through.
- `/context` measures against the window Codex reports for the model after the first turn.
- The tool list is fixed when a thread starts. A tool added later (a new MCP server, a skill)
  reaches Codex in new sessions, not in one that is already running.

Needs the `codex` CLI on `PATH` (or `EGIRL_CODEX_BIN`), version 0.172 or later.

#### Image generation (Codex)

Codex's built-in `image_gen` tool is switched off with the rest of the machine's Codex setup.
An instance can opt back in to it, and nothing else:

```toml
[operator]
provider = "codex"
image_generation = true
```

egirl then starts `codex app-server` with `features.image_generation=true` in place of
`false`; every other isolation switch stays as it is. Images count against the ChatGPT plan's
image allowance, not egirl's. The setting is read at startup, so a change needs a restart.

Codex writes each image to `$CODEX_HOME/generated_images/<thread id>/<item id>.png`
(`~/.codex/...`), where no channel can reach it. egirl copies it into the instance workspace
as `<workspace>/images/<item id>.png` and adds `![generated image](<that path>)` to the end of
the reply, unless the reply already shows it. Discord uploads it as an attachment, as it does
any workspace image a reply names; the terminal and the HTTP API show the path. The model is
told this in its instructions, and the next turn on the thread starts with a note naming the
saved paths, so it can refer to them. The copies in `$CODEX_HOME` are Codex's own and are left
where they are.

#### Image generation (Antigravity)

On an Antigravity operator (`[operator] provider = "antigravity"`), Antigravity's built-in
Gemini / Nano Banana `generate_image` tool can be enabled without a Gemini API key — using
Antigravity's own Google sign-in — in either of two ways:

```toml
[operator]
provider = "antigravity"
image_generation = true
```

Or by keeping a standard `[[image_gen.backends]]` entry with `provider = "gemini"` targeting
Google's default endpoint and leaving `GEMINI_API_KEY` unset. When no API key is present on an
Antigravity operator, egirl routes that Gemini backend through Antigravity's built-in
`generate_image` tool automatically instead of calling the REST API. Setting `GEMINI_API_KEY`
(or a custom `endpoint`), or running on any other operator, uses the Gemini REST API as usual.

Generated images are saved into `<workspace>/images/` and attached to the reply the same way as
Codex images, with the saved paths carried into the next turn on the session.

### `[channels.discord]`

Required only when running `discord` (or `serve`). The Discord token itself goes in `.env`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `allowed_channels` | string[] | `["dm"]` | Channel IDs where the bot responds. `"dm"` for direct messages, or numeric channel IDs |
| `allowed_users` | string[] | `[]` | User IDs allowed to interact. Empty = allow all |
| `dm_users` | string[] | unset | User IDs who may DM her (`"*"` = anyone). A DM must pass both this and `allowed_users`, so `allowed_users = ["*"]` with `dm_users = ["<id>"]` answers anyone in her channels but only that one person by DM. Also gates slash commands, button presses and answers to her asks in a DM. Unset: `allowed_users` decides DMs too |
| `owner_users` | string[] | `[]` | User IDs who may run commands a skill marks `permission: owner`. Not implied by `allowed_users` |
| `passive_channels` | string[] | `[]` | Channels where the bot lurks — reads but only responds when a batch evaluator decides it's relevant (or, with `wake_words` / `require_wake`, by the rules below) |
| `batch_window_ms` | number | `3000` | Debounce window for grouping consecutive messages before responding |
| `wake_words` | string[] | `[]` | Passive channels only: words that wake her without a mention. Set (or `require_wake = false`), deterministic rules replace the batch evaluator |
| `conversation_window_ms` | number | `120000` | Passive channels only: after she replies, follow-ups within this window need no wake word |
| `require_wake` | boolean | `true` | `false` makes every passive channel a **home channel**: she answers every message from an allowed user, no mention, no wake word, no evaluator |
| `attach_images_from` | string[] | `[]` | URL prefixes whose markdown images in a reply are uploaded as attachments (e.g. `["http://127.0.0.1:8300/images/"]` for an image server Discord cannot reach). Only these are fetched, since replies are model output; empty leaves images as links |
| `builtin_permission` | string | `"everyone"` | Who may run the built-in `/think`, `/status`, `/context` and `/settings`: `everyone`, `allowed` (the `allowed_users` list) or `owner` (`owner_users`). `/help` stays open. Set `owner` on a public server |
| `stream_replies` | boolean | `true` | Send the reply a paragraph at a time as she writes it, instead of all at once when the turn ends. Only the answer streams, never her reasoning. `false` keeps one reply per turn |
| `team_channels` | string[] | `[]` | **Team rooms**: channels shared with other agents' bots, and every thread under them. Other bots' messages are read there instead of dropped; she answers only an explicit @mention. Implicitly allowed (no need to repeat them in `allowed_channels`). See below |
| `max_bot_hops` | number | `6` | Team rooms only: after this many bot turns in a row since an allowed human last spoke, she stops answering other bots' mentions until a human speaks again |

**A home channel.** A channel that is hers to talk in, where every message from an allowed user
gets an answer without an @mention:

```toml
[channels.discord]
allowed_users = ["123456789012345678"]
passive_channels = ["987654321098765432"]
require_wake = false
```

Messages sent in a quick burst (within `batch_window_ms`) are answered as one turn. Bots and
users off `allowed_users` are still ignored. `require_wake` applies to every passive channel, so
keep a channel she should only lurk in on a separate instance or give it `wake_words` instead.
DMs need no mention either, as long as `"dm"` is in `allowed_channels` (the default).

**A team room.** A channel where several egirl instances, each its own bot in its own process,
work something out together while you watch. Give every instance the same room:

```toml
# Vera's egirl.toml; Pico's is the same with its own token and persona
[channels.discord]
allowed_users = ["111111111111111111"]   # Nina, the human
team_channels = ["222222222222222222"]   # #swarm-room
max_bot_hops = 6
```

Then "@Vera @Pico figure out X together" in #swarm-room (or a thread under it) starts both, and
they hand off by mentioning each other. In a team room:

- Every message, from a human or another bot, is context. When she answers, the turn starts with
  who is in the room (everyone who spoke or was mentioned recently, agents and humans apart) and
  their mention syntax (`Pico (<@id>)`), then what was said since her own last message, each line
  attributed (`[Pico]: ...`), read from the room's latest history. Mentions in those lines stay as
  `<@id>`, the same form she writes to hand off.
- **Multi-chunk bot bursts and no partial streaming.** When another bot mentions her, she waits
  briefly (2 s after the last chunk, capped at 15 s) before queuing her turn, then reads the
  room's latest tail and stitches that bot's contiguous follow-up chunks into one intact message —
  and includes anything posted by others while she waited. Replies in a team room are held until
  the turn finishes rather than streamed paragraph by paragraph, so chunk 1 never wakes another
  bot before the rest of the reply lands.
- She answers only an explicit `<@id>` mention of her, from an allowed human or another bot. A
  reply to her message, @everyone, @here or a role mention is not one, and neither is a line to
  the room at large, so not every bot answers every message. When a message mentions several
  agents (or another agent already replied before her turn starts), she may react (e.g. 👀) and
  end with no text instead of piling on, even if the message contains a `?`. Not mentioning
  anyone ends the exchange. Her own messages are never answered; bot messages outside team rooms
  are still ignored.
- Commands (`/status`, ...) and answers to a pending ask still come only from allowed humans,
  and in a team room a command needs the mention too.
- **Hop limit.** Before answering a bot she counts bot turns (a run of messages from one bot,
  so a reply streamed in several paragraphs is one) back to the last message from an allowed
  human. At `max_bot_hops` she stops answering bots, logs it, and posts one
  `-# hop limit reached ... waiting for a human` note (once per room until a human speaks). Any
  message from an allowed human resets it. The count comes from the channel's history, so it holds
  across restarts and between processes.
- Any bot that can post in the room can address her, so keep team rooms private to your own bots.

On the Discord side, each bot needs the **Message Content** privileged intent turned on in the
developer portal, and View Channel, Send Messages and Read Message History in the room (Create
Public Threads and Send Messages in Threads for threads). Without Message Content a bot reads every
message that does not mention it as empty, so it loses the room's context. Bot replies ping only the users they name: never @everyone, @here or a
role, on any channel.

**How a conversation flows.** On Discord:

- A message from an allowed user while she is working on a reply in the same conversation is
  handed to that turn (she sees it at her next step) and marked 👂. If the reply is already
  written, it is queued as the next turn as before. Commands and answers to a pending ask still
  come first. This works on every operator: local, Codex and Claude.
- The reply goes out as she writes it, a paragraph at a time (`stream_replies`, on by
  default). A paragraph is sent once the next one has started; one shorter than about 60
  characters (a lone heading, "Sure.") waits to go out with the next, and a fenced code block is
  held until its closing fence. What she writes before calling a tool ("let me check the
  repo…") is sent when the call starts. The last paragraph is sent when the turn ends, with the
  Show work button; nothing already sent is sent again. Only the answer is streamed, never her
  reasoning. If the operator streams nothing, the whole reply is sent at the end as before.
  While `/tools` or `/think` output is on for the conversation, the reply is not streamed, so
  that output still comes first.
- Tool-call lines are off in the reply by default (`/tools on` brings them back per
  conversation). Instead, once a turn has run for about 4 seconds or used a tool, one status
  message ("working… running a shell command · 3 steps · 0:42") is posted and edited in place,
  then deleted when the reply lands. While she is writing a tool call's arguments (a large
  `write_file` can be minutes of this) it says which file and how much so far ("working…
  writing src/foo.ts · 12.3 KB · 0:42"), still at most one edit every 2 seconds. If it cannot
  be deleted it is left as a short footer. With
  streaming, a streamed paragraph takes the status message down, and the next tool call posts a
  fresh one below the paragraphs, so the status always sits under the latest text. Between tool
  calls, while she is only writing, there is no status message (and so no Stop button).
- The system prompt says she is in a Discord chat and should write like one, and long replies
  are split at paragraph breaks.
- Images attached to a message (PNG, JPEG, GIF, WebP) go to the model with it, as `images` on
  POST /chat do: up to 4 per turn, 10 MB each; other attachments are ignored. A message that is
  only images counts as "(see attached image)" and follows the same rules as text (a mention
  where one is needed, wake words in a passive channel). A burst coalesced into one turn carries
  the images of all its messages. An image left out (over the cap, too large, failed download) is
  named in the turn text, so she can say so. When the local endpoint reports no vision, nothing
  is downloaded and the turn says "[The user attached N image(s), but this model can't view
  images.]". An image sent while she is mid-turn is not handed to that turn: its text is, with a
  note asking to send the image again after the turn. A reply to a pending ask is still its text.

**Buttons, files and posts.** What Discord shows beyond text (other transports keep plain text):

- **Stop.** The status message has a ⏹️ Stop button. It stops the running turn, as Esc does in
  the terminal, and the status message stays as "⏹️ Stopped by <name>" instead of being deleted.
  Whatever she had not yet written is not posted.
- **Show work.** A reply to a turn that used tools carries a Show work button on its last
  message. It answers the person who pressed it, privately, with that turn's tool calls (the
  same lines `/tools on` puts in front of a reply). The last 20 turns per conversation are kept,
  in memory; an older button, or one from before a restart, says it is too old to show.
- **Approvals.** A gated permission request sent here (`[permission_supervisor.escalation] to =
  "discord:<channelId>"`) is a question with Allow and Deny buttons, edited to say who answered
  once it is settled. Typing yes or no still works. See
  [Who answers where](permissions.md#who-answers-where).
- **Code as files.** A fenced code block longer than 40 lines (or 1500 characters), and any
  `diff`/`patch` block or unified diff, is sent as a file attachment (`changes.diff`,
  `snippet.<lang>`, `snippet.txt`) and replaced in the text with a one-line reference
  ("📎 `snippet.ts` · 120 lines"). Shorter blocks stay inline.
- **Task and heartbeat posts** are plain messages: the task name in bold, then the result
  (`report` messages likewise, led by "Report from <name>"). A card that carries fields would
  still be an embed; none of egirl's own posts do today.

Only users in `allowed_users` or `owner_users` can press a button; anyone else gets a private
"not yours". Stop and Show work are on replies to messages, not on slash commands.

### `[channels.claude_code]`

Settings for the Claude Code bridge channel (`claude-code` / `cc` command). This is distinct from the `code_agent` tool.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `permission_mode` | string | `"bypassPermissions"` | How Claude Code handles tool permissions. See values below |
| `model` | string | (none) | Override the Claude model (e.g. `"sonnet"`, `"opus"`, `"haiku"`) |
| `working_dir` | string | workspace path | Working directory for Claude Code operations |
| `max_turns` | number | (none) | Maximum agentic turns before stopping |

**Permission modes:**
- `"default"` — Claude Code asks permission on each tool use; local model answers
- `"acceptEdits"` — Auto-approve file edits, ask about everything else
- `"bypassPermissions"` — Skip all permission prompts (trust Claude Code)
- `"plan"` — Claude Code creates a plan before executing
- `"auto"` — Claude Code's own classifier approves or denies each call; only the calls it cannot decide reach the permission supervisor (or you). Needs a Claude account where auto mode is available; otherwise Claude Code falls back to `"default"`

### `[channels.code_agent]`

Settings for the `code_agent` tool. If omitted, egirl falls back to `[channels.claude_code]`; that fallback is deprecated (see [Deprecated keys](#deprecated-keys)).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `provider` | string | `"claude"` | Code agent backend: `"claude"`, `"codex"`, `"opencode"`, `"acp"` (any Agent Client Protocol agent; see [acp.md](acp.md)), or `"antigravity"` (Google Antigravity; see [acp.md](acp.md#antigravity)) |
| `permission_mode` | string | `"bypassPermissions"` | Agent permission mode. For Codex, non-bypass modes use the interactive CLI with a workspace-write sandbox and local-model prompt decisions. For OpenCode, non-bypass modes route each permission request through the local model supervisor |
| `model` | string | (none) | Override the selected backend model |
| `timeout_ms` | number | `1800000` | Per-delegation deadline (30 minutes). On timeout the tool returns a report and a session to resume; see [When the code agent times out](code-agent.md#when-the-code-agent-times-out) |
| `idle_timeout_ms` | number | `600000` | Stop a delegation that has gone quiet: no action or message from the agent for this long (10 minutes). `0` turns it off. Same report as `timeout_ms`, saying it stalled |
| `working_dir` | string | workspace path | Working directory for code agent operations |
| `max_turns` | number | (none) | Maximum Claude Code turns before stopping. Ignored by Codex, OpenCode and ACP |
| `acp_command` | string[] | (none) | Required for `provider = "acp"`: the ACP agent's command line, e.g. `["gemini", "--acp"]`, `["npx", "-y", "@agentclientprotocol/claude-agent-acp"]`, `["npx", "-y", "@agentclientprotocol/codex-acp"]`, `["opencode", "acp"]`. See [acp.md](acp.md) |
| `antigravity_path` | string | (none) | Required for `provider = "antigravity"`: path to the `agy_acp_server.par` (`.exe` on Windows) unpacked from Google's release. See [acp.md](acp.md#antigravity) |
| `antigravity_home` | string | `~/.egirl/antigravity` | Where the Antigravity server keeps its Google sign-in (its `GEMINI_HOME`) |

**Migration note:** a Claude-only config with only `[channels.claude_code]` still works through 1.x, with a deprecation warning (see [Deprecated keys](#deprecated-keys)). To migrate, add `[channels.code_agent] provider = "claude"` and copy any shared `permission_mode`, `model`, or `working_dir` values. To use Codex or OpenCode instead, set `provider = "codex"` or `provider = "opencode"`; `[channels.claude_code]` still only controls the direct `claude-code` / `cc` bridge command.

### Multi-Instance Config

Optional `[profiles]`, `[personas]`, and `[instances]` sections let one TOML file define many egirl deployments.

- **Profiles** hold runtime/backend settings such as local model endpoints and code-agent backend.
- **Personas** hold identity/workspace settings such as theme and workspace path.
- **Instances** marry one profile to one persona and can override any nested config.

Profiles, personas, and instances use the **same nested keys as the top-level config** — there is no separate flat syntax. Unknown keys are rejected at load time, so typos surface immediately. If a persona omits `workspace`, it defaults to `<workspace_root>/personas/<name>`.

Run a named instance with `--instance`:

```bash
bun run start --instance kira-local cli
bun run start --instance ops-big doctor
```

Example:

```toml
[defaults]
workspace_root = "~/.egirl"
profile = "local-codex"
persona = "kira"

[profiles.local-codex.local]
endpoint = "http://localhost:8080"
model = "qwen3-vl-32b"

[profiles.local-codex.channels.code_agent]
provider = "codex"
permission_mode = "default"

[profiles.big-box.local]
endpoint = "http://192.168.8.218:8080"
model = "qwen3-72b"

[profiles.big-box.channels.code_agent]
provider = "codex"
permission_mode = "default"

[personas.kira]
theme = "egirl"
# workspace defaults to ~/.egirl/personas/kira

[personas.ops]
theme = "midnight"

[instances.kira-local]
profile = "local-codex"
persona = "kira"

[instances.ops-big]
profile = "big-box"
persona = "ops"

[instances.ops-big.channels.api]
port = 3001
```

The existing top-level config remains valid and acts as the base. Resolution order is top-level config, selected profile, selected persona, then selected instance.

#### Config fragments (`egirl.d/`)

Any `*.toml` in an `egirl.d/` directory beside `egirl.toml` is merged over the main config, in filename order. Fragments are deep-merged, so two fragments adding different instances both land, and a fragment overriding one key of a profile leaves the rest of it alone.

```
egirl.toml          # shared base: safety, tools, skills, MCP servers
egirl.d/zero.toml   # one instance
egirl.d/ops.toml    # another
```

This is where per-machine instance config belongs. `egirl.toml` is tracked in git, so live endpoints and instance layout appended to it show up as a permanent working-tree diff and are one `git add -A` from being committed; `egirl.d/` is gitignored.

A fragment that fails to parse stops startup rather than being skipped — a skipped fragment means an instance silently missing, or running on the base config's defaults, which is worse than not starting because it looks like it worked.

#### Per-instance secrets (`.env.<instance>`)

`.env.zero` beside `.env` is loaded when `--instance zero` is selected, and **overrides** `.env`.

```
.env          # DISCORD_TOKEN, shared defaults
.env.zero     # WALD_TOKEN scoped to this instance
```

Without this every instance presents the same identity to every service it reaches — two operators pointing at the same Wald send the same bearer token, so neither the registry nor its audit log can tell them apart.

Precedence is most-specific-wins, and that includes variables already in the environment: Bun loads `.env` into `process.env` before egirl runs, so a loader that declined to overwrite would silently do nothing for exactly the keys the instance file exists to override. The tradeoff is that a variable exported in your shell also loses to the instance file.

Parsing is deliberately minimal — comments, `export` prefixes, and quoted values, but no interpolation. The file holds tokens, and a parser that reinterprets a `$` or `#` inside one corrupts the secret.

#### Scaffolding an instance

`new` writes the persona files, writes an `egirl.d/<name>.toml` fragment, and picks an API port that is neither claimed elsewhere in the config nor currently bound:

```bash
bun run start new zero --profile big-box --theme neon      # reuse an existing profile
bun run start new zero --endpoint http://10.0.0.5:8214 \
                       --model qwen3.8-27b                 # define a profile too
```

It refuses rather than overwrites: an existing instance name (in the base config *or* any fragment), an existing persona workspace, or an unknown profile all stop it before anything is written. Pass `--port` to override the automatic choice.

The generated `IDENTITY.md`, `SOUL.md`, and `AGENTS.md` are neutral starting points rather than a copy of the default persona — fill in `SOUL.md` before first run, since that file does most of the work in shaping behaviour.

#### Running an instance as a service

`services/systemd/egirl@.service` is a templated user unit, one instance per unit:

```bash
mkdir -p ~/.config/systemd/user
cp services/systemd/egirl@.service ~/.config/systemd/user/
# edit WorkingDirectory and ExecStart to match your checkout
systemctl --user daemon-reload
systemctl --user enable --now egirl@zero
journalctl --user -u egirl@zero -f
```

Run `loginctl enable-linger $USER` once if instances should start at boot rather than at first login.

**Restart on exit 0.** A [drain](api.md#get-drain-post-drain-delete-drain) updates an instance by
having each process exit 0 once it is idle, for its supervisor to start it again on the new code.
That needs a supervisor that restarts a clean exit: the unit template sets `Restart=always` (a unit
copied from an older template with `Restart=on-failure` stays down after a drain: change it and
`daemon-reload`). Under launchd, `KeepAlive` must be `true`, not `{ SuccessfulExit = false; }`.

Logs go to stderr (`-v` adds debug lines, `-q` keeps only errors). A line that repeats is collapsed so a
long-running instance's log stays readable: an info, warn or error line identical to one logged
less than its repeat window ago (2 h for info, 30 min for warn and error) is counted, not printed.
While it keeps happening you get a summary every 6 h for info, so a 30-minute heartbeat is one
line per 6 h, and every 15 min for warn and error, so a persistent failure stays visible:

```
[12:26:04.722] WARN  [mailbox] read_inbox failed: ... "Session not found"
[12:42:05.474] WARN  [mailbox] read_inbox failed: ... "Session not found" still happening: ×8 since 12:28:04 (last 12:42:05)
```

The leftover count is written as `… ×N more since … (last …)` when the same category logs a
different line, when the line goes quiet for a whole repeat window, or when the process exits. A
line that recurs less often than its repeat window prints as itself every time. Lines that carry data (an
error, a payload) and debug lines are never collapsed. Summaries are always new lines, never an
in-place rewrite, so the output is the same in a terminal, a log file and journald. Set
`EGIRL_LOG_COLLAPSE=0` to print every line.

`doctor` checks the whole dependency graph — operator endpoint, what it is actually serving, auxiliary model, embeddings, MCP servers, and API port — so `--instance zero doctor` is worth running before enabling the unit. Every dependency is probed, even when the operator endpoint is down.

### `[channels.xmpp]`

Required only when running `xmpp` (or `serve` with XMPP configured). XMPP credentials (`XMPP_USERNAME`, `XMPP_PASSWORD`) go in `.env`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `service` | string | `xmpp://localhost:5222` | XMPP server URI. Use `xmpps://` for direct TLS |
| `domain` | string | (derived from service) | XMPP domain (e.g. `example.com`) |
| `resource` | string | `egirl` | XMPP resource identifier |
| `allowed_jids` | string[] | `[]` | Bare JIDs allowed to message. Empty = allow all |

### `[channels.telegram]`

Required only when running `telegram` (or `serve` with Telegram configured). Create a bot with [@BotFather](https://t.me/BotFather) and put its token in `.env` as `TELEGRAM_BOT_TOKEN`. egirl long-polls the Bot API, so no webhook or public endpoint is needed.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `allowed_users` | string[] | `[]` | Numeric Telegram user IDs or `@usernames` allowed to message. Empty = allow all (anyone who finds the bot) |

Outbound targets (`report.to`, task notifications) use the chat ID: `telegram:123456789`. A DM chat ID equals the user's ID, so listing your numeric ID in `allowed_users` lets background tasks reach you before you've messaged the bot; otherwise `self` resolves to whoever messaged it last.
### `[channels.matrix]`

Required only when running `matrix` (or `serve` with Matrix configured). Auth goes in `.env`: either `MATRIX_ACCESS_TOKEN` for a pre-provisioned bot token, or `MATRIX_USERNAME` + `MATRIX_PASSWORD` for password login (egirl logs the device out again on shutdown). Talks to the homeserver over plain HTTPS with no SDK. **Unencrypted rooms only** — the bot cannot read or send in end-to-end encrypted rooms, so create the DM room with encryption off.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `homeserver` | string | `https://matrix.org` | Homeserver base URL (client-server API) |
| `allowed_users` | string[] | `[]` | MXIDs (`@you:example.com`) allowed to message. Empty = allow all |
| `allowed_rooms` | string[] | `[]` | Room IDs (`!abc:example.com`) the bot answers in. Empty = any room it is in. The first entry is where `self`-targeted task notifications go |
| `auto_join` | boolean | `true` | Accept room invites from allowed users |

Use `report.to = "matrix:!roomid:example.com"` to make a Matrix room the supervisor channel.

### `[channels.api]`

Required only when running `api`; without it `egirl api` exits with an error. `serve` does not
start the API.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `host` | string | `127.0.0.1` | Bind address. Use `0.0.0.0` to listen on all interfaces (requires `EGIRL_API_TOKEN`) |
| `port` | number | `3000` | Port for the HTTP API server |
| `max_sessions` | number | unset | Most sessions held in memory; least recently used idle ones are dropped past it and rebuilt from the store on return. See [public-instance.md](public-instance.md) |
| `expose_progress` | boolean | `false` | Stream the run behind `/v1/chat/completions` as `reasoning_content`: thinking, the text written before each tool call, and the call. Off, a client sees only the answer, like any other model. Content is the answer either way |
| `openai_extract` | boolean | `false` | Let `/v1/chat/completions` turns write memories (auto-extraction, compaction flush). Off by default: those chats come through someone else's frontend. Recall and her explicit memory tools work either way |
| `cors_origins` | string[] | `[]` | Browser origins allowed to call the API from another origin, such as a PWA on its own host: `["https://rundel.example.org", "http://localhost:5173"]`. Each must be an exact origin, `scheme://host[:port]`, with no path, trailing slash or wildcard; `*` is refused, because any site a visitor opened could then use a token their browser holds. A malformed entry stops startup with an error. Empty sends no CORS headers. See [api.md](api.md#cors) and [remote-access.md](remote-access.md) |

See [api.md](api.md) for the routes, the web console and what 1.0 keeps stable.

#### Web Push

`egirl api` creates a VAPID key pair on first start and keeps it, with the browser
subscriptions, in `push.db` in the workspace. Turn notifications on from the web console. One
notification is sent per new wait on you: a `report` ask, a code agent's permission request,
or a task parking for input (the entries of [`GET /asks`](api.md#get-asks-post-asksidreply-post-asksiddismiss)).
Browsers allow push only on `https://` or `localhost`, so a LAN console needs a TLS proxy in
front of it. Deleting `push.db` drops every subscription.

A notification carries a small payload, encrypted to the subscribing browser: the kind of wait,
its ask and session ids, the instance and a title. It still travels through the browser
vendor's push service (Apple, Google, Mozilla), so the text of what is asked stays out unless
you turn it on:

```toml
[push]
include_text = true
```

Push works with no config: `egirl api` creates a VAPID key pair on first start and keeps it in
`push.db`. That pair is the instance's own, and a browser binds each subscription to one VAPID
public key, so with several instances an app like Rundel would need one subscription per
instance.

**Use one shared key pair per user.** Run `egirl push keygen` once and paste the same pair into
every instance (see [`[push]`](#push)). Each instance then serves the same key at `GET /push/key`
and signs with it, and one subscription can be registered with each of them.

**Rolling the pair.** Run `egirl push keygen` again, put the new pair in every instance, and
restart their `egirl api`. Every subscription is recorded with the key it was made with. At
startup an instance removes the ones made with any other key, since push services reject them,
and logs one warning with the count:

```
WARN [push] VAPID key changed: 3 push subscription(s) were made with a different key than the [push] key in config (BOx1c2…) and can no longer be delivered. Removed them; each device must turn notifications on again in the console.
```

Each device then has to subscribe again (turn notifications off and on in the console, or let
the PWA re-fetch `/push/key`). The same happens when you first add `[push]` to an instance that
already had subscriptions, and when you remove it again (the instance goes back to its stored
pair).

### `[switchboard]`

`egirl switchboard`: one Discord bot speaking for many agents. The fields, the Discord setup and
the relay token each agent needs are in [switchboard.md](switchboard.md#config).

### `[push]`

Optional. A VAPID key pair shared by all your instances, so one browser push subscription can
receive from every one of them (unset, each instance uses its own stored pair, as above), and
whether notifications carry the text of what is asked.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `vapid_public_key` | string | unset | Base64url P-256 public key (65-byte uncompressed point), as printed by `egirl push keygen`. This is what `GET /push/key` serves |
| `vapid_private_key_file` | string | unset | Path to a file holding the base64url PKCS8 private key. `~` and `{workspace}` expand |
| `vapid_private_key` | string | unset | The private key inline. Prefer `EGIRL_VAPID_PRIVATE_KEY` in `.env` |
| `subject` | string | `mailto:egirl@<instance>` | Contact the Web Push spec requires on every push: a `mailto:` address or an `https://` URL. Push services use it to reach whoever runs the sender |
| `include_text` | boolean | `false` | Put the question, or the command a code agent wants to run and its reason, in the notification body (up to 180 characters). Off, the body is a generic line ("A code agent is waiting for you to allow or deny.") |

The private key is read from `EGIRL_VAPID_PRIVATE_KEY` first, then `vapid_private_key_file`, then
`vapid_private_key`. It is never logged. Setting a public key without a private key (or the
reverse), a private key that is not P-256, or a public key that does not belong to the private
key fails at config load, naming the setting and not the value.

```
$ egirl push keygen
# .env (or .env.<instance>): the private key, kept out of egirl.toml
EGIRL_VAPID_PRIVATE_KEY=MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg...

# egirl.toml
[push]
vapid_public_key = "BOx1c2..."
subject = "mailto:you@example.com"  # a contact push services can reach
```

With several instances in one `egirl.toml`, the top-level `[push]` applies to all of them, and a
shared `.env` gives them all the private key.

### `[pairing]`

Optional. Shapes what `egirl pair` prints; pairing works without it. See
[api.md](api.md#pairing-a-device) for the flow.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `link` | string | unset | Template for the link a device opens. `{url}` and `{code}` are replaced, URL-encoded. Unset, `egirl pair` prints the URL and the code separately |
| `url` | string | `http://<host>:<port>` from `[channels.api]` | The API address a device should use: set it behind a reverse proxy or when `host` is `0.0.0.0`. A trailing `/` is dropped |

```toml
[pairing]
link = "https://rundel.example/pair#url={url}&code={code}"
url = "https://egirl.example.net"
```

With `link` set and `qrencode` on `PATH`, `egirl pair` also prints the link as a terminal QR code.

Paired devices and their hashed tokens live in `devices.db` in the workspace. **Pairing the first
device turns API auth on for good**, even with no `EGIRL_API_TOKEN`; without one, only an `--scope admin`
device then has admin access over HTTP. Set `EGIRL_API_TOKEN` in `.env` to keep it
([api.md](api.md#auth)).

### `[conversation]`

Optional. Controls conversation persistence, compaction, and the turn cap for chat runs.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Persist conversations to SQLite |
| `max_age_days` | number | `30` | Drop messages older than this during startup compaction |
| `max_messages` | number | `1000` | Cap messages per session |
| `compact_on_startup` | bool | `true` | Run compaction when egirl starts |
| `context_compaction` | bool | `true` | Summarize interior messages when context fills instead of dropping |
| `context_rollover` | bool | `false` | When context fills, roll over to a fresh window seeded with a mechanical handoff record (operator inputs, pending tool results) instead of summarizing. Adds the `new_context` and `context_remaining` tools. Unbounded task runs use it regardless. |
| `max_turns` | number | `40` | Turn cap for a run that sets none of its own: `POST /chat` (a request's `max_turns` overrides it), the chat channels (Discord, XMPP, Telegram, Matrix), and `/v1/chat/completions`. Tasks use their own `max_turns`; the interactive CLI uses its session setting. A tenth of the cap before it (at least 3 steps; none under a cap of 6) the run is handed a checklist: finish what is half-written, commit, update the notes, and say what is checked and what is not. Claude and Codex instances get it on a tool result. When the cap ends a run, the reply says it ran out of steps and `/chat` returns `turn_limit_reached: true` |
| `turn_timestamps` | bool | `true` | Put the time each message arrived in front of it, in the machine's timezone (`[Fri 2026-12-04 21:42 EST] ...`), on every operator (local, Claude, Codex) and every way in (chat channels, the API, tasks, mid-run messages). Stored with the message, so later turns show how long ago each one came in. The system prompt keeps only the date, so its prompt cache still hits. `GET /sessions/:id` returns messages without the stamp |

### `[recovery]`

Optional. Retry budgets for the agent loop's recovery rules (see `src/agent/recovery.ts`).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `continuation_retries` | number | `3` | Continuations requested for a truncated (`finish_reason: length`) response |
| `nudge_retries` | number | `3` | Cap on each recovery nudge (stranded tool call, empty response after tools) |
| `empty_retries` | number | `2` | Silent retries for an empty response with no tools in play |

### `[memory]`

Optional. Tunes the memory system. Memory is on by default; `[local.embeddings]` adds matching by meaning to its keyword search. Like any other key it can be set per profile, persona or instance (`[profiles.<name>.memory]`).

`enabled = false` turns the whole system off, for an instance that must not carry anything from one conversation to the next (a bot serving several people, where one shared store would hand one person's facts to another). With it off:

- No store is opened: no `memory.db` or `working-memory.db`, no embeddings client, and `[local.embeddings]` is neither preflighted nor probed at startup. Startup logs `Memory: off ([memory] enabled = false)`.
- No proactive retrieval and no auto-extraction, whatever `proactive_retrieval` and `auto_extract` say, and no pre-compaction or rollover flush to memory. Compaction summaries still run; they belong to the conversation, not to memory.
- No memory tools, whatever `[tools] memory` says: neither the `memory_*` tools nor `working_memory` (it hangs off the same switch), and no stubs in their place. Background tasks and the post-run self-review are not told to use them.
- `GET /info` reports `memory: false`, `embeddings: null` and no `memory` in `api.features`; `/memory` answers `503 memory disabled`; `egirl memory reembed` refuses with a message.
- A `MEMORY.md` already in the workspace is still loaded into the prompt like `SOUL.md`: it is the principal's file. Nothing can write to it with memory off; empty it if it should not be read.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Master switch for the memory system (see above). `false` overrides every key below and `[tools] memory` |
| `proactive_retrieval` | bool | `true` | Inject relevant memories into context before each turn |
| `score_threshold` | number | `0.35` | Minimum composite score (`0–1`, blending match quality with recency, importance, access count, and confidence) to inject a memory. Env override: `EGIRL_MEMORY_SCORE_THRESHOLD` |
| `min_match_quality` | number | `0.25` | Minimum raw FTS+vector match quality (`0–1`, before recency/access blending) to inject a memory — stops unrelated recent or frequently-seen memories from clearing `score_threshold` on high-baseline embedding models (e.g. set `0.38` for `qwen3-vl`). Env override: `EGIRL_MEMORY_MIN_MATCH_QUALITY` |
| `max_results` | number | `5` | Maximum memories injected per turn |
| `max_tokens_budget` | number | `2000` | Token budget for injected memories |
| `auto_extract` | bool | `true` | After each turn, scan for notable facts and store them |
| `extraction_min_messages` | number | `2` | Minimum messages before auto-extraction runs |
| `extraction_max_per_turn` | number | `5` | Maximum memories extracted per turn |

### `[safety]`

Master switch and per-feature toggles for the safety layer. See [safety.md](safety.md) for the full guide.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Master switch for all safety features |
| `notify_user` | bool | `true` | Append security events (egress blocks, injected instructions found in tool output) to the reply |

#### `[safety.egress]`

Blocks tool calls that would send the operator's identity or secrets off the machine (URLs, search queries,
request headers and bodies, form fields, published issue/PR text). See [safety.md](safety.md#egress-guard).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Turn the egress guard on |
| `protect` | string[] | `[]` | The operator's identifiers: emails, full names, handles |
| `secrets_from_env` | bool | `true` | Also protect values of env vars named like `*_API_KEY`, `*_TOKEN`, `*SECRET*`, `*PASSWORD*` |
| `block_from_header` | bool | `true` | Block a model-written `From:` header naming an email |

#### `[safety.command_filter]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Block dangerous shell commands |
| `mode` | `"block"` \| `"allow"` | `"block"` | `block`: blocklist + built-in dangerous patterns. `allow`: allowlist — only permitted commands run |
| `blocked_patterns` | string[] | `[]` | Additional regex patterns appended to the built-in blocklist |
| `extra_allowed` | string[] | `[]` | In `allow` mode, commands permitted in addition to the built-in safe list |

#### `[safety.path_sandbox]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Restrict file operations to allowed directories |
| `allowed_paths` | string[] | `[]` | Directories file ops are restricted to. Supports `{workspace}` and `~` |

#### `[safety.sensitive_files]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Block access to sensitive files (`.env`, SSH keys, credentials) |
| `patterns` | string[] | `[]` | Additional regex patterns appended to the built-in list |

#### `[safety.audit_log]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Log every tool call (including blocked ones) to JSONL |
| `path` | string | — | Path to the audit log file. Supports `{workspace}` |

#### `[safety.permission_rules]`

Pattern-based allow/deny rules that match on `tool_name(argument_pattern)`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `allow` | string[] | `[]` | Patterns to auto-allow (e.g. `"execute_command(bun test*)"`) |
| `deny` | string[] | `[]` | Patterns to always deny |

### `[github]`

Optional. Configures defaults for the GitHub tools. `GITHUB_TOKEN` must be set in `.env`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `default_owner` | string | (auto-detected from git remote) | Default repository owner |
| `default_repo` | string | (auto-detected from git remote) | Default repository name |

### `[searxng]`

Optional. Powers the `web_search` tool.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `url` | string | — | URL of a SearxNG instance |

`SEARXNG_API_KEY` may be set in `.env` if your instance requires it.

### `[run_code]`

Optional. Configures the sandboxed interpreter behind `[tools] run_code`.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `languages` | string[] | `["python"]` | Languages offered (`python`, `hemlock`), from the table in `src/tools/builtin/run-code/languages.ts`; the first is the default |
| `timeout_ms` | number | `10000` | Wall-clock limit per program |
| `memory_mb` | number | `512` | Address-space limit per program |
| `binaries` | table | `{}` | Interpreter path per language, e.g. `{ python = "/usr/bin/python3" }`; otherwise found on `PATH` |

### `[tasks]`

Optional. Configures the [background task framework](background-tasks.md).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Enable background task system |
| `tick_interval_ms` | number | `30000` | How often to check for due scheduled tasks (ms) |
| `max_active_tasks` | number | `20` | Maximum active tasks at once |
| `max_pending_at` | number | `50` | Most one-shot `at` tasks (wake-ups and reminders) pending at once |
| `max_concurrent_tasks` | number | `1` | Tasks running simultaneously |
| `task_timeout_ms` | number | `1800000` | Maximum duration per task run (30 min default, matching `code_agent`'s) |
| `extensions` | bool | `true` | Offer `request_extension` to bounded task runs; the runner grants it only on evidence of progress (see [background tasks](background-tasks.md#deadlines-resume-extension-clean-stop)) |
| `max_extensions` | number | `2` | Most extensions one run can be granted |
| `max_extension_ratio` | number | `1.0` | Total extension per run is capped at `task_timeout_ms` × this |
| `discovery_enabled` | bool | `true` | Agent looks for useful work during idle time |
| `discovery_interval_ms` | number | `7200000` | Time between discovery runs (2 h default) |
| `idle_threshold_ms` | number | `600000` | Idle time before discovery kicks in (10 min default) |

#### `[tasks.heartbeat]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `true` | Enable periodic heartbeat task |
| `schedule` | string | `"*/30 * * * *"` | Cron expression for heartbeat frequency |
| `business_hours` | string | (none) | Restrict heartbeat to hours, e.g. `"9-17 Mon-Fri"` |

### `[transcript]`

Ignored since 1.0.0. Runs are journaled in the trace store — see `[tracing]`. See
[Deprecated keys](#deprecated-keys).

### `[permission_supervisor]`

Controls how egirl answers code-agent permission, trust, and clarification prompts. The shared supervisor is currently used by the Codex, OpenCode and ACP `code_agent` backends. The direct Claude Code bridge has its own local-model supervisor; Claude through `code_agent` still follows Claude Agent SDK permission behavior.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `mode` | `"bypass"` \| `"supervised"` \| `"rules_only"` \| `"ask_user"` | `"supervised"` | Decision mode. `supervised` applies rules and the read-only tier, then asks the local model to judge risk; `rules_only` skips model decisions; `ask_user` always requires user approval |
| `default_action` | `"allow"` \| `"deny"` \| `"ask_user"` | `"allow"` | Fallback when no rule/model decision applies. `ask_user` stops the run and the operator decides (it is not gated) |
| `think_before_deciding` | bool | `true` | Tells the local model to reason about risk before returning strict JSON |
| `min_confidence` | number | `0.65` | Confidence threshold used when `ask_user_below_confidence` is enabled |
| `ask_user_below_confidence` | bool | `false` | Escalate low-confidence model decisions: the run stops and the operator decides |
| `read_only_tier` | bool | `true` | Allow read-only tools and commands (`Read`, `Grep`, `git diff`, `ls`, `cat`, ...) on non-secret paths inside the working directory without asking the model, in `supervised` and `rules_only`. Tests and package scripts are not in the tier; they go to the judge. `policy.deny` and `policy.ask_user` still win. See [permissions.md](permissions.md#read-only-tier) |
| `memory_recall` | bool | `false` | Recall relevant project/preference memories before model decisions. Off by default: recalled memories made the judge enforce procedure instead of risk |
| `memory_write` | bool | `false` | Store compact decision traces in memory |

#### `[permission_supervisor.policy]`

Policy lists are simple substring/wildcard patterns matched against backend, prompt text, tool name, working directory, recent context, and tool input.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `allow` | string[] | `[]` | Auto-allow matching requests |
| `deny` | string[] | `[]` | Auto-deny matching requests |
| `ask_user` | string[] | `[]` | Gate matching requests: only a human may approve them (see `escalation`) |

Example:

```toml
[permission_supervisor]
mode = "supervised"
default_action = "allow"
think_before_deciding = true
ask_user_below_confidence = true
min_confidence = 0.75
read_only_tier = true
memory_recall = false
memory_write = false

[permission_supervisor.policy]
allow = ["git status", "bun test"]
deny = ["rm -rf", ".env"]
ask_user = ["git push", "curl"]
```

#### `[permission_supervisor.escalation]`

What happens to a gated request: one matching `policy.ask_user`, or any request in `mode = "ask_user"`. Only a human may approve those. The judge's own `ask_user` is not gated: it stops the run and the operator decides, approving with `code_agent`'s `approve` param on resume ([permissions.md](permissions.md#who-approves-what)).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `timeout_ms` | number | `600000` | How long a gated request waits for a human. The code agent's own timeouts are paused meanwhile |
| `on_unanswered` | `"continue"` \| `"halt"` | `"continue"` | Unanswered, or no human to ask: `continue` denies the request and the agent carries on without it; `halt` stops the run and returns a resumable result that only the user can approve |
| `to` | string | `report.to`, when it is a chat channel | The human who answers gated requests on chat: `"<channel>:<target>"` (`discord:<channelId>`, `xmpp:<jid>`, `telegram:<chatId>`, `matrix:<roomId>`). Never a peer: `peer:<name>` is refused at load with a warning (only a human may approve a gated request), and a peer `report.to` is no default. Anyone on the channel's allow list who is in that room can answer; see [Who answers where](permissions.md#who-answers-where) |

Under `egirl api` a gated request waits in [`GET /asks`](api.md#get-asks-post-asksidreply-post-asksiddismiss) as kind `permission` (and sends a push) for `timeout_ms`; `allow` or `deny` through `POST /asks/:id/reply` lets it run or refuses it. Under `egirl serve` it goes to `to`, and under the interactive CLI to the terminal (and to `to` when that is Matrix); see [Who answers where](permissions.md#who-answers-where). With nobody to ask, `on_unanswered` applies at once.

### `[tools]`

Enable / disable tool groups.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `files` | bool | `true` | `read_file`, `write_file`, `edit_file`, `glob_files` |
| `exec` | bool | `true` | `execute_command` |
| `calculate` | bool | `true` | `calculate` — exact arithmetic, no I/O; safe on a [public instance](public-instance.md) |
| `run_code` | bool | `false` | `run_code` — a short program in a sandbox (requires `bwrap`, Linux); see `[run_code]` |
| `process` | bool | `false` | `process_*` — long-running background processes, and `process_wait` |
| `git` | bool | `true` | `git_*` |
| `memory` | bool | `true` | `memory_*` |
| `browser` | bool | `false` | `browser_*` (requires `bunx playwright install`) |
| `github` | bool | `false` | `gh_*` (requires `GITHUB_TOKEN`) |
| `tasks` | bool | `false` | `task_*` |
| `code_agent` | bool | `false` | `code_agent` — **the primary tool; enable this**. Backend is configured in `[channels.code_agent]` |
| `peers` | bool | `true` | `peer_message`, `peer_list`, when `[[peers]]` or `[peer_discovery]` is set |
| `consult` | bool | `true` | `consult`, when `[[consultants]]` is set |
| `consult_files` | bool | `true` | Let `consult` attach files. Off for a [public instance](public-instance.md) |
| `web_research` | bool | `true` | `web_research` |
| `web_research_private` | bool | `true` | Let `web_research` fetch loopback, private, and link-local addresses |
| `web_search` | bool | `true` | `web_search` (requires `[searxng]`) |
| `screenshot` | bool | `true` | `screenshot` |
| `session_search` | bool | `true` | `session_search` — searches every session's conversation |
| `skill_manage` | bool | `true` | `skill_manage` and `/learn` |

### `[user]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | The principal's name. Used to attribute a message the principal sends into a peer or task session |

### `[[peers]]`

Other egirl instances this one can message with `peer_message`. One table per peer. The bearer
token comes from `.env`: `EGIRL_PEER_<NAME>_TOKEN` holds that peer's `EGIRL_API_TOKEN`. See
[peers.md](peers.md#configuration).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | Required. What this instance calls the peer |
| `url` | string | — | Required. The peer's API base URL |
| `timeout_ms` | number | `120000` | How long to wait for a reply |

### `[peer_discovery]`

Find peers in a Wald registry instead of listing them. Tokens still come from
`EGIRL_PEER_<NAME>_TOKEN`. See [peers.md](peers.md#discovery).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `false` | Turn discovery on |
| `registry` | string | `"wald"` | Name of the registry's server in `[[mcp.servers]]` |
| `self_name` | string | the instance name | How this instance announces itself |
| `self_url` | string | — | This instance's own API URL, as others on the LAN reach it. Unset: `[pairing] url`, else the `[channels.api]` host when it is a specific (not loopback or `0.0.0.0`) address, else nothing is published |
| `description` | string | — | The registry card's description. Wins over the registry's row; unset keeps the row's, or IDENTITY.md's name and role for a new row |
| `capabilities` | string[] | — | Capabilities to announce. Wins over the registry's row; unset keeps the row's |

The card keys (`self_name`, `self_url`, `description`, `capabilities`) apply whenever the instance registers, including a mailbox-only one with `enabled = false`. See [peers.md](peers.md#the-registry-card).

### `[mailbox]`

The Wald mailbox: hand work to agents that are not running (`delegate`), and take work handed to
this one. See [peers.md](peers.md#mailbox-delegation).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | bool | `false` | Turn the mailbox on |
| `registry` | string | `"wald"` | Name of Wald's server in `[[mcp.servers]]` |
| `schedule` | string | `"*/5 * * * *"` | Cron schedule for checking the inbox |
| `trusted_senders` | string[] | — | Wald agent slugs whose inbound mailbox requests are acted on (in addition to pinned `[[peers]]` and an agent `[report]` principal), without hardcoding peer URLs. Still gated on verified Wald bearer auth |

### `[report]`

Who this instance reports to. The `report` tool exists only when `to` is set. See
[autonomy-loop.md](autonomy-loop.md#6-semantic-boundaries--report-to-a-supervisor).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `to` | string | — | `peer:<name>` for a supervising agent, or `<channel>:<target>` for a person: `xmpp:you@example.com`, `discord:<channelId>`, `telegram:<chatId>`, `matrix:!room:example.com` |
| `ask_timeout_ms` | number | `1800000` | How long a blocking ask waits before the agent is told to park and move on |

### `[principal]`

The person this instance works for, on one fixed chat address. With `to` set the agent gets the
[`message_principal`](tools.md#message_principal) tool, which reaches them from any run: a chat
turn, a scheduled task, a mailbox job, an API session. The agent cannot choose the destination.
Per profile like any section (`[profiles.<name>.principal]`).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `to` | string | — | A person on chat: `"<channel>:<target>"`. Never a peer: `peer:<name>` is refused at load with a warning, and the tool is not registered |
| `fallback` | string | — | A second `"<channel>:<target>"`, tried when sending to `to` fails (Discord refuses, or `to`'s channel is not connected in this process). A `peer:` fallback is dropped with a warning |
| `max_per_hour` | number | `6` | Messages per rolling hour, for the whole instance: `serve` and `api` share the count in the workspace's `principal.db`. Over it the tool sends nothing, tells the agent, and logs a warning |
| `mention` | string | — | A Discord user id (digits only; anything else is warned about at load and ignored). When the message goes to a Discord **channel** target, it leads with `<@id>` and that user, and only that user, is pinged. Not added on a `discord:dm:` target. Unset: nobody is pinged |

Discord targets:

- `discord:<channel id>`: a channel, e.g. the agent's home channel. `discord:123456789012345678`
- `discord:dm:<user id>`: a DM to that user. The bot opens (or finds) the DM channel itself, so
  you need not have messaged it first. `discord:dm:987654321098765432`

```toml
[principal]
to = "discord:dm:987654321098765432"   # DM the principal
fallback = "discord:123456789012345678" # else post in the home channel
mention = "987654321098765432"          # ...pinging the principal there
max_per_hour = 6
```

Other channels take the same targets as `report.to`: `xmpp:you@example.com`,
`telegram:<chatId>`, `matrix:!room:example.com`, and `console:<name>` for `egirl api`'s inbox.

Where it can send: `egirl serve` on any chat channel it runs; `egirl api` on Matrix and Discord
(send-only, over Matrix's and Discord's HTTP APIs with the configured token), plus the console.
Discord messages from this tool always go over Discord's REST API, with `allowed_mentions`
empty: nothing it posts pings `@everyone`, `@here`, a role or a user, except the `mention` user
on a channel target (`allowed_mentions: { parse: [], users: [<mention>] }`). A message posted in a
channel without `mention` notifies nobody, so it is easy to miss; set `mention`, or use a DM. A fallback is tried only
when a send fails outright; XMPP and Telegram sends that fail after leaving the process are not
seen as failures.

`mode = "ask"` waits for the reply (up to `report.ask_timeout_ms`, default 30 minutes) and parks
the run as awaiting input if none comes. The reply is heard by the process holding the chat
connection (`serve`) and reaches an ask waiting in `api` through the workspace's `asks.db`; with
`serve` down, an ask from `api` times out. On Discord the principal must be admitted to talk to
the bot (`allowed_users`, and `dm_users` for a DM); `allowed_channels` need not list the DM.

### `[[rooms]]` and `[team]`

Shared Discord rooms the agent may *start* a conversation in with the
[`post_to_room`](tools.md#post_to_room) tool: a PR in #reviews, a thread for a handoff, a question
to another agent. `[team] members` are the names it may @mention there. Per profile like any
section (`[[profiles.<name>.rooms]]`, `[profiles.<name>.team]`). With no usable room the tool is
not registered.

`[[rooms]]`:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | What the agent calls the room: lowercase letters, digits, `-` and `_`, up to 32 characters, unique |
| `to` | string | — | `"discord:<channel id>"`. Never a DM (`discord:dm:`), a peer or another chat |
| `max_per_hour` | number | `6` | Posts to this room per rolling hour, for the whole instance: `serve` and `api` share the count in the workspace's `rooms.db`. Over it nothing is posted and the agent is told |

`[team]`:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `members` | table | — | Name → Discord user id (digits only). The only people and bots `post_to_room` can ping |

```toml
[[rooms]]
name = "reviews"
to = "discord:111111111111111111"
max_per_hour = 6

[[rooms]]
name = "standup"
to = "discord:222222222222222222"

[team]
members = { emma = "700000000000000001", oxana = "700000000000000002", nina = "700000000000000003" }
```

Checked at load, each with a warning naming the entry, and the entry is dropped: a name that is
not a slug or repeats another room's, a `to` that is not a Discord channel id, a channel another
room already names, a `max_per_hour` below 1, and a channel that is this agent's own home (in its
`allowed_channels` or `passive_channels`), where it already replies normally. A member whose name
is not a slug or whose id is not a snowflake is dropped the same way.

Posts go out over Discord's REST API with the bot token (`[channels.discord] token`), from `serve`
and `api` alike, so a task or a mailbox job can post. `allowed_mentions` is
`{ parse: [], users: [<the mentioned ids>] }`: nothing in the text pings `@everyone`, `@here`, a
role or anyone not named in `mention`. The bot needs permission to send messages (and to create
public threads, for `new_thread_title`) in each room.

**For a mentioned agent to answer**, the room must be in *that* agent's
[`team_channels`](#channelsdiscord): outside a team room an egirl instance drops other bots' messages.
Its `max_bot_hops` then bounds the back-and-forth until a human speaks.

### `[mcp]`

MCP servers whose tools the agent gets, as `[[mcp.servers]]` tables. Tools are named
`<server>_<tool>`. See [mcp.md](mcp.md).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | Required. Server name, and the tool-name prefix |
| `command` | string | — | Command to spawn (stdio). Give this or `url` |
| `args` | string[] | — | Arguments for `command` |
| `env` | table | — | Environment for `command`. `$VAR` is read from the environment |
| `url` | string | — | Streamable HTTP endpoint. Give this or `command` |
| `headers` | table | — | Headers for `url`. `$VAR` is read from the environment |
| `timeout_ms` | number | `30000` | Per-call timeout |

### `[[consultants]]`

Models the `consult` tool can ask for a read-only second opinion: OpenAI-compatible endpoints,
no tool calling. The key comes from `.env`: `EGIRL_CONSULTANT_<NAME>_KEY`. See
[optional-services.md](optional-services.md#other-dependencies).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | Required |
| `endpoint` | string | — | Required. egirl posts to `{endpoint}/chat/completions`, so include `/v1` |
| `model` | string | — | Required |
| `context_length` | number | `131072` | The consultant's context window |
| `max_tokens` | number | `8192` | Cap on its answer |
| `timeout_ms` | number | `600000` | Per-call timeout |
| `temperature` | number | — | Unset: the endpoint's default |
| `vision` | bool | `false` | The endpoint accepts images; `consult` then sends attached ones |

### `[image_gen]`

Image servers that speak the OpenAI Images API (`POST /v1/images/generations` and
`/v1/images/edits`, plus the optional `seed` / `steps` / `negative_prompt` / `guidance`
extensions), or Google's Gemini native image generation (`provider = "gemini"`, Nano Banana
over `POST /v1beta/models/{model}:generateContent`). With at least one backend the agent gets
[`generate_image`](tools.md#generate_image), and [`edit_image`](tools.md#edit_image) when a
backend takes edits; with none, neither tool exists. It works for every operator (local, Claude,
Codex, Antigravity). This is separate from `[operator] image_generation`, which enables Codex's
or Antigravity's built-in image tool directly (and a keyless Google `provider = "gemini"` backend
on an Antigravity operator delegates to it automatically — see below).

```toml
[image_gen]
default = "qwen"            # optional; else the first backend

[[image_gen.backends]]
name = "qwen"
endpoint = "http://192.168.8.218:19182"
model = "qwen-image-2.1"
description = "Qwen-Image 2.1 on merlin: natural-language prompts, renders text well, edits supported, ~1 min/image."

[[image_gen.backends]]
name = "sdxl"
endpoint = "http://einhorn:7860"
description = "SDXL: comma-separated tag prompts, negative_prompt works."
edits = false
extras = "sd_cpp"           # stable-diffusion.cpp's sd-server: see below

[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"         # defaults: Google AI Studio, gemini-nano-banana-3, GEMINI_API_KEY
description = "Google Nano Banana 3: fast generation and edits, crisp text rendering, supports 1K/2K/4K/8K."
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `default` | string | the first backend | Backend a call that names none goes to. Must name one below |

`[[image_gen.backends]]`:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `name` | string | — | Required, unique (case-insensitive). The agent picks a backend by it |
| `provider` | string | `"openai"` | `"openai"` (OpenAI Images API) or `"gemini"` (Google Nano Banana over `generateContent`) |
| `endpoint` | string | required for `"openai"`; `https://generativelanguage.googleapis.com` for `"gemini"` | Base URL; egirl appends `/v1/images/...` (openai) or `/v1beta/models/{model}:generateContent` (gemini), dropping a trailing `/v1` or `/v1beta` |
| `model` | string | unset for `"openai"`; `"gemini-nano-banana-3"` for `"gemini"` | Model name; for `"gemini"` any Nano Banana model works (`gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`, `gemini-2.5-flash-image`) |
| `description` | string | — | Shown to the agent in the tool description: what the model is and how to prompt it |
| `api_key_env` | string | unset for `"openai"`; `"GEMINI_API_KEY"` for `"gemini"` | Name of the environment variable (`.env` works) holding the key (`Authorization: Bearer` for openai, `x-goog-api-key` for gemini) |
| `timeout_ms` | number | `300000` | Per-request timeout. Requests are synchronous and slow; keep it at 300 s or more |
| `edits` | bool | `true` | The backend takes image edits. `false` keeps it out of `edit_image` |
| `extras` | string | `"fields"` | OpenAI backends only. How `seed` / `steps` / `negative_prompt` / `guidance` are sent: `"fields"` as top-level request fields, or `"sd_cpp"` for stable-diffusion.cpp's `sd-server` (below) |

**Gemini (`provider = "gemini"` / Nano Banana).** Sends `POST {endpoint}/v1beta/models/{model}:generateContent`
with `responseModalities: ["IMAGE"]` and `x-goog-api-key` from `api_key_env` (default
`GEMINI_API_KEY`). Aspect ratios (`16:9`, `3:4`, …) and resolution tiers (`512`, `1K`, `2K`,
`4K`, `8K`, or `"16:9 2K"`) map natively to `generationConfig.imageConfig`; `WxH` sizes snap to
the nearest supported ratio and tier. Interim thinking drafts (`thought: true`) are skipped.
`edit_image` sends input images inline as base64 `inlineData`. Diffusion-only extensions
(`steps`, `negative_prompt`, `guidance`) are ignored; `n > 1` runs parallel calls (incrementing
`seed` when given). When the instance uses `[operator] provider = "antigravity"`, a
`provider = "gemini"` backend targeting Google's default endpoint with no API key set routes
through Antigravity's built-in `generate_image` tool automatically (no `GEMINI_API_KEY`
required); with an API key set, a custom `endpoint`, or any other operator, it calls the
Gemini API directly.

**stable-diffusion.cpp (`sd-server`).** Its OpenAI endpoints silently ignore top-level `seed`,
`steps`, `negative_prompt` and `guidance`: a request with `"seed": 7` runs with the server's
seed. It takes them only as a JSON block at the end of the prompt, which it strips before
generating ([`sd_cpp_extra_args`](https://github.com/leejet/stable-diffusion.cpp/blob/master/examples/server/api.md)).
With `extras = "sd_cpp"` egirl sends them that way, on generations and edits alike:

```
a cat on the moon <sd_cpp_extra_args>{"seed":7,"negative_prompt":"lowres","sample_params":{"sample_steps":12,"guidance":{"txt_cfg":6}}}</sd_cpp_extra_args>
```

Only the values the call gave are in the block, and a call with none of them sends the prompt
as written. Nothing changes for the agent: it still passes `seed` and the rest as tool
parameters.

Images are saved under `<workspace>/images/` and attached to the reply the way a Codex
operator's images are (see [Image generation (Codex)](#image-generation-codex)). Like every
section, it can live in a profile or instance fragment (`[profiles.<name>.image_gen]`).

### `[tutor]`

The shadow tutor: a hosted model shown each operator turn of a transcribed one-shot run, for
training data. It never drives. The key comes from `EGIRL_TUTOR_API_KEY`. Off unless set. See
[shadow-tutor.md](shadow-tutor.md).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `endpoint` | string | — | Required |
| `model` | string | — | Required |
| `max_concurrent` | number | `4` | Tutor calls in flight at once |
| `temperature` | number | — | Unset: the endpoint's default |
| `timeout_ms` | number | `600000` | Per-call timeout |

### `[tracing]`

The trace store: every turn (with thinking), tool payloads and side work, in `traces.db` in the
workspace.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `verbosity` | `"off"` \| `"metadata"` \| `"verbose"` | `"verbose"` | `metadata` keeps sizes and drops bodies; `off` records nothing |
| `retention_days` | number | `14` | Traces older than this are deleted |

### `[browser]`

Settings for the `browser_*` tools (`[tools] browser`). See [tools.md](tools.md#browser-tools).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `use_real_profile` | bool | `false` | Browse as you, with your real logins, through a managed copy of your default Chromium browser's active profile |
| `executable_path` | string | detected | Path to that browser's binary |

### `[skills]`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `dirs` | string[] | `["~/.egirl/skills", "{workspace}/skills"]` | Directories scanned for `SKILL.md` files. `{workspace}` is replaced with the workspace path |
| `bundled` | boolean | `true` | Load the skills that ship with egirl (code review, CI triage, landing PRs, ...) and their slash commands. Set `false` for an instance strangers talk to (e.g. a VTuber on Discord) so it offers only its own skills |

## .env

Copy the template with `cp .env.example .env`. `bun run setup` writes a `.env` only for a hosted endpoint's key (`EGIRL_LOCAL_API_KEY`, mode 600).

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_TOKEN` | For Discord mode | Discord bot token |
| `XMPP_USERNAME` | For XMPP mode | XMPP account username (local part, without domain) |
| `XMPP_PASSWORD` | For XMPP mode | XMPP account password |
| `TELEGRAM_BOT_TOKEN` | For Telegram mode | Bot token from @BotFather |
| `MATRIX_ACCESS_TOKEN` | For Matrix mode | Bot access token. Alternative to username/password |
| `MATRIX_USERNAME` | For Matrix mode | Matrix localpart or full MXID, with `MATRIX_PASSWORD` |
| `MATRIX_PASSWORD` | For Matrix mode | Matrix account password |
| `EGIRL_API_TOKEN` | For API mode on LAN | Bearer token required on HTTP API requests. Recommended whenever `host` is not `127.0.0.1`. The admin token: once a device is paired, admin routes need it or an admin-scope device token ([api.md](api.md#auth)) |
| `EGIRL_RELAY_TOKEN` | For a switchboard agent | The relay token: chat routes, plus asserting who is speaking (`relay_caller`). Held only by the [switchboard](switchboard.md#the-relay-scope). Must differ from `EGIRL_API_TOKEN` |
| `EGIRL_SWITCHBOARD_TOKEN` | For `egirl switchboard` | The switchboard's Discord bot token (the name is `[switchboard] token_env`). See [switchboard.md](switchboard.md) |
| `GITHUB_TOKEN` | For GitHub tools | GitHub personal access token (for PR, issue, CI tools) |
| `SEARXNG_API_KEY` | Optional | API key if your SearxNG instance requires one |
| `EGIRL_VAPID_PRIVATE_KEY` | With `[push]` | Shared Web Push private key, from `egirl push keygen`. See [`[push]`](#push) |

**No `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is needed for egirl itself.** Claude Code uses subscription auth via `claude auth login`; Codex uses your local `codex` CLI login.

## Full Example

```toml
# egirl.toml
theme = "egirl"

[thinking]
level = "off"
show_thinking = true

[workspace]
path = "~/.egirl/workspace"

[local]
endpoint = "http://localhost:8080"
model = "qwen3-vl-32b"
context_length = 32768
max_concurrent = 2

[local.embeddings]
provider = "qwen3-vl"
endpoint = "http://localhost:8082"
model = "qwen3-vl-embedding-2b"
dimensions = 2048
multimodal = true

[channels.code_agent]
provider = "codex"      # "claude", "codex", "opencode", or "acp" (+ acp_command)
permission_mode = "default"
# model = "gpt-5.5"
# working_dir = "~/projects/myrepo"

# Direct Claude Code bridge command only: bun run start cc
# [channels.claude_code]
# permission_mode = "bypassPermissions"
# model = "sonnet"

# [channels.discord]
# allowed_channels = ["dm"]
# allowed_users = []

# [channels.xmpp]
# service = "xmpp://localhost:5222"
# allowed_jids = ["you@localhost"]

# [channels.telegram]
# allowed_users = ["123456789"]
# [channels.matrix]
# homeserver = "https://matrix.example.com"
# allowed_users = ["@you:example.com"]

# [channels.api]
# host = "127.0.0.1"
# port = 3000

[safety]
enabled = true

[safety.command_filter]
enabled = true

[safety.path_sandbox]
enabled = false
# allowed_paths = ["{workspace}", "~/projects"]

[safety.sensitive_files]
enabled = true

[safety.audit_log]
enabled = true
path = "{workspace}/audit.log"

[tools]
code_agent = true   # the primary tool — delegate coding to the configured code agent

[skills]
dirs = ["~/.egirl/skills", "{workspace}/skills"]
```

```bash
# .env
DISCORD_TOKEN=...
XMPP_USERNAME=egirl
XMPP_PASSWORD=...
TELEGRAM_BOT_TOKEN=...
MATRIX_ACCESS_TOKEN=...
EGIRL_API_TOKEN=...
GITHUB_TOKEN=ghp_...
```

## Deprecated keys

Every deprecated key is accepted through 1.x: a config that has one still loads, and egirl says
so once per key, never silently. Ignored keys get one warning at startup; the `[channels.claude_code]`
fallback, which still works, gets one `warn` line in `doctor` (and `status`). Remove or rename the
key to silence it.

| Key | Status | Warning |
|-----|--------|---------|
| `[channels.claude_code]` as the `code_agent` config (no `[channels.code_agent]`) | Still works through 1.x. `doctor` reports `warn`, and `status` shows the same line | `... is deprecated: still works through 1.x; rename to [channels.code_agent]` |
| `[local] thinking_directive` | Ignored since 1.0.0. Thinking is switched through the template's `enable_thinking`; see `[thinking]` and `/think` | `ignored since 1.0.0; remove it` |
| `[transcript]` | Ignored since 1.0.0. Runs are journaled in the trace store (`[tracing]`) | `ignored since 1.0.0; remove it` |

`[channels.claude_code]` next to a `[channels.code_agent]` is not deprecated: there it only
configures the direct `claude-code` / `cc` bridge command.

## RuntimeConfig

The TOML config is loaded and transformed into a `RuntimeConfig` object at startup. Key transformations:

- Tilde (`~`) in paths is expanded to the home directory
- `{workspace}` placeholders are resolved
- TOML snake_case keys are converted to camelCase (`context_length` → `contextLength`)
- Secrets from `.env` are merged into the relevant sections (e.g. `channels.discord.token`, `github.token`)
- Default values fill any gaps

The `RuntimeConfig` interface is defined in `src/config/schema.ts` and is the single source of truth for typed configuration throughout the application.
