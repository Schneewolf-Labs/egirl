# HTTP API

`egirl api` starts a small HTTP server (`src/api.ts`) for scripts, automations, LAN clients,
other egirl instances and the bundled web console. It needs a `[channels.api]` block
([configuration.md](configuration.md#channelsapi)); without one, `egirl api` exits with an error.
It listens on `127.0.0.1:3000` by default. `serve` does not start it.

This page lists every route and says which ones 1.0 promises to keep stable. It ends with
[What 1.0 promises](#what-10-promises) for egirl as a whole.

## Auth

Set `EGIRL_API_TOKEN` in `.env` to require a bearer token:

```
Authorization: Bearer <EGIRL_API_TOKEN>
```

With a token set, every route needs it except three, which carry no data:

| Route | Why it is open |
|-------|----------------|
| `GET /` with `Accept: text/html` | The console page. The browser needs somewhere to type the token |
| `GET /manifest.webmanifest` | The browser fetches it itself, with no way to add a header |
| `GET /sw.js` | Same: the console's service worker |

`GET /` without `Accept: text/html` (the JSON form) still needs the token. A missing or wrong
token gets `401 {"error": "unauthorized"}`.

With no token set, nothing needs auth. Set one whenever `host` is not `127.0.0.1`.

## Errors

Every route except `/v1/*` answers an error with a JSON body and a 4xx or 5xx status:

```json
{ "error": "message required" }
```

| Status | Meaning |
|--------|---------|
| 400 | A required field is missing or has the wrong type |
| 401 | Missing or wrong bearer token |
| 404 | Unknown route, or the session, task or ask doesn't exist |
| 409 | Conflict: the task is already running |
| 500 | The handler threw; `error` is the message |
| 503 | The feature is off on this instance (`memory disabled`, `tasks disabled: <reason>`, `push not configured`) |

`/v1/chat/completions` uses OpenAI's error shape instead:
`{ "error": { "message": "...", "type": "invalid_request_error" } }`.

## Public API (covered by semver)

These routes are the 1.0 contract. Removing a route, removing or renaming a field, or changing
a field's type bumps the major version. New fields and new routes can appear in a minor release,
so clients should ignore fields they don't know.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` | Service name and version |
| POST | `/chat` | Run one agent turn on a session, as JSON or SSE |
| GET | `/sessions/:id` | A session's messages |
| POST | `/sessions/:id/interrupt` | Abort a running session, or inject a message into it |
| DELETE | `/sessions/:id` | Forget a session |
| GET | `/memory` | Search memory |
| POST | `/memory` | Set a memory |
| DELETE | `/memory/:key` | Delete a memory |
| GET | `/tasks` | List tasks |
| POST | `/tasks` | Create a task |
| POST | `/tasks/:id/run` | Run a task now |
| POST | `/tasks/:id/pause` | Pause a task |
| POST | `/tasks/:id/resume` | Resume a task |
| DELETE | `/tasks/:id` | Delete a task |
| GET | `/v1/models` | The instance, as the one model |
| POST | `/v1/chat/completions` | OpenAI-compatible chat, stateless |
| GET | `/peer/identity` | Peer handshake (`egirl-peer/1`) |
| POST | `/peer/message` | Peer message (`egirl-peer/1`) |

Session ids in paths are URL-encoded (`api%3Adefault`).

### `GET /`

```json
{ "service": "egirl", "version": "1.0.0", "commit": "09b97c4" }
```

`commit` is present only when the build knows it. A request with `Accept: text/html` gets the
[web console](#web-console) instead.

### `POST /chat`

Runs one turn through the instance's full agent loop: tools, memory, the session's history.

Request:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `message` | string | yes | The message. Must not be blank |
| `session_id` | string | no | Default `api:default`. A new id starts a new session |
| `stream` | bool | no | `true` answers with Server-Sent Events (below) |
| `max_turns` | integer | no | Tool-turn cap for this run. Positive; clamped at 100. Default: `[conversation] max_turns` (40) |
| `images` | string[] | no | `data:image/...` URLs. Up to 4 are used; anything else is dropped |

Requests on the same session queue: a second `/chat` waits for the first to finish rather than
mixing into its turn. A message to a `peer:` or `task:` session is framed as coming from the
instance's user. `/learn <text>` works as it does in the terminal unless `[tools] skill_manage`
is off.

Response (JSON):

```json
{
  "content": "We fixed the heartbeat parser and started on the API docs.",
  "session_id": "api:default",
  "provider": "llamacpp/qwen3",
  "input_tokens": 5210,
  "output_tokens": 188,
  "turns": 2,
  "queued_behind": 0
}
```

| Field | Description |
|-------|-------------|
| `content` | The final reply |
| `session_id` | The session the turn ran on |
| `provider` | What produced the reply |
| `input_tokens`, `output_tokens` | Token usage for the run |
| `turns` | Tool turns the run took |
| `queued_behind` | Turns that ran before this one got its slot; 0 means it ran at once |
| `turn_limit_reached` | `true` when the turn cap ended the run. Absent otherwise. The reply then opens by saying it ran out of steps |

The JSON request stays open for the whole run. A long job belongs in a task (`POST /tasks`).

**SSE** (`stream: true`): a `text/event-stream` of `data: <json>` frames, each `{ "t": <type>,
"v": <value> }`. Comment lines (`: open`, `: keepalive`) keep the connection alive through long
prefills and tool calls; ignore them.

| `t` | `v` |
|-----|-----|
| `queued` | Number of turns ahead of this one. Sent first, only when the run had to wait |
| `run_start` | `{ message }` |
| `reasoning` | A chunk of thinking text |
| `token` | A chunk of reply text. A turn's text may come before a tool call, so it is not necessarily the answer |
| `tool` | `[{ name, args }]`: calls about to run; `args` is a JSON string |
| `tool_done` | `{ name, success, args, output }` |
| `inject` | A message injected into the run (`/interrupt`) |
| `repeat_warning` | Names of calls flagged as a likely loop |
| `security` | A security notice: an egress block, injected instructions in tool output |
| `turn` | One finished model call: `{ model, input_tokens, output_tokens, duration_ms, content, thinking, tool_calls }` |
| `run_end` | `{ content, input_tokens, output_tokens, turns, duration_ms, aborted, awaiting, turn_limit_reached? }`. The last frame of a run that finished |
| `error` | The error message. The last frame of a run that threw |

The stream closes after `run_end` or `error`. `awaiting` is `true` when the run parked on a
question for its principal.

```bash
curl -s http://localhost:3000/chat \
  -H "authorization: Bearer $EGIRL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"message":"what did we work on yesterday?"}' | jq -r .content
```

### `GET /sessions/:id`

```json
{
  "session_id": "api:default",
  "message_count": 2,
  "has_summary": false,
  "busy": false,
  "messages": [
    { "role": "user", "content": "hello" },
    { "role": "assistant", "content": "hi" }
  ]
}
```

Finds sessions from every channel (CLI, chat channels, tasks, peers), not only ones made over
the API. `busy` is `true` while a run is going on that session. Non-string `content` (images,
tool calls) is a JSON string. An unknown id is `404 session not found`.

### `POST /sessions/:id/interrupt`

Reach into a running session, whoever started it (a chat, a task, a peer).

| Field | Type | Description |
|-------|------|-------------|
| `action` | `"abort"` \| `"inject"` | Required. `abort` stops the run; `inject` hands it a message it sees at the next turn boundary |
| `message` | string | Required for `inject` |

```json
{ "ok": true, "delivered": true }
```

`delivered: false` means nothing was running. To talk to an idle session, use `POST /chat`.

### `DELETE /sessions/:id`

Forgets the session, in memory and on disk.

```json
{ "ok": true, "deleted": true }
```

`deleted` is `false` when there was no such session.

### `GET /memory`

Query: `q` (required), `limit` (default 10).

```json
{
  "results": [
    {
      "key": "deploy-host",
      "value": "staging runs on sabre",
      "category": "fact",
      "score": 0.82,
      "created_at": 1764300000000
    }
  ]
}
```

Without embeddings the search is keyword-only. `503 memory disabled` when the instance has no
memory.

### `POST /memory`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `key` | string | yes | |
| `value` | string | yes | |
| `category` | string | no | `general` (default), `fact`, `preference`, `decision`, `project`, `entity`, `conversation`, `lesson` |

```json
{ "ok": true, "key": "deploy-host" }
```

### `DELETE /memory/:key`

```json
{ "ok": true }
```

`ok` is `false` when there was no such key.

### Tasks

A task as the API returns it:

```json
{
  "id": "08ec3d1e",
  "name": "nightly-check",
  "description": "nightly-check",
  "kind": "scheduled",
  "status": "active",
  "prompt": "Run the test suite and report failures.",
  "max_turns": null,
  "unbounded": false,
  "persist_conversation": false,
  "deliverables": null,
  "interval_ms": null,
  "cron": "0 3 * * *",
  "next_run_at": 1764385200000,
  "last_run_at": null,
  "run_count": 0,
  "consecutive_failures": 0,
  "created_at": 1764300000000,
  "running": false
}
```

`kind` is `scheduled` or `oneshot`. `status` is `proposed`, `active`, `paused`, `awaiting`,
`done` or `failed`. Times are Unix milliseconds. `running` (on `GET /tasks` only) is `true` while
a run is executing.

Every task route returns `503` when tasks are off; for `POST /tasks` and `/run` the message names
why.

**`GET /tasks`**: query `status` filters by status. Returns `{ "tasks": [ ... ] }`.

**`POST /tasks`**: creates and activates a task. Returns the task (without `running`).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | yes | |
| `prompt` | string | yes | What the run is told to do |
| `description` | string | no | Defaults to `name` |
| `kind` | `"oneshot"` \| `"scheduled"` | no | Default `oneshot` |
| `interval_ms` | number | no | For `scheduled`: run every this many ms |
| `cron` | string | no | For `scheduled`: a cron expression |
| `max_turns` | number | no | Turn cap per run |
| `unbounded` | bool | no | Run without a turn cap, with checkpointing ([background-tasks.md](background-tasks.md)) |
| `persist_conversation` | bool | no | Keep the task's conversation between runs |
| `deliverables` | string[] | no | Files the run must leave behind; checked on disk after it |
| `session_id` | string | no | Where its notifications go. Default `api:default` |

**`POST /tasks/:id/run`**: runs the task now and waits for it.

```json
{ "status": "success", "result": "All 412 tests pass.", "error": null }
```

`409` if it is already running, `404` if there is no such task.

**`POST /tasks/:id/pause`** → `{ "ok": true, "id": "...", "status": "paused" }`

**`POST /tasks/:id/resume`** → `{ "ok": true, "id": "...", "status": "active" }`. Clears the
failure count.

**`DELETE /tasks/:id`** → `{ "ok": true, "id": "...", "aborted_running": false }`. A running
run is aborted first; `aborted_running` says whether there was one.

### `GET /v1/models` and `POST /v1/chat/completions`

These let any OpenAI client (Open WebUI, SillyTavern, the `openai` SDK) use the instance as if
it were a model. Point the client at `http://host:3000/v1` and use `EGIRL_API_TOKEN` as the API
key.

`GET /v1/models` lists one model, named after the instance:

```json
{ "object": "list", "data": [{ "id": "egirl", "object": "model", "created": 0, "owned_by": "egirl" }] }
```

`POST /v1/chat/completions` follows OpenAI's request and response shapes, with these rules:

- **Stateless.** The client's history is replayed into a throwaway loop. Personality, memory and
  tools run behind the one call, and nothing is kept per conversation. Her own tool results from
  earlier turns are not carried over. For a conversation she owns, use `/chat`.
- **System prompt.** The client's `system` / `developer` messages reach her as a note about the
  app, not as a replacement identity.
- **`model`** is ignored. Client-side `tools` are rejected with 400.
- **The last message** must be from the user and not empty. Images are `image_url` parts with
  `data:` URLs, up to 4.
- **Content** is only the answer, never text written before a tool call. With `stream: true` it
  arrives whole when the run ends; the stream sends keepalives meanwhile, then `data: [DONE]`.
  `stream_options.include_usage` adds a usage chunk.
- **`[channels.api] expose_progress = true`** streams thinking, pre-tool text and tool calls as
  `reasoning_content`.
- **Sampling.** `temperature` (0–2), `top_p` (0–1), `seed`, `presence_penalty` and
  `frequency_penalty` (−2–2) apply to every model call in the run.
- **`max_tokens`** (or `max_completion_tokens`) caps each generation, tool calls included, so
  leave room for one (a few hundred tokens). An answer cut there finishes with `length` and is
  not continued.
- **`stop`** (a string or up to 4) cuts the answer, not the tool calls.
- **Memory.** She recalls from memory but doesn't learn from these chats unless
  `[channels.api] openai_extract = true`.
- **Dated claims.** With `[tools] web_search` on, an answer that dates itself to the present
  ("as of now") with no tool call in the run is retried once, told to search first.

### `GET /peer/identity` and `POST /peer/message`

The `egirl-peer/1` protocol. Request and response shapes, sessions and auth are in
[peers.md](peers.md#wire-format). One addition: when the instance is already running something,
`POST /peer/message` answers at once with `"busy": true` and a "retry shortly" `content`, and
nothing is saved.

## Console API (not covered by semver)

These routes serve the bundled [web console](#web-console). They can change in any release,
including a patch release. Don't build on them.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` (`Accept: text/html`) | The console page |
| GET | `/manifest.webmanifest`, `/sw.js` | PWA manifest and service worker |
| GET | `/asks` | Questions waiting for an answer in the console |
| POST | `/asks/:id/reply` | Answer one |
| POST | `/asks/:id/dismiss` | Drop one |
| GET | `/push/key` | Web Push public key |
| POST, DELETE | `/push/subscribe` | Add or remove a push subscription |
| POST | `/push/test` | Send a test notification |
| GET | `/info` | Model, auxiliary, embeddings, tools, supervisor, MCP server names |
| GET | `/prompt` | The composed system prompt for a session |
| GET | `/peers` | Configured peers and whether each answers |
| GET | `/growth` | Skills, the skill ledger, working-memory size |
| GET | `/sessions` | Every session, newest first |
| GET | `/sessions/:id/events` | Watch a running session (SSE, same frames as `/chat`) |
| GET | `/sessions/:id/context` | How full the session's context window is |
| POST | `/sessions/:id/compact` | Compact the session now |
| POST | `/sessions/:id/thinking` | Set the session's thinking level |
| GET | `/tasks/:id/history` | A task and its last 8 runs |

`GET /traces` queries the trace store. It is internal: nothing in egirl calls it, and it can
change or go away in any release.

## Web console

Open `http://host:3000/` in a browser. It is a single page served by the API itself: chat with
live reasoning and tool calls, a session picker covering every channel, the system prompt,
context usage, memory search, tasks, peers, and questions the agent is waiting on you to answer. With a token
set, the page asks for it and keeps it in the browser's local storage.

The console can be installed as an app (PWA) and can get Web Push notifications. Push needs no
configuration; see [Web Push](configuration.md#web-push).

## What 1.0 promises

From 1.0.0, a breaking change to any of these bumps the major version:

| Surface | Where it is defined |
|---------|---------------------|
| `egirl.toml` keys | [configuration.md](configuration.md). A deprecated key keeps working, or is ignored with a warning, through 1.x ([Deprecated keys](configuration.md#deprecated-keys)) |
| Public HTTP routes | [Public API](#public-api-covered-by-semver) above |
| The `egirl-peer/1` protocol | [peers.md](peers.md) |
| CLI commands and flags | The [Commands](../README.md#commands) list in the README |
| Workspace file names | `AGENTS.md`, `SOUL.md`, `TOOLS.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, `HEARTBEAT.md` ([personality.md](personality.md)) |
| The `HEARTBEAT.md` format | One `- [ ] item` line per open check; the heartbeat checks it off as `- [x]` |
| The skill format | [skills.md](skills.md#skill-format) |

Not covered, and free to change in any release: the [console routes](#console-api-not-covered-by-semver),
`/traces`, log text, and the wording of `doctor` and `status` output.
