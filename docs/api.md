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

That is the **admin token**: it reaches every route. A device (a phone, a tablet, Rundel) should
get a **device token** of its own instead, by [pairing](#pairing-a-device). Both go in the same
header.

When auth is on, every route needs a token except these four:

| Route | Why it is open |
|-------|----------------|
| `GET /` with `Accept: text/html` | The console page. The browser needs somewhere to type the token |
| `GET /manifest.webmanifest` | The browser fetches it itself, with no way to add a header |
| `GET /sw.js` | Same: the console's service worker |
| `POST /pair` | How a device gets a token. The pairing code is the credential |

The first three carry no data. `GET /` without `Accept: text/html` (the JSON form) still needs a
token.

**401 or 403.** A missing, wrong or revoked token gets `401 {"error": "unauthorized"}`: the
client should ask for a token again or pair again. A valid device token used on a route its
scope doesn't cover gets `403 {"error": "..."}`: the token is fine, so keep it, but this device
can't do that.

**When auth is on:**

| `EGIRL_API_TOKEN` | Devices ever paired | Auth |
|-------------------|---------------------|------|
| unset | none | Off. Nothing needs a token, as before pairing existed |
| set | any | On. The admin token and device tokens both work |
| unset | one or more | **On, with no admin token.** See below |

> **Pairing a device turns auth on, for good.** On an instance with no `EGIRL_API_TOKEN`, the
> first successful `POST /pair` makes every route (except the four above) require a token, and
> revoking every device does not turn it off again (a revoked token would otherwise get back in
> through the open API). With no `EGIRL_API_TOKEN` there is then **no admin access over HTTP**
> unless you paired an `--scope admin` device: chat-scope devices get 403 on memory, tasks, peers and the rest, and scripts that called the
> API without a token get 401. **Set `EGIRL_API_TOKEN` in `.env` before you pair** (or right
> after, then restart `egirl api`) to keep admin access. `egirl pair` and `egirl api` both warn
> when it is unset.

Set `EGIRL_API_TOKEN` whenever `host` is not `127.0.0.1`.

### Pairing a device

A device never needs the admin token. The owner mints a pairing code on the instance's host:

```
egirl pair [--name "Nina's phone"] [--scope chat|admin]
```

The code is 10 characters from an alphabet with no look-alikes (no `0`/`O`, `1`/`I`/`L`,
`U`/`V`), crypto-random, single use and valid for 10 minutes. It is stored only as a SHA-256
hash. `egirl pair` prints a link built from [`[pairing] link`](configuration.md#pairing), or the
API URL and the code when no template is set, and a terminal QR code of the link when `qrencode`
is on `PATH`. The scope defaults to `chat`. Pair a device meant to approve code-agent actions
with `--scope admin`: a `chat` device can deny them but not allow them ([Scopes](#scopes)).

The device trades the code for its token:

```
POST /pair
{ "code": "K7MPQ2XRTA", "device_name": "Pixel 9" }
```

```json
{ "token": "egd_…", "token_id": "3f9a1c2b7e40", "scope": "chat" }
```

| Field | Type | Description |
|-------|------|-------------|
| `code` | string | The pairing code. Case, spaces and dashes are ignored |
| `device_name` | string | Optional. The device's name, used when `egirl pair` was given no `--name` |
| `token` | string | The device token: `egd_` and 43 base64url characters (32 random bytes). Shown once; egirl keeps only its SHA-256 hash |
| `token_id` | string | The token's id, as `egirl tokens list` shows it |
| `scope` | string | `chat` or `admin`, from the code. A `scope` in the request is ignored |

The code is burned on success. A wrong, expired or already used code is
`401 {"error": "..."}`. Failed attempts are limited per remote address: after 5 failures in a
minute, `POST /pair` answers `429` with `retry-after: 60`, even for a good code, until the
minute has passed. An instance without a device store answers `503`; check for the `pairing`
feature in [`/info`](#get-info).

**Managing tokens.** On the host:

```
egirl tokens list          # id, name, scope, created, last used, status
egirl tokens revoke <id>   # 401 from that token's next request
```

`last used` is updated at most once a minute per token. Revoked tokens stay in the list, marked.

### Scopes

| Scope | Reaches |
|-------|---------|
| `admin` | Everything the admin token does |
| `chat` | What a chat client needs, and nothing that reconfigures the instance or destroys history |

The `chat` scope allows exactly these routes; everything else is `403`:

| Method | Path |
|--------|------|
| GET | `/` (JSON), `/info` |
| POST | `/chat` |
| GET | `/sessions`, `/sessions/:id`, `/sessions/:id/events`, `/sessions/:id/context` |
| POST | `/sessions/:id/interrupt`, `/sessions/:id/thinking` |
| GET | `/asks` |
| POST | `/asks/:id/reply`, `/asks/:id/dismiss` |
| GET, POST, DELETE | `/push/key`, `/push/subscribe`, `/push/test` |
| GET, POST | `/v1/models`, `/v1/chat/completions` |

Not in `chat`: `DELETE /sessions/:id` and `POST /sessions/:id/compact` (both destroy history),
`/memory`, `/tasks`, `/prompt`, `/peers`, `/peer/*`, `/halt`, `/resume`, `/traces` and `/growth`.

**The relay token.** `EGIRL_RELAY_TOKEN`, when set, is a third kind of token, for a process that
speaks for people it has admitted on another surface (the [Discord switchboard](switchboard.md)).
It reaches only `POST /chat`, the one route the switchboard calls; every other route is `403`
for it, including the open ones (`GET /`, the manifest, `sw.js`, `POST /pair`) and
`POST /asks/:id/reply`, so it can never allow a code agent's action. It is the only token
whose `relay_caller` on [`POST /chat`](#post-chat) is honored. It is recognized even on an API
with auth off, and it never turns auth on. It must differ from `EGIRL_API_TOKEN`.

A `chat` device can answer asks and deny a code agent's
[permission request](#get-asks-post-asksidreply-post-asksiddismiss), but allowing one needs
`admin`: `allow` from a `chat` device is `403` and the request keeps waiting. An allowed action
can be a force push or a `rm -rf`; a denied one cannot hurt anything.

### CORS

A browser app served from another origin (a PWA such as Rundel) can call the API only from an
origin listed in `[channels.api] cors_origins`
([configuration.md](configuration.md#channelsapi)). Matching is exact: scheme, host and port,
compared with the request's `Origin` header as given. For a listed origin:

- `OPTIONS` on any path is a preflight: `204` with `Access-Control-Allow-Origin: <origin>`,
  `Access-Control-Allow-Methods: GET, POST, DELETE`,
  `Access-Control-Allow-Headers: authorization, content-type, last-event-id`,
  `Access-Control-Max-Age: 600` and `Vary: Origin`. A preflight needs no token; the browser
  can't send one.
- Every other response carries `Access-Control-Allow-Origin: <origin>` and `Vary: Origin`:
  errors (a `401` included), SSE streams (`POST /chat` with `stream`, `/sessions/:id/events`)
  and `/v1/*`.
- There is no `Access-Control-Allow-Credentials`. Auth is the bearer header, not a cookie, so
  send requests with the default `credentials` and an `Authorization` header.

An origin that isn't listed gets no CORS headers, so the browser keeps the response from the
page. Its preflight is a `204` with no CORS headers, which grants nothing. Its requests still
need the token, like any other request. With `cors_origins` empty (the default) the API sends
no CORS headers at all and `OPTIONS` is an ordinary request to an unknown route (`404`, or
`401` without the token). Once `cors_origins` is set, every response also carries
`Vary: Origin`.

An `https://` app can only call an `https://` API: browsers block mixed content. Reaching an
instance on another machine over HTTPS: [remote-access.md](remote-access.md).

## Conventions

These rules hold for every route except `/v1/*`, which follows OpenAI's shapes instead. They
are part of the contract: a client may rely on them as it relies on a route's fields.

**Errors.** An error is a 4xx or 5xx status with a JSON body whose `error` is a string:

```json
{ "error": "message required" }
```

| Status | Meaning |
|--------|---------|
| 400 | A required field or query parameter is missing or has the wrong type (`limit` not a number, a cursor that doesn't decode) |
| 401 | Missing, wrong or revoked bearer token, or (`POST /pair`) a bad pairing code |
| 403 | A device token outside its [scope](#scopes) |
| 404 | Unknown route, or the session, task or ask doesn't exist |
| 409 | Conflict: the task is already running, or (`compact`) the operator's harness owns its context |
| 500 | The handler threw; `error` is the message |
| 503 | The feature is off on this instance (`memory disabled`, `tasks disabled: <reason>`, `push not configured`), or the instance is [halted](#get-halt-post-halt-post-resume) or [draining](#get-drain-post-drain-delete-drain) and the request would start a run |

Under `/v1/*`, a 401, 403 or 503 uses OpenAI's error shape:
`{ "error": { "message": "...", "type": "invalid_request_error" } }`.

**Timestamps** are numbers: Unix epoch milliseconds (`created_at`, `last_active_at`,
`asked_at`, `started_at`, ...). A time that hasn't happened or isn't known is `null`.

**Ids** are opaque strings: session ids, task ids, run ids, ask ids, memory keys. Compare them
for equality and pass them back; don't parse them. A session id's prefix (`web:`, `task:`) names
its channel today, but the `channel` field is the one to read.

**Additions are not breaking.** Clients must ignore JSON fields they don't know and SSE event
types they don't know. A new route, response field, SSE event type or optional request field is
a minor release. Removing or renaming any of those, or changing a field's type, is a major
release. A field marked *informational* can change in any 1.x release.

**Capabilities.** `GET /info` has `api.version`, the major version of this HTTP API, and
`api.features`, what this instance offers ([below](#get-info)). Check a feature there rather
than probing for a 503.

**Auth** is a bearer token: see [Auth](#auth). Cross-origin browser access is opt-in per
origin: see [CORS](#cors).

### Pagination

Every public list route pages the same way: `GET /sessions`, `GET /tasks`, `GET /asks`,
`GET /memory` and `GET /tasks/:id/history`.

| Query | Description |
|-------|-------------|
| `limit` | Items per page. Default 100 (`/memory` 10, `/tasks/:id/history` 8), at most 500. Out of range is clamped to 1–500; not a number is `400` |
| `cursor` | The `next_cursor` of the page before. Opaque: pass it back as given. One that doesn't decode is `400` |

The response keeps its list field (`sessions`, `tasks`, `asks`, `results`, `runs`) and adds
`next_cursor`: a string to fetch the next page with, or `null` on the last page. Other query
parameters (`status`, `q`) go on every page.

Pages are keyset, not offset: a cursor is the sort key of the page's last item, a timestamp and
the item's id. An item added while a client walks the list never shifts the ones still to come,
so each item that was there when the walk started is seen exactly once. An item added mid-walk
shows up on a later page if it sorts after the cursor, or on the next walk if it sorts before.
Each route's order is under its section. Two cases follow from sorting on a value that changes:
a session that becomes active mid-walk moves to the head of `/sessions`, and `/memory` ranks by
a score that drifts slightly as memories are recalled, so a result near a page boundary can be
missed or repeated.

## Public API (covered by semver)

These routes are the 1.0 contract, under the [Conventions](#conventions) above: removing a
route, removing or renaming a field, or changing a field's type bumps the major version.

The known clients are Stage (Riko's front end), chat-swl (the backend in front of Luna), any
OpenAI-compatible client, other egirl instances, and Rundel (a planned PWA for several
instances at once; no client code yet). The "Used by" column names which client
calls each route. `test/contract/` replays each client's requests and checks the fields it
reads, so a change that breaks one fails CI.

| Method | Path | Purpose | Used by |
|--------|------|---------|---------|
| GET | `/` | Service name and version | |
| POST | `/pair` | Trade a pairing code for a device token ([Pairing a device](#pairing-a-device)) | Rundel |
| POST | `/chat` | Run one agent turn on a session, as JSON or SSE | Stage, chat-swl, Rundel |
| GET | `/sessions` | Every session, most recently active first (paged) | Rundel |
| GET | `/sessions/:id` | A session's messages | chat-swl |
| GET | `/sessions/:id/events` | Watch the run going on a session (SSE) | Rundel |
| POST | `/sessions/:id/interrupt` | Abort a running session, or inject a message into it | Stage |
| GET | `/sessions/:id/context` | How full the session's context window is | Stage |
| POST | `/sessions/:id/compact` | Compact the session now | Stage |
| POST | `/sessions/:id/thinking` | Set the session's thinking level | Stage |
| DELETE | `/sessions/:id` | Forget a session | Stage |
| GET | `/asks` | Everything waiting for a human: questions, permission requests, parked tasks, notices (paged) | Stage, Rundel |
| POST | `/asks/:id/reply` | Answer one | Stage, Rundel |
| POST | `/asks/:id/dismiss` | Drop one | Stage |
| GET | `/info` | What this instance is: name, API version and features, model, tools, peers, MCP servers | Stage, Rundel |
| GET | `/memory` | Search memory (paged) | |
| POST | `/memory` | Set a memory | |
| DELETE | `/memory/:key` | Delete a memory | |
| GET | `/tasks` | List tasks (paged) | |
| POST | `/tasks` | Create a task | |
| POST | `/tasks/:id/run` | Run a task now | |
| POST | `/tasks/:id/pause` | Pause a task | |
| POST | `/tasks/:id/resume` | Resume a task | |
| DELETE | `/tasks/:id` | Delete a task | |
| GET | `/v1/models` | The instance, as the one model | OpenAI clients |
| POST | `/v1/chat/completions` | OpenAI-compatible chat, stateless | OpenAI clients |
| GET | `/peer/identity` | Peer handshake (`egirl-peer/1`) | egirl peers |
| POST | `/peer/message` | Peer message (`egirl-peer/1`) | egirl peers |
| GET | `/halt` | Whether the instance is halted, since when, by whom and why | |
| POST | `/halt` | Halt the instance: stop every run, start nothing new | |
| POST | `/resume` | Lift a halt | |
| GET | `/drain` | Whether a drain is in force, and what it waits on | |
| POST | `/drain` | Restart when idle: start nothing new, exit once idle | |
| DELETE | `/drain` | Cancel a drain | |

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
| `relay_caller` | object | no | Who is speaking, asserted by a relay: `{ user_id, allowed, owner, name?, surface? }`. Only with the [relay token](#scopes); with any other token, or none, it is `403`. A caller with `allowed` and `owner` both false is `403`. See below |

**A relayed turn** (`relay_caller` with the relay token) is that person's turn, as on a chat
channel: a slash command is answered as the Discord channel would answer it for them, checked
against their `allowed`/`owner` standing and `[channels.discord] builtin_permission`, and never
reaches the model. Its answer comes back as the reply, with `provider: "command"` and zero
tokens (or a single `run_end` frame when streaming). Any other message runs as usual. Without
`relay_caller`, `/chat` is unchanged: a slash command goes to the model as text.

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

Stage and chat-swl both send `{ "message": "...", "session_id": "...", "stream": true }`.

**SSE** (`stream: true`): a `text/event-stream` of `data: <json>` frames, each `{ "t": <type>,
"v": <value> }`, each followed by a blank line. Comment lines (`: open`, `: keepalive`) keep the
connection alive through long prefills and tool calls; ignore them.

**Clients must ignore event types they don't know.** Stage and chat-swl both do, so a new event
type is a minor release, not a breaking change. Removing a stable type, or renaming or retyping
one of its stable fields, is breaking.

| `t` | `v` | Stable | Read by |
|-----|-----|--------|---------|
| `queued` | Number of turns ahead of this one. Sent first, only when the run had to wait | yes | Stage, chat-swl |
| `run_start` | `{ message }` | yes | Stage |
| `reasoning` | A chunk of thinking text (string) | yes | Stage, chat-swl |
| `token` | A chunk of reply text (string). A turn's text may come before a tool call, so it is not necessarily the answer | yes | Stage, chat-swl |
| `tool` | `[{ name, args }]`: calls about to run; `args` is a JSON string | yes | Stage, chat-swl |
| `tool_done` | `{ name, success, args, output }`. An image in `output` is a one-line summary such as `[image: PNG 1024×1024, 1.2 MB]`, not its data URL | yes | Stage |
| `inject` | A message injected into the run (`/interrupt`), a string | yes | Stage |
| `turn` | One finished model call: `{ model, input_tokens, output_tokens, duration_ms, content, thinking, tool_calls }` | the type yes; its fields are informational | Stage |
| `run_end` | `{ content, input_tokens, output_tokens, turns, duration_ms, aborted, awaiting, turn_limit_reached? }`. The last frame of a run that finished | yes, every field listed | Stage (all), chat-swl (`content`, `aborted`) |
| `error` | The error message (string). The last frame of a run that threw | yes | Stage, chat-swl |
| `repeat_warning` | Names of calls flagged as a likely loop | informational | |
| `tool_input` | `{ name, chars, path? }`: a tool call the model is still writing, before its `tool` frame. `chars` is how much of its arguments has streamed; `path` is its `path` argument, present once that has streamed in full. Never the arguments themselves. At most about four a second | informational | |
| `security` | A security notice: an egress block, injected instructions in tool output | informational | |

A turn with one tool call streams, in order: `queued` (only if it waited), `run_start`, then
`reasoning` / `token` chunks, `tool`, `tool_done`, `turn`, more `reasoning` / `token` and `turn`
frames, and finally `run_end`. The stream closes after `run_end` or `error`. `awaiting` is
`true` when the run parked on a question for its principal. `turn_limit_reached` is present
(`true`) only when the turn cap ended the run.

```bash
curl -s http://localhost:3000/chat \
  -H "authorization: Bearer $EGIRL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"message":"what did we work on yesterday?"}' | jq -r .content
```

### `GET /sessions`

Every session from every channel (CLI, chat channels, tasks, peers), not only ones made over the
API. [Paged](#pagination).

```json
{
  "sessions": [
    { "id": "web:k3x9", "channel": "web", "message_count": 12, "last_active_at": 1764300000000, "busy": false },
    { "id": "task:08ec3d1e", "channel": "task", "message_count": 0, "last_active_at": null, "busy": true }
  ],
  "next_cursor": null
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | The session id, for the other `/sessions/:id` routes and `POST /chat` |
| `channel` | string | Where it came from: `web`, `cli`, `api`, `discord`, `xmpp`, `telegram`, `matrix`, `task`, `peer`, ... |
| `message_count` | number | Messages in its history |
| `last_active_at` | number \| null | When it last had a message. `null` for a session nothing has been persisted for yet: a task's first run in progress, or any session with persistence off |
| `busy` | boolean | A run is going on it now |

Order: most recently active first, keyset on (`last_active_at`, `id`); sessions with no
`last_active_at` come last.

### `GET /sessions/:id/events`

Watch the run going on a session, whoever started it (a chat, a task, a peer, another device).
A `text/event-stream` in the same wire format as [`POST /chat`](#post-chat) with `stream: true`,
carrying the frames the run publishes from the moment you subscribe: `run_start` (only if it
hasn't started yet), `reasoning`, `token`, `tool_input`, `tool`, `tool_done`, `inject`, `turn`,
`repeat_warning`, `security`, and finally `run_end` or `error`, after which the stream closes.
Their `v` is as in the [`/chat` table](#post-chat). What the run said before you subscribed is
in `GET /sessions/:id`, or, for a client that was already watching, in the
[resume buffer](#resuming-after-a-dropped-connection).

| Query / header | Description |
|----------------|-------------|
| `follow=1` | Stay open across runs instead of closing after one. Feature `sessions.events.follow` |
| `Last-Event-ID` header, or `last_event_id=<id>` | Resume after this event id. Feature `sessions.events.resume` |

Two more types are only on this route:

| `t` | `v` | Stable |
|-----|-----|--------|
| `idle` | `null`. Nothing is running on the session. Without `follow`, the only frame (after any replay), and the stream closes | yes |
| `gap` | `null`. The `Last-Event-ID` you sent can't be resumed from: events after it are gone. Refetch `GET /sessions/:id`, then carry on with this stream | yes |

`queued` never appears here. Without `follow`, to watch a session across runs, subscribe again
after `run_end`, or when `GET /sessions` shows it `busy`.

**Following.** With `follow=1` the stream starts the same way (an `idle` frame first if nothing
is running) but doesn't close after `run_end` or `error`: it waits for the session's next run
and sends its frames too, until you disconnect. While nothing is on the wire it sends a
`: keepalive` comment every 15 seconds, so a phone or proxy doesn't time the connection out;
ignore it like any comment. (Without `follow`, the keepalive is the `/chat` stream's, every 4
seconds of quiet.)

#### Resuming after a dropped connection

In follow or resume mode (`follow=1`, or a `Last-Event-ID` header or `last_event_id`
parameter on the request), every frame on this route has an SSE `id:` line before its `data:`
line:

```
id: mf3k2a1-1042
data: {"t":"token","v":"Let me check."}
```

Ids are [opaque](#conventions): increasing per session, but compare them only for equality and
send back the last one you received. An `EventSource` does this for you on reconnect (the
`Last-Event-ID` header); on its first connect it can't set a header, so the
`last_event_id` query parameter does the same. A plain request (none of those) gets no `id:`
lines: its frames are bare `data:` lines, as on `/chat`, whose stream frames carry no ids.

Parse each frame line by line: collect its `data:` lines and ignore `id:`, `event:` and comment
lines. A reader that keeps only blocks starting with `data:` drops every frame that has an id.
Most clients read with `fetch` rather than `EventSource` (which can't send a bearer token), so
this is the client's job.

On a request with a last event id, the stream first replays the session's events published
after it, in order, then carries on live (then `idle` if nothing is running, and, without
`follow`, closes). Each session keeps a buffer of its **last 500 events, none older than 5
minutes**, whichever limit is reached first (`EVENT_BUFFER_MAX` and `EVENT_BUFFER_MS` in
`src/agent/session-events.ts`); a session's buffer is freed once its events age out, and when
the session is deleted. When the id is older than the buffer, from before a restart, or not one
this instance issued, the stream sends `gap` instead of a replay. A long run streams many
`token` frames, so a client that drops for a while mid-run is more likely to get `gap` than one
that drops between runs.

`idle` and `gap` carry the id of where the session's stream stands at that moment, so resuming
from them replays only what came later. A `gap` can occasionally arrive when nothing was
missed; refetching `GET /sessions/:id` is always safe.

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
tool calls) is a JSON string. An unknown id is `404 session not found`. chat-swl reads
`messages[].role` and `messages[].content` (both strings) and treats a 404 as an empty history.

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
Stage sends `{ "action": "abort" }` and reads `delivered`.

### `GET /sessions/:id/context`

How full the session's context window is: the same numbers `/context` prints in the terminal.

```json
{
  "session_id": "web:default",
  "utilization": 0.18,
  "context_length": 32768,
  "system_prompt_tokens": 4100,
  "message_count": 12,
  "message_tokens": 1800,
  "has_summary": false,
  "summary_tokens": 0,
  "available": 26868,
  "last_prompt_tokens": 5900,
  "context_managed_by": null,
  "thinking": null
}
```

Stable: `context_length` (number), `utilization` (0–1), `available` (number) and `thinking`
(the session's own level, or `null` when it follows config). Stage reads these four. The other
fields are informational.

`context_managed_by` is `"codex"` or `"antigravity"` when the operator is a hosted harness that runs
its own context window and compacts it automatically (`[operator] provider`), and `null` when
egirl manages the context. When it is set, `context_length`, `utilization` and `available` are
measured against egirl's estimate of the harness's window, not a limit egirl enforces: show
the manager name, for example "managed by Codex". `last_prompt_tokens` is what the
harness reported for its last call. New values may appear; treat unknown ones as managed.

### `POST /sessions/:id/compact`

Compacts the session now. Stage sends `{}` and passes the response through.

```json
{ "ok": true, "messages_before": 40, "messages_after": 6, "dropped": 34 }
```

`409` when the operator's harness owns its own context window (a Codex or Antigravity operator).

### `POST /sessions/:id/thinking`

| Field | Type | Description |
|-------|------|-------------|
| `level` | `"off"` \| `"low"` \| `"medium"` \| `"high"` \| `"default"` \| `null` | Required. `default` or `null` goes back to the configured level |

```json
{ "ok": true, "level": "low" }
```

`level` is `null` after a reset to default. The level applies to this session only. Stage sends
`off`, `low`, `medium` or `high`.

### `DELETE /sessions/:id`

Forgets the session, in memory and on disk.

```json
{ "ok": true, "deleted": true }
```

`deleted` is `false` when there was no such session.

### `GET /asks`, `POST /asks/:id/reply`, `POST /asks/:id/dismiss`

Every place this instance is waiting for a human, plus one-way notices such as task results.
An ask exists only while something waits on it, so the inbox's asks don't survive a restart (a
parked task does, and stays listed until it is answered).

```json
{
  "asks": [
    { "id": "ask1", "from": "riko", "question": "Ship it?", "asked_at": 1764300000000, "kind": "ask",
      "instance": "riko", "session_id": "task:7f3a", "asker": "report" },
    { "id": "ask2", "from": "riko", "question": "codex wants to use git push --force. ...",
      "asked_at": 1764300005000, "kind": "permission", "instance": "riko", "session_id": "web:phone",
      "asker": "code_agent:codex", "answers": ["allow", "deny"],
      "permission": { "backend": "codex", "tool": "item/commandExecution/requestApproval", "command": "git push --force",
        "input": { "command": "git push --force" }, "reason": "Push the rebased branch",
        "supervisor_reason": "User approval required by policy", "working_dir": "/home/nick/repo" } }
  ],
  "next_cursor": null
}
```

Stable: `id`, `from`, `question` and `kind`. Stage reads these four. `asked_at` is
informational. Without a console inbox the list is empty. [Paged](#pagination), oldest first,
keyset on (`asked_at`, `id`); the response also has `next_cursor`.

| `kind` | What waits | Raised by | Answer |
|--------|-----------|-----------|--------|
| `ask` | A run blocked on `report` mode `ask` (`[report] to = "console:..."`) | The operator | Free text, returned to the run as the supervisor's reply |
| `permission` | A code agent's gated permission request (`policy.ask_user` or `mode = "ask_user"`): only a human may approve it | `code_agent` (any backend) | `allow` or `deny` |
| `task_input` | A task parked as awaiting input | The task runner | Free text, run on the task's session; the task resumes from it |
| `notice` | Nothing: a one-way report | Task notifications | Dismiss |

Every entry also has:

| Field | Type | Description |
|-------|------|-------------|
| `instance` | string | The instance that is waiting (`[source] instance`) |
| `session_id` | string \| null | The session that is waiting: the one whose `code_agent` call asked, the one that ran `report`, or `task:<id>`. `null` when unknown |
| `asker` | string | What is asking: `report`, `code_agent:<backend>`, or `task:<name>` |

A `permission` entry adds `answers` (`["allow", "deny"]`) and `permission`: `backend` (`codex`,
`opencode`, `acp` including Antigravity), `tool` and `command` (string or `null`; `command` when the request
is to run one), `input` (the tool's arguments as the agent sent them), `reason` (the agent's own
description of the request), `supervisor_reason` (why the supervisor sent it up instead of
deciding) and `working_dir`. A `task_input` entry adds `task`: `{ id, name }`, its `id` is
`task:<task id>`, and its `question` is the last thing the task said.

`POST /asks/:id/reply` with `{ "reply": "yes" }` → `{ "ok": true, "delivered": true }`, by kind:

- `ask`: the reply goes back to the run. `delivered: false` means the asker had stopped waiting;
  the ask is cleared either way.
- `permission`: `reply` is `"allow"` or `"deny"` (`yes`/`approve` and `no`/`reject` also work;
  anything else is `400` and the request keeps waiting). `allow` lets the code agent go ahead,
  `deny` refuses that one action and the agent carries on without it. `allow` needs the admin
  token or an `admin` device: from a `chat` device it is `403` and the request keeps waiting
  (`deny` works from either; with no auth configured, both work). A request nobody answers
  within `[permission_supervisor.escalation] timeout_ms` (default 10 minutes) leaves the list and
  follows `on_unanswered`: `continue` (default) refuses it and the agent carries on without it,
  `halt` stops the agent with a resumable result. The first answer wins: a second reply, or one
  after the timeout, is `404`. `delivered: false` means the agent had already stopped waiting.
- `task_input`: the reply runs on the task's session as `POST /chat` would, and the task resumes
  from it. The response comes once the run is queued, not when it ends. A task that is no
  longer waiting is `404`.

A gone ask is `404` with an `error` Stage shows.

`POST /asks/:id/dismiss` with `{}` → `{ "ok": true }`. `ok` is `false` when there was no such
ask. A dismissed `permission` counts as unanswered and follows `on_unanswered`. A `task_input` isn't
dismissed here (`ok: false`); answer it, or pause the task.

Each new `ask` and `permission`, and each task that parks, sends one Web Push (when push is set
up). The encrypted payload, for a service worker to read:

```json
{ "kind": "permission", "ask_id": "ask2", "session_id": "web:phone", "instance": "riko",
  "title": "riko: approval needed", "body": "A code agent is waiting for you to allow or deny." }
```

`body` carries the question or command only with `[push] include_text = true`
([configuration](configuration.md#web-push)). A subscription without keys gets a contentless
push. Notices don't push.

### `GET /info`

What this process is.

```json
{
  "name": "riko",
  "api": { "version": 1, "features": ["chat.stream", "sessions", "sessions.events", "sessions.events.follow", "sessions.events.resume", "asks", "tasks", "memory", "openai", "peer", "pagination"] },
  "model": "qwen3.8-27b",
  "contextLength": 32768,
  "context_managed_by": null,
  "thinking": "low",
  "peers": 1,
  "mcp": ["witchgrid"],
  "tools": { "files": true, "exec": false, "browser": false, "codeAgent": true, "...": "..." }
}
```

Stable, all read by Stage except `api`:

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | The instance's name |
| `api` | object | `{ version, features }`, below. Read by Rundel |
| `version` | object | `{ release, commit, started_at }`: the build this process runs (`commit` is the short git commit read at startup, `null` when unknown) and when the process started (epoch ms). Read by Rundel to see which processes are stale |
| `model` | string \| null | `[local] model` |
| `contextLength` | number \| null | `[local] context_length` |
| `context_managed_by` | string \| null | `"codex"` or `"antigravity"` when `[operator] provider` is a hosted harness that manages its own context; `null` when egirl does. Not read by Stage |
| `thinking` | string \| null | The configured thinking level |
| `peers` | number | How many peers are configured |
| `mcp` | string[] | MCP server names. Names only, never commands, URLs or secrets |
| `tools` | object \| null | The `[tools]` switches, keyed by their existing camelCase names (`files`, `exec`, `git`, `github`, `browser`, `process`, `codeAgent`, ...). Values are booleans except `screenshot` (`"auto"` or a boolean) |

`api.version` (number) is the major version of this HTTP API: 1 through egirl 1.x.
`api.features` (string[]) lists what works on this instance; a feature that is absent is
unavailable, and its routes answer `503` or an empty list. New feature names can appear in a
minor release; ignore ones you don't know.

| Feature | Present when | Routes |
|---------|--------------|--------|
| `chat.stream` | Always | `POST /chat` with `stream: true` |
| `sessions` | Always | `GET /sessions` and the `/sessions/:id` routes |
| `sessions.events` | Always | `GET /sessions/:id/events` |
| `sessions.events.follow` | Always | `follow=1` on `GET /sessions/:id/events` |
| `sessions.events.resume` | Always | Event ids and `Last-Event-ID` on `GET /sessions/:id/events` |
| `asks` | The console inbox is wired (`egirl api`) | `/asks`: questions, permission requests, parked tasks |
| `tasks` | Tasks are on | `/tasks` |
| `memory` | The instance has memory | `/memory` |
| `openai` | Always under `egirl api` | `/v1/models`, `/v1/chat/completions` |
| `peer` | Always | `/peer/identity`, `/peer/message` |
| `push` | Web Push is set up | The console's `/push/*` routes |
| `pagination` | Always | `limit` and `cursor` on the list routes ([Pagination](#pagination)) |
| `pairing` | `egirl api` (a device store is wired) | `POST /pair` and device tokens ([Pairing a device](#pairing-a-device)) |
| `halt` | `egirl api` | `GET /halt`, `POST /halt`, `POST /resume` |
| `drain` | `egirl api` | `GET /drain`, `POST /drain`, `DELETE /drain` |

Stage checks `tools.browser`, `codeAgent`, `exec`, `files`, `git`, `github` and `process` for
`=== true` to decide whether an instance is locked down. A key in `tools` keeps its name and type
through 1.x; new keys can appear.

Every other `/info` field (`instance`, `persona`, `profile`, `theme`, `workspace`, `endpoint`,
`auxiliary`, `memory`, `embeddings`, `codeAgent`, `report`, `permissions`) is informational, may
change in any 1.x.

### `GET /memory`

Query: `q` (required). [Paged](#pagination): `limit` defaults to 10.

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
  ],
  "next_cursor": "WzAuODIsImRlcGxveS1ob3N0Il0"
}
```

Best match first. The pages cut one ranking of the best 500 matches, keyset on (`score`,
`key`), so a walk ends after 500 results. Without embeddings the search is keyword-only.
`503 memory disabled` when the instance has no memory.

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

**`GET /tasks`**: query `status` filters by status. Returns `{ "tasks": [ ... ], "next_cursor": null }`.
[Paged](#pagination), newest first, keyset on (`created_at`, `id`).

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

`POST /v1/chat/completions` follows OpenAI's request and response shapes. A standard request
(`model`, `messages`, `stream`) gets the answer in `choices[0].message.content`, or with
`stream: true` as `data:` chunks carrying `choices[0].delta.content`, then `data: [DONE]`.
These rules apply:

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

### `GET /halt`, `POST /halt`, `POST /resume`

The ripcord: one switch that stops the instance from doing anything on its own, kept in the
workspace (`halt.db`) so it survives a restart and holds for every process on the workspace
(`serve`, `api`, the terminal). The process stays up, so it can be resumed from here, from chat
(`/resume`) or from the terminal. `POST /halt` takes an optional `{ "reason": "..." }`;
`POST /resume` takes the same. All three answer with the switch as it stands:

```json
{ "halted": true, "at": 1765900000000, "by": "api", "reason": "runaway spend", "source": "local" }
```

| Field | Type | Description |
|-------|------|-------------|
| `halted` | boolean | Whether the instance is halted |
| `at` | number \| null | When the switch last changed (epoch ms); `null` if it never has |
| `by` | string \| null | Who changed it: `api`, `cli`, `discord:<user id>`, a chat surface's name |
| `reason` | string \| null | Why, when one was given |
| `source` | string | `local`: this instance's own principal. Room is left for a fleet-wide source |

Halting interrupts every run in flight (chat turns, API sessions, background tasks, and any
code agent they launched) and starts nothing new: the task runner, the heartbeat and the mailbox
poll stand still, and `POST /chat`, `POST /v1/chat/completions`, `POST /peer/message`,
`POST /tasks/:id/run` and a reply to a parked task answer `503` saying the instance is halted.
Tasks are not marked failed or paused: a task interrupted by the halt keeps its status, and a
task that came due meanwhile runs once after resume. Mailbox messages stay unread until then.
Admin routes: a `chat` device gets `403`.

### `GET /drain`, `POST /drain`, `DELETE /drain`

Restart when idle, for updating an instance without guessing when it is idle. Draining closes
the same doors as a [halt](#get-halt-post-halt-post-resume) (no new chat turn, task run, mailbox
read, discovery pass, and `503` on the run-starting routes, saying the instance is restarting for
an update) but stops nothing: what is running finishes. Each supervised process on the
workspace (`serve`, `api`) then exits `0` once it has been idle for two seconds (no agent run, no
task run, no code agent), and its supervisor starts it again on the new code. That needs a
supervisor that restarts a clean exit: see
[Running an instance as a service](configuration.md#running-an-instance-as-a-service). The
terminal (`egirl cli`) is not drained.

On chat, an allowed user who writes while the process drains is told it is restarting and to
send the message again (a chat turn cannot be replayed after the restart); anyone else hears
nothing. A reply that answers a running turn's question still reaches it. `/drain [reason]` and
`/drain cancel` do the same from chat or the terminal, for allowed users; `/status` shows a drain.

`POST /drain` takes `{ "timeout_s": 600, "reason": "..." }`, both optional; `timeout_s` defaults to
3600. A drain that has not found a process idle by then gives up: that process carries on as
normal and logs a warning. Nothing is killed. `DELETE /drain` cancels. All three answer with:

```json
{
  "active": true, "draining_here": true, "generation": 3,
  "requested_at": 1765900000000, "deadline": 1765903600000, "by": "api", "reason": "update",
  "outcome": null, "ended_at": null, "waiting_on": [41230, 41231]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `active` | boolean | A drain is in force: requested, not ended, deadline not passed |
| `draining_here` | boolean | The process answering is draining |
| `generation` | number | Counts drain requests on this workspace; `0` if there never was one |
| `requested_at`, `deadline` | number \| null | When it was asked for, and when it gives up |
| `by`, `reason` | string \| null | Who asked, and why |
| `outcome` | string \| null | How it ended: `restarted`, `cancelled` or `timed_out`; `null` while open |
| `ended_at` | number \| null | When it ended |
| `waiting_on` | number[] | Pids of the processes it still waits on |

**The respawn does not drain again.** A drain applies only to a process started at or before
`requested_at`; the restarted process started after it, so it ignores it. The drain closes
(`restarted`) once none of the processes it applied to is alive, and a newer request is a new
`generation`. A halt holds through a drain: a halted process is idle, so it restarts, and it
comes back halted.

`GET /info` has `version: { release, commit, started_at }`: the build this process runs (the
commit is read from git at startup, `null` when unknown) and when it started, so a fleet view can
tell which processes are still on old code. Admin routes: a `chat` device and the relay token
get `403`.

## Console API (not covered by semver)

These routes serve the bundled [web console](#web-console). They can change in any release,
including a patch release. Don't build on them.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` (`Accept: text/html`) | The console page |
| GET | `/manifest.webmanifest`, `/sw.js` | PWA manifest and service worker |
| GET | `/push/key` | Web Push public key |
| POST, DELETE | `/push/subscribe` | Add or remove a push subscription |
| POST | `/push/test` | Send a test notification |
| GET | `/prompt` | The composed system prompt for a session |
| GET | `/peers` | Configured peers and whether each answers |
| GET | `/growth` | Skills, the skill ledger, working-memory size |
| GET | `/tasks/:id/history` | A task and its runs, newest first: `{ task, runs, next_cursor }`. [Paged](#pagination) like the public lists, 8 runs by default |

`GET /traces` queries the trace store. It is internal: nothing in egirl calls it, and it can
change or go away in any release.

## Web console

Open `http://host:3000/` in a browser. It is a single page served by the API itself: chat with
live reasoning and tool calls, a session picker covering every channel, the system prompt,
context usage, memory search, tasks, peers, and questions the agent is waiting on you to answer. With a token
set, the page asks for it and keeps it in the browser's local storage.

The console can be installed as an app (PWA) and can get Web Push notifications. Push needs no
configuration; to share one key pair, and so one subscription, across instances, see
[Web Push](configuration.md#web-push).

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
