# Built-in Tools Reference

egirl ships with ~50 built-in tools across 8 categories that the agent can invoke during conversations. Tools are registered in the `ToolExecutor` at startup and described in the system prompt so the model knows how to use them.

| Category | Count | Tools |
|----------|-------|-------|
| File ops | 4 | `read_file`, `write_file`, `edit_file`, `glob_files` |
| Commands | 1 | `execute_command` |
| Memory | 6 | `memory_search`, `memory_get`, `memory_set`, `memory_delete`, `memory_list`, `memory_recall` |
| Git | 5 | `git_status`, `git_diff`, `git_log`, `git_commit`, `git_show` |
| GitHub | 12 | `gh_pr_list`, `gh_pr_view`, `gh_pr_create`, `gh_pr_review`, `gh_pr_comment`, `gh_issue_list`, `gh_issue_view`, `gh_issue_comment`, `gh_issue_update`, `gh_ci_status`, `gh_branch_create`, `gh_release_list` |
| Browser | 11 | `browser_navigate`, `browser_click`, `browser_fill`, `browser_snapshot`, `browser_screenshot`, `browser_select`, `browser_check`, `browser_hover`, `browser_wait`, `browser_eval`, `browser_close` |
| Tasks | 8 | `task_add`, `task_propose`, `task_list`, `task_pause`, `task_resume`, `task_cancel`, `task_run_now`, `task_history` |
| Delegation | 1 | `code_agent` — drive the configured code agent (the primary tool) |
| Peers | 2 | `peer_message`, `peer_list` — agent-to-agent messaging with other egirl instances |
| Rooms | 1 | `post_to_room` — start a conversation in a shared Discord room, when `[[rooms]]` is set |
| Images | 2 | `generate_image`, `edit_image` — OpenAI-Images-API servers, when `[image_gen]` has backends |
| Other | 5 | `screenshot`, `web_research`, `web_search`, `calculate`, `run_code` |

## Tool Architecture

```
Agent Loop
    │
    ▼
ToolExecutor.executeAll(toolCalls, cwd)
    │
    ├─→ Tool 1: execute(params, cwd) → ToolResult
    ├─→ Tool 2: execute(params, cwd) → ToolResult
    └─→ Tool N: execute(params, cwd) → ToolResult
```

All tool calls within a single response are executed concurrently via `Promise.all`. Each tool receives its parameters as a `Record<string, unknown>` and the current working directory.

### ToolResult

Every tool returns:

```typescript
interface ToolResult {
  success: boolean
  output: string
  isImage?: boolean              // true for screenshot results
}
```

Errors are returned as `{ success: false, output: "..." }` — tools never throw.

---

## read_file

Reads text files, optionally a range of lines. Image files (PNG, JPEG, GIF, WebP) come back as images the model can see.

**Source:** `src/tools/builtin/read.ts`, images in `src/tools/builtin/read-image.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path (relative to cwd or absolute) |
| `start_line` | number | No | Starting line number (1-indexed, inclusive) |
| `end_line` | number | No | Ending line number (1-indexed, inclusive) |

**Behavior:**
- Relative paths are resolved against the working directory
- When line range is specified, output includes line numbers: `42: line content`
- Returns full file content when no range is specified

**Image files:**
- An image is recognised by its magic bytes, not its name: a `.png` that holds text reads as text, and a misnamed PNG still reads as an image
- The result is the image itself (`isImage`, a `data:image/...;base64,` URL): an image block for a Claude operator, an `inputImage` for Codex, and an image in the following user turn for the local loop
- Scaled down so the long side is at most 1568 px, with ImageMagick (`magick`/`convert`) or ffmpeg, whichever is installed (the same resizer the `screenshot` tool uses). JPEG stays JPEG; anything else that is resized becomes PNG. WebP is always converted to PNG when a resizer exists, since llama.cpp cannot decode WebP. The file on disk is never changed
- With no resizer, an image goes as it is, unless it is over 5 MB: then the call fails with a message saying so rather than sending it
- On an instance whose model cannot see images (a local endpoint that reports no vision), the result is text instead: `Image file: <path>, <W>x<H> <FORMAT>, <size>. This model can't view images.` When the endpoint does not say, images are sent
- `start_line` / `end_line` on an image is an error; read it without them
- Takes a path only; attachment handles go to `edit_image`

**Example:**
```json
{"name": "read_file", "arguments": {"path": "src/index.ts", "start_line": 1, "end_line": 20}}
```

---

## write_file

Write content to a file. Creates the file and parent directories if they don't exist.

**Source:** `src/tools/builtin/write.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path (relative to cwd or absolute) |
| `content` | string | Yes | Content to write |
| `create_directories` | boolean | No | Create parent directories (default: `true`) |

**Behavior:**
- Overwrites the file if it already exists
- Creates parent directories by default (`mkdir -p`)
- Returns character count on success

**Example:**
```json
{"name": "write_file", "arguments": {"path": "output.txt", "content": "Hello, world!"}}
```

---

## edit_file

Edit a file by replacing an exact text match with new text.

**Source:** `src/tools/builtin/edit.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path (relative to cwd or absolute) |
| `old_text` | string | Yes | Exact text to find (must match exactly, including whitespace) |
| `new_text` | string | Yes | Replacement text |

**Behavior:**
- The `old_text` must match exactly — no regex or fuzzy matching
- If the text is not found, returns `success: false` so the model can re-read the file and retry
- If multiple occurrences are found, returns an error asking for more context to make the match unique
- Only replaces the first occurrence

**Example:**
```json
{"name": "edit_file", "arguments": {"path": "src/config.ts", "old_text": "const PORT = 3000", "new_text": "const PORT = 8080"}}
```

---

## execute_command

Run a shell command and return its output.

**Source:** `src/tools/builtin/exec.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `command` | string | Yes | Shell command to execute |
| `working_dir` | string | No | Working directory (defaults to cwd) |
| `timeout` | number | No | Timeout in milliseconds (default: 30000) |

**Behavior:**
- Runs via `child_process.spawn` with `shell: true`
- Inherits the current environment variables
- stdout and stderr are captured separately
- On timeout, the command's whole process group gets `SIGTERM` (then `SIGKILL` after a grace period) and partial output is returned. That includes anything it started in the background with `&` or `nohup`: a background job survives only if its call returns before the timeout (no `sleep`, `wait` or `tail -f` in the same call), or if it was started under `setsid`. When the timed-out command contains a background `&`, the output says so; `process_start` is the better tool where it is offered
- Exit code 0 = success, anything else = failure

**Example:**
```json
{"name": "execute_command", "arguments": {"command": "git status", "timeout": 10000}}
```

---

## glob_files

Find files matching a glob pattern.

**Source:** `src/tools/builtin/glob.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `pattern` | string | Yes | Glob pattern (e.g., `**/*.ts`, `src/**/*.js`) |
| `dir` | string | No | Directory to search in (defaults to cwd) |

**Behavior:**
- Uses `Bun.Glob` for pattern matching
- Only returns files (not directories)
- Results are newline-separated file paths relative to the search directory

**Example:**
```json
{"name": "glob_files", "arguments": {"pattern": "**/*.test.ts"}}
```

---

## memory_search

Search stored memories using hybrid search (keyword + semantic similarity).

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | Yes | Search query — keywords, questions, or natural language |
| `limit` | number | No | Maximum results (default: 10) |

**Behavior:**
- Uses hybrid search by default (30% FTS weight, 70% vector weight)
- Returns formatted results with key, relevance score, and content preview
- If no memories match, returns "No memories found"
- Requires the memory system to be initialized (embeddings configured)

**Example:**
```json
{"name": "memory_search", "arguments": {"query": "user's preferred editor", "limit": 5}}
```

---

## memory_get

Retrieve a specific memory by its exact key.

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | string | Yes | Exact memory key |

**Behavior:**
- Returns the full memory content for the given key
- If the memory has an associated image, includes the image path
- Returns `success: false` if the key doesn't exist

**Example:**
```json
{"name": "memory_get", "arguments": {"key": "user_preferred_editor"}}
```

---

## memory_set

Store a new memory or update an existing one.

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | string | Yes | Unique identifier (e.g., `"user_name"`, `"project_goal"`) |
| `value` | string | Yes | Content to remember |

**Behavior:**
- Generates an embedding vector automatically if embeddings are configured
- Overwrites existing memory with the same key
- Logs the operation to the daily log file
- Key naming convention: use descriptive, hierarchical names like `"meeting_2024-01-15"` or `"preference_editor"`

**Example:**
```json
{"name": "memory_set", "arguments": {"key": "user_timezone", "value": "UTC+1 (Berlin)"}}
```

---

## memory_delete

Delete a memory by its exact key. Use this to remove outdated or incorrect information.

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | string | Yes | Exact memory key to delete |

**Behavior:**
- Deletes the memory entry and its embedding vector
- Returns `success: false` if the key doesn't exist
- Requires the memory system to be initialized

**Example:**
```json
{"name": "memory_delete", "arguments": {"key": "old_project_goal"}}
```

---

## memory_list

List all stored memories with their keys, content types, and previews.

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `limit` | number | No | Maximum number of memories to list (default: 50) |

**Behavior:**
- Returns all stored memories with key, type, and content preview
- Useful for browsing what has been remembered
- Requires the memory system to be initialized

**Example:**
```json
{"name": "memory_list", "arguments": {"limit": 20}}
```

---

## memory_recall

Recall memories from a specific time period. Use this for temporal queries like "what did we discuss last week" or "what decisions were made this month".

**Source:** `src/tools/builtin/memory.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `since` | string | Yes | Start of time range (ISO date like `"2025-01-15"`, or relative like `"7 days ago"`, `"last week"`, `"this month"`) |
| `until` | string | No | End of time range (ISO date or relative expression). Defaults to now. |
| `query` | string | No | Optional search query to further filter results within the time range |
| `category` | string | No | Filter by category: `general`, `fact`, `preference`, `decision`, `project`, `entity`, `conversation` |
| `limit` | number | No | Maximum results (default: 20) |

**Behavior:**
- Parses relative time expressions (`"7 days ago"`, `"last week"`, `"this month"`, `"yesterday"`) and ISO dates
- When `query` is provided, runs a filtered semantic search within the time range
- When only `since` is provided, returns all memories from that time period
- Can filter by memory category for scoped recall
- Requires the memory system to be initialized

**Example:**
```json
{"name": "memory_recall", "arguments": {"since": "last week", "query": "deployment decisions"}}
```

---

## context_remaining

How full the context window is. Only offered when context rollover is on (`conversation.context_rollover`, or any unbounded task run). Run by the agent loop itself, not the shared tool executor.

**Source:** `src/agent/rollover.ts`

No parameters.

**Behavior:**
- Reports the last prompt's token count against the configured window, the distance to the checkpoint nudge (80%), and that automatic rollover follows when the conversation no longer fits

**Example:**
```json
{"name": "context_remaining", "arguments": {}}
```

---

## new_context

Roll over to a fresh context window as soon as the current tool batch completes. Only offered when context rollover is on. Run by the agent loop itself, not the shared tool executor.

**Source:** `src/agent/rollover.ts`, record built in `src/agent/handoff.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `handoff` | string | No | What the agent is doing right now and the very next step, 1-5 lines. Carried verbatim into the fresh window. |

**Behavior:**
- The whole history is replaced by one mechanically built record: operator inputs verbatim, supervisor replies to `report` asks, the tool batch just executed (including this call's result), and the handoff text — no summary, no LLM call
- Older assistant prose and consumed tool results are retired; the transcript stays append-only in the conversation store and `session_search` reaches all of it
- Applied atomically after the batch, so nothing is answered twice or not at all

**Example:**
```json
{"name": "new_context", "arguments": {"handoff": "Parser handles 3 fields; next: the optional trailer."}}
```

---

## request_extension

Ask for more time before a bounded task run's deadline. Only offered inside bounded task runs (and only with `[tasks] extensions = true`); run by the agent loop itself, not the shared tool executor. The runner grants it only on evidence of progress since the run started or the last grant — at least one artifact action (`write_file`, `edit_file`, `git_commit`, a shell `git commit`/`git push`) or 3 distinct successful tool calls, and no repeat-detector trip — capped by `max_extensions` and `max_extension_ratio`. See [background-tasks.md](background-tasks.md#deadlines-resume-extension-clean-stop).

**Source:** `src/tasks/task-controls.ts`, policy in `src/tasks/extensions.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `minutes` | number | Yes | Minutes requested |
| `reason` | string | Yes | Why the time is needed |
| `remaining` | string | Yes | The steps still left |

---

## end_task

Stop a bounded task run now, with no further model turns. `done` completes the run with the summary as its result; `blocked` completes it with a `[Blocked]` result (a oneshot is paused, not retried); `abandoned` records a failure that is never retried. Only offered inside bounded task runs.

**Source:** `src/tasks/task-controls.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `status` | string | Yes | `done`, `blocked` or `abandoned` |
| `summary` | string | Yes | What was done; for blocked/abandoned, why |

---

## screenshot

Capture a screenshot of the current display.

**Source:** `src/tools/builtin/screenshot.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `display` | string | No | Display to capture (default: primary) |
| `region` | object | No | Region to capture: `{ x, y, width, height }` |

**Behavior:**
- Tries screenshot tools in order: `grim` (Wayland) → `scrot` (X11) → `maim` (X11) → `gnome-screenshot`
- Returns base64-encoded PNG as a data URL
- Supports region capture for `grim`, `scrot`, and `maim`
- Cleans up temporary files after capture
- Requires a display server and at least one screenshot tool installed

**Example:**
```json
{"name": "screenshot", "arguments": {"region": {"x": 0, "y": 0, "width": 1920, "height": 1080}}}
```

---

## web_research

Fetch a URL and return its text content. Useful for reading web pages, documentation, and API responses.

**Source:** `src/tools/builtin/web-research.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | Yes | The URL to fetch (must start with `http://` or `https://`) |
| `timeout` | number | No | Request timeout in milliseconds (default: 15000) |

**Behavior:**
- Validates that the URL starts with `http://` or `https://`
- Follows redirects automatically
- HTML responses are stripped of tags and converted to plain text (scripts, styles removed)
- JSON responses are pretty-printed for readability
- Content exceeding 50,000 characters is truncated
- On timeout, returns an error with the elapsed time

**Example:**
```json
{"name": "web_research", "arguments": {"url": "https://example.com/api/docs", "timeout": 10000}}
```

---

## web_search

Search the web via a SearxNG instance. Pairs with `web_research` for a search-then-read flow.

**Source:** `src/tools/builtin/web-search.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | Yes | The search query |
| `num_results` | number | No | Max results to return (default: 10, max: 25) |
| `categories` | string | No | Comma-separated SearxNG categories (`general`, `news`, `it`, `science`). Default: `general` |
| `timeout` | number | No | Request timeout in milliseconds (default: 15000) |

**Behavior:**
- Requires `[searxng] url` in `egirl.toml` to be configured; otherwise the tool is not registered
- Sends a Bearer token from `SEARXNG_API_KEY` if set
- Returns a numbered list of title/URL/snippet entries
- Truncates combined output at ~20,000 characters

**Example:**
```json
{"name": "web_search", "arguments": {"query": "SearxNG JSON API format", "num_results": 5}}
```

---

## calculate

Evaluate arithmetic exactly. On by default and safe on a [public instance](public-instance.md): it does no I/O, so it is how an instance with `exec` off computes.

**Source:** `src/tools/builtin/calculate.ts` (evaluator in `calculate-parser.ts`)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `expression` | string | Yes | One or more statements, separated by newlines or `;` |

**Behavior:**
- Operators `+ - * / %` (modulo), `^` or `**` (power, right-associative; `-2^2` is `-4`), parentheses
- Functions `sqrt abs round(x, digits) floor ceil min max log ln log10 log2 exp sin cos tan` (radians); constants `pi`, `e`
- `name = expr` stores a value for later statements in the same call
- A hand-written parser, no `eval`: names resolve only to the functions, constants and variables above
- Results are shown to 12 significant digits (`0.1 + 0.2` gives `0.3`)
- Errors (unknown name, division by zero, overflow, syntax with its position) return `success: false`; input is capped at 500 characters

**Example:**
```json
{"name": "calculate", "arguments": {"expression": "rate = 0.05; 1000 * (1 + rate)^10"}}
```
Returns:
```
rate = 0.05 → 0.05
1000 * (1 + rate)^10 → 1628.89462678
```

---

## run_code

Run a short program in a sandbox and return what it prints. It is for exact answers that need real computation `calculate` can't do: loops, enumeration, search, number theory, big integers, parsing. Off by default. With no network and no host files it is safe on a [public instance](public-instance.md), where `exec` is off.

**Source:** `src/tools/builtin/run-code/` (languages in `languages.ts`, sandbox in `sandbox.ts`)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `code` | string | Yes | The complete program; print what you want back |
| `language` | string | No | One of `[run_code] languages` (default: the first) |

**Behavior:**
- Runs under bubblewrap (`bwrap`, Linux only) with every namespace unshared: no network, a read-only `/usr`, `/bin` and `/lib`, an empty `/tmp`, and a scratch `/work` deleted afterwards. `/home`, `/root` and the rest of `/etc` are not there
- Limits: `timeout_ms` wall clock (default 10s), `memory_mb` address space (default 512), 64 MB per written file, 20,000 characters per output stream
- A non-zero exit or a timeout returns `success: false` with whatever was printed and the reason
- Checked at startup: without `bwrap`, without user namespaces, or with no interpreter for any configured language, the tool is not registered and the log says why
- Languages come from a fixed table in `languages.ts` (binary, arguments, extension, extra read-only paths). `python` and `hemlock` today; a new language is one entry there

**Example:**
```json
{"name": "run_code", "arguments": {"code": "n = 1234567\ns = bytearray([1]) * n\ns[0] = s[1] = 0\nfor i in range(2, int(n ** .5) + 1):\n    if s[i]: s[i*i::i] = bytearray(len(range(i*i, n, i)))\nprint(sum(i for i in range(n) if s[i]))"}}
```
Returns:
```
56381686561
```

---

## generate_image

Generate images on an OpenAI-Images-API server (the lab's Qwen-Image and SDXL boxes,
`sd-server`, LocalAI, OpenAI) or Google's Gemini Nano Banana models (`provider = "gemini"`).
Registered only when [`[image_gen]`](configuration.md#image_gen) has at least one backend. Works
the same on the local loop and on Claude and Codex operators, which get it with egirl's other
tools.

**Source:** `src/tools/builtin/image-gen.ts` (HTTP client in `image-api.ts` and `image-gemini.ts`)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prompt` | string | Yes | What to draw, in the style the backend's description asks for |
| `backend` | string | No | Backend name; default `[image_gen] default`, else the first backend |
| `size` | string | No | `"WxH"`, `"auto"`, a resolution tier (`"512"`, `"1K"`, `"2K"`, `"4K"`, `"8K"`), an aspect ratio (`"16:9"`), or `"<ratio> <tier>"` (`"16:9 2K"`). OpenAI backends convert ratios/tiers to `WxH` (`16:9` → `1024x576`); Gemini backends send `aspectRatio` and `imageSize` natively |
| `n` | integer | No | Images to make, 1-4 (default 1; more is capped at 4) |
| `seed` | integer | No | Extension: a fixed seed; omitted means random |
| `steps` | integer | No | Extension: sampling steps (OpenAI backends) |
| `negative_prompt` | string | No | Extension: what to avoid (OpenAI backends) |
| `guidance` | number | No | Extension: guidance scale (OpenAI backends) |

**Behavior:**
- OpenAI backends: `POST {endpoint}/v1/images/generations` with `response_format: "b64_json"`, the backend's `model` when configured, and a Bearer token when `api_key_env` is set. Gemini backends (`provider = "gemini"`): `POST {endpoint}/v1beta/models/{model}:generateContent` with `responseModalities: ["IMAGE"]`, `x-goog-api-key`, and `imageConfig`, skipping interim `thought: true` draft images and fanning `n > 1` out in parallel
- The tool description lists every backend with its `description`, so the model knows how each wants to be prompted
- Each image is decoded and saved as `<workspace>/images/<backend>-<time>-<random>-<i>.<png|jpg|webp>` (the directory a Codex operator's own images go to). The result names the saved paths and, when the server sends the optional `schneewolf` block, the model, seed, size, steps and time it took
- The saved images are named at the end of the run's reply as `![generated image](<path>)` unless the reply already shows them: Discord uploads them as attachments, the terminal and the HTTP API show the path
- Failures are tool errors, never a crash: the server's OpenAI `error.message` with the HTTP status, a timeout (`timeout_ms`, default 300 s), a response with no `b64_json`, or a server that cannot be reached
- The request waits with the shared tool lock released, so a minute-long generation does not hold up other sessions

**Example:**
```json
{"name": "generate_image", "arguments": {"prompt": "A cat-girl on a crescent moon, neon sign reading 'egirl'", "size": "16:9", "seed": 42}}
```
Returns:
```
Generated 1 image with qwen (model qwen-image-2.1, seed 42, size 1344x768, 30 steps, 57.0s):
images/qwen-mx6vz311-93cdf0-1.png
egirl attaches them to your reply automatically.
```

---

## edit_image

Edit or restyle existing images on an image server: the same backends and options as
`generate_image`, plus the input images. Registered when at least one backend has `edits = true`
(the default); its description and `backend` list only those backends.

**Source:** `src/tools/builtin/image-gen.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prompt` | string | Yes | The edit to make |
| `images` | string[] | Yes | Attached-image handles (`img1`, `img2`, ...) or image file paths, workspace-relative or absolute (an earlier result under `images/`, say) |
| `backend`, `size`, `n`, `seed`, `steps`, `negative_prompt`, `guidance` | | No | As for `generate_image` |

**Behavior:**
- OpenAI backends: `POST {endpoint}/v1/images/edits` as `multipart/form-data` (one input goes as an `image` part, several as `image[]` parts, with the other fields as form fields). Gemini backends: `POST {endpoint}/v1beta/models/{model}:generateContent` with the prompt and each input image as a base64 `inlineData` part
- Images the user attached (POST /chat `images`, Discord attachments) are saved per session and named by handle in the turn, so `img1` is the picture just sent
- File paths go through the same path sandbox and sensitive-file checks as `read_file`. Where `[tools] files` is off (a [public instance](public-instance.md)) only handles are accepted: a path could name another session's attachment
- A backend with `edits = false` is refused; results are saved and attached as for `generate_image`

---

## peer_message

Send a message to another egirl agent (a "peer") and wait for its reply. The peer runs the message through its own agent loop — its own memory, tools, and machine — and the loop's final reply is returned. See [peers.md](peers.md) for the protocol.

**Source:** `src/tools/builtin/peers.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `peer` | string | Yes | Name of a configured peer (case-insensitive) |
| `message` | string | Yes | The message — must be self-contained, the peer doesn't share conversation context |
| `timeout_ms` | number | No | Max wait for the reply (default: the peer's configured `timeout_ms`, usually 120000) |

**Behavior:**
- Requires at least one `[[peers]]` entry in `egirl.toml`; otherwise the tool is not registered
- Sends the `egirl-peer/1` envelope with this instance's name as `from`
- Sends a Bearer token from `EGIRL_PEER_<NAME>_TOKEN` if set
- A timeout returns a failure but the peer's side of the conversation persists — asking again later continues it
- Truncates replies at ~30,000 characters

**Example:**
```json
{"name": "peer_message", "arguments": {"peer": "luna", "message": "Is the staging deploy green on your box?"}}
```

---

## message_principal

Message the person this instance works for, on the fixed chat address in [`[principal]`](configuration.md#principal). Works from any run: a chat turn, a scheduled task, a mailbox job, an API session. For something the principal needs to know or decide now, or when they asked to be messaged; routine progress goes in `report`, a notify or a task result.

**Source:** `src/principal/tool.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `message` | string | Yes | The message, self-contained: the principal does not see the conversation |
| `mode` | string | No | `notify` (default): send and return. `ask`: send and wait for the reply |

**Behavior:**
- Registered only when `[principal] to` is set. There is no target parameter
- The message is a card: `Message from <name>` (or `Question from <name>`), the text, and where it came from: `task "<name>"`, `mailbox: <sender>, thread <id>`, or `session <id>`
- When sending to `to` fails, `fallback` is tried
- On a Discord channel target with `[principal] mention` set, the message leads with `<@id>` and pings only that user; no other mention in the text (users, roles, `@everyone`, `@here`) pings anyone
- At most `max_per_hour` messages per rolling hour for the instance, across its processes; over that, nothing is sent and the tool says so
- Refused while the instance is halted
- `ask` waits through the same reply broker as `report`; unanswered, it tells the agent to save its state and end the run, which parks it as awaiting input with the reply seeding the next run

**Example:**
```json
{"name": "message_principal", "arguments": {"message": "The nightly backup failed twice: disk full on /srv. Free space or skip tonight?", "mode": "ask"}}
```

---

## post_to_room

Start a conversation in a shared Discord room from [`[[rooms]]`](configuration.md#rooms-and-team): a handoff or review request someone should see, a question to a specific agent that benefits from the human watching, the standup. Not for chatter, and not for replying in a conversation the agent is already in (it just replies there). Works from any run: a chat turn, a task, a mailbox job, an API session.

**Source:** `src/rooms/tool.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `room` | string | Yes | One of the configured room names (an enum in the schema) |
| `message` | string | Yes | The message, self-contained: readers have not seen the conversation |
| `mention` | string[] | No | `[team] members` to ping, by name. Absent from the schema when no members are configured |
| `new_thread_title` | string | No | Post, then open a thread from the post with this title |
| `thread` | string | No | Post into this existing thread instead. Its parent must be the room's channel |

**Behavior:**
- Registered only when at least one `[[rooms]]` entry survives validation and the process has a Discord bot token
- An unknown room or an unknown `mention` name is refused; nothing is sent
- Each mention becomes `<@id>` at the start of the message. `allowed_mentions` is `{ parse: [], users: [<those ids>] }`, so `@everyone`, `@here`, roles and other users in the text ping nobody
- `thread` is looked up on Discord first; one whose parent is not the room's channel (another room's thread, another channel's, or not a thread) is refused, so a thread id cannot reach a channel that is not configured
- `thread` and `new_thread_title` together are refused
- Long messages are split at Discord's 2000-character cap; only the first part carries the mentions and may ping
- Returns the message id, the thread id (new or given) and a jump URL
- At most `max_per_hour` posts per room per rolling hour, for the instance across its processes; over that, nothing is posted and the tool says so
- Refused while the instance is halted or the process is draining for a restart
- Each post is logged at INFO with the room, thread, mentions and length
- A room cannot be the agent's own home channel (`allowed_channels` / `passive_channels`): it already replies there normally
- For a mentioned agent to answer, the room must be in that agent's `team_channels`

**Example:**
```json
{"name": "post_to_room", "arguments": {"room": "reviews", "message": "PR #360 adds post_to_room. Could you review the thread check in src/rooms/tool.ts?", "mention": ["emma"], "new_thread_title": "Review: post_to_room"}}
```

---

## peer_list

List configured peer egirl agents and check whether each one is currently reachable (via `GET /peer/identity`, 5s timeout per peer).

**Source:** `src/tools/builtin/peers.ts`

No parameters.

**Example:**
```json
{"name": "peer_list", "arguments": {}}
```

---

## git_status

Show the current git repository state: branch name, staged changes, unstaged changes, and untracked files.

**Source:** `src/tools/builtin/git.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `repo_dir` | string | No | Repository directory (defaults to cwd) |

**Behavior:**
- Shows current branch name
- Categorizes changes into staged, modified (unstaged), and untracked
- Returns "clean working tree" when there are no changes
- Detects if the directory is not a git repository

**Example:**
```json
{"name": "git_status", "arguments": {}}
```

---

## git_diff

Show git diff output. Can show staged changes, unstaged changes, or diff between references.

**Source:** `src/tools/builtin/git.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `staged` | boolean | No | Show staged (cached) changes instead of unstaged (default: false) |
| `files` | string[] | No | Limit diff to specific file paths |
| `ref` | string | No | Diff against a specific ref (branch, tag, commit hash). Overrides staged flag. |
| `context_lines` | number | No | Number of context lines around changes (default: 3) |
| `repo_dir` | string | No | Repository directory (defaults to cwd) |

**Behavior:**
- Includes both stat summary and patch output
- Large diffs are truncated to protect context window (20,000 char limit)
- Returns "No differences found" when clean

**Example:**
```json
{"name": "git_diff", "arguments": {"staged": true}}
```

---

## git_log

Show recent commit history in a compact format.

**Source:** `src/tools/builtin/git.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `count` | number | No | Number of commits to show (default: 10, max: 50) |
| `ref` | string | No | Branch, tag, or commit to show history for (default: HEAD) |
| `file` | string | No | Show only commits that touch this file path |
| `oneline` | boolean | No | Ultra-compact one-line-per-commit format (default: false) |
| `repo_dir` | string | No | Repository directory (defaults to cwd) |

**Behavior:**
- Default format: hash, author, date, message
- Oneline format: hash and message only
- Supports filtering by file path

**Example:**
```json
{"name": "git_log", "arguments": {"count": 5, "oneline": true}}
```

---

## git_commit

Stage files and create a git commit. Does NOT push.

**Source:** `src/tools/builtin/git.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `message` | string | Yes | Commit message |
| `files` | string[] | No | Files to stage before committing. Use `["."]` to stage everything. |
| `repo_dir` | string | No | Repository directory (defaults to cwd) |

**Behavior:**
- Stages specified files before committing (if provided)
- Checks that there are staged changes before committing
- Returns the new commit hash and message on success
- Does not push to any remote

**Example:**
```json
{"name": "git_commit", "arguments": {"message": "Fix heartbeat schedule parsing", "files": ["src/tasks/schedule.ts"]}}
```

---

## git_show

Show the contents of a specific commit: message, author, date, and diff.

**Source:** `src/tools/builtin/git.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `ref` | string | No | Commit hash, branch, or tag to show (default: HEAD) |
| `file` | string | No | Show only changes to this file in the commit |
| `repo_dir` | string | No | Repository directory (defaults to cwd) |

**Behavior:**
- Shows full commit metadata (hash, author, date, message) plus stat and patch
- Large diffs are truncated to protect context window
- Supports filtering to a specific file

**Example:**
```json
{"name": "git_show", "arguments": {"ref": "HEAD~1"}}
```

---

## code_agent

Delegate a coding task to an autonomous code agent. Backends are Claude Code via the `@anthropic-ai/claude-agent-sdk`, Codex via the local interactive `codex` CLI, or OpenCode via a locally-spawned `opencode serve` HTTP server.

**Source:** `src/tools/builtin/code-agent/`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task` | string | Yes | A clear description of the coding task to perform |
| `working_dir` | string | No | Working directory for the task (defaults to configured workspace) |
| `images` | string[] | No | Attached-image handles (`img1`, ...) or image file paths to show the agent; defaults to the images attached to the current user message |
| `resume_session` | string | No | Continue a previous session (`provider:id`, as printed in a timeout report); `task` becomes the next instruction |

**Behavior:**
- Launches Claude Code using the Agent SDK's `query()` function, Codex using its interactive terminal UI through a PTY, or OpenCode by spawning `opencode serve` and driving it over HTTP
- The code agent has full filesystem and command execution access
- Provider, permission mode, model, and max turns are configured in `[channels.code_agent]` in `egirl.toml`; `[channels.claude_code]` remains a backward-compatible fallback
- For Codex, egirl runs the interactive CLI and asks the local model to answer numbered trust, permission, and clarification prompts
- For OpenCode, egirl routes each structured permission event from the server's SSE stream through the local model supervisor
- Images reach Codex as `localImage` inputs; Claude Code and OpenCode get the file paths listed under the task and open them themselves. An unknown handle or missing file fails the call before any agent starts
- Default timeout is 5 minutes; on timeout the session is aborted and the result is a timeout report (recent actions, last agent message, bounded git status/diff stat, session to resume) — see [When the code agent times out](code-agent.md#when-the-code-agent-times-out)
- Returns the agent's final result with metadata (turns, cost, duration, session ID)
- If the agent completes without producing a result, returns `success: false`

**Example:**
```json
{"name": "code_agent", "arguments": {"task": "Split src/agent/loop.ts into loop + chat + background, keeping public exports unchanged"}}
```

---

## GitHub Tools

GitHub tools are created via `createGitHubTools(config)` in `src/tools/builtin/github/index.ts`. They require a `GITHUB_TOKEN` environment variable. Repository owner and repo are auto-detected from the git remote when not specified.

### gh_pr_list

List pull requests for a GitHub repository.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `state` | string | No | Filter by PR state: `open`, `closed`, `all` (default: `open`) |
| `head` | string | No | Filter by head branch |
| `base` | string | No | Filter by base branch |
| `limit` | number | No | Max results (default: 10, max: 30) |
| `owner` | string | No | Repository owner (auto-detected from git remote) |
| `repo` | string | No | Repository name (auto-detected from git remote) |

### gh_pr_view

View detailed PR information: title, description, reviews, check status, and file changes.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | PR number |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_pr_create

Create a new pull request. The head branch must already be pushed to the remote.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `title` | string | Yes | PR title |
| `head` | string | Yes | Head branch name |
| `base` | string | No | Base branch (default: `main`) |
| `body` | string | No | PR description |
| `draft` | boolean | No | Create as draft (default: `false`) |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_pr_review

Submit a review on a pull request.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | PR number |
| `event` | string | Yes | Review action: `APPROVE`, `REQUEST_CHANGES`, `COMMENT` |
| `body` | string | No | Review comment (required for `REQUEST_CHANGES` and `COMMENT`) |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_pr_comment

Add a comment to a pull request.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | PR number |
| `body` | string | Yes | Comment text |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_issue_list

List issues for a GitHub repository.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `state` | string | No | Filter: `open`, `closed`, `all` (default: `open`) |
| `labels` | string | No | Comma-separated label names |
| `assignee` | string | No | Filter by assignee username |
| `sort` | string | No | Sort by: `created`, `updated`, `comments` (default: `updated`) |
| `limit` | number | No | Max results (default: 10, max: 30) |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_issue_view

View detailed issue information including body and recent comments.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | Issue number |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_issue_comment

Add a comment to a GitHub issue.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | Issue number |
| `body` | string | Yes | Comment text |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_issue_update

Update a GitHub issue: change state, labels, assignees, or title.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `number` | number | Yes | Issue number |
| `state` | string | No | Set state: `open`, `closed` |
| `title` | string | No | New title |
| `labels` | string[] | No | Replace all labels |
| `assignees` | string[] | No | Replace all assignees |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_ci_status

Check CI/workflow status for a git ref (branch, tag, or commit SHA).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `ref` | string | No | Git ref to check (default: HEAD branch) |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_branch_create

Create a new branch on the GitHub remote.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `branch` | string | Yes | Name for the new branch |
| `from` | string | No | Source ref to branch from (default: `main`) |
| `owner` | string | No | Repository owner |
| `repo` | string | No | Repository name |

### gh_release_list

List recent releases for a GitHub repository.

**Source:** `src/tools/builtin/github/release.ts`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `owner` | string | No | Repository owner (auto-detected from git remote) |
| `repo` | string | No | Repository name (auto-detected from git remote) |
| `limit` | number | No | Maximum number of releases to return (default: 5, max: 30) |

**Behavior:**
- Lists releases with tag name, title, publish date, author, and URL
- Flags draft and pre-release entries
- Includes the first 3 lines of each release body as a summary
- Repository owner/repo are auto-detected from the git remote when not specified

---

## Browser Tools

Browser tools are created via `createBrowserTools(manager)` in `src/tools/builtin/browser.ts`. They use Playwright for browser automation with accessibility-based element targeting. Requires `playwright` to be installed (`bunx playwright install`).

**Targeting format:** Elements are targeted using `"role/Name"` for ARIA roles (e.g., `"button/Submit"`, `"link/Home"`), `"text:value"` for text content, `"label:value"` for form labels, `"placeholder:value"`, `"testid:value"`, `"title:value"`, or `"css:selector"` as an escape hatch.

### browser_navigate

Navigate the browser to a URL. Returns a text snapshot of the page content.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | Yes | URL to navigate to (must start with `http://` or `https://`) |

### browser_click

Click an element on the page using accessibility targeting.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref (e.g., `"button/Submit"`, `"link/Home"`) |

### browser_fill

Fill a form field using accessibility targeting.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref (e.g., `"textbox/Email"`, `"label:Password"`) |
| `value` | string | Yes | Text to fill into the field |

### browser_snapshot

Get a text snapshot of the current page content.

*No parameters.*

### browser_screenshot

Take a screenshot of the current browser page for visual analysis.

*No parameters.*

### browser_select

Select an option from a dropdown/select element.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref (e.g., `"combobox/Country"`) |
| `value` | string | Yes | Option value or label to select |

### browser_check

Check or uncheck a checkbox element.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref (e.g., `"checkbox/Remember me"`) |
| `checked` | boolean | No | Check (`true`) or uncheck (`false`) (default: `true`) |

### browser_hover

Hover over an element.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref (e.g., `"button/Menu"`) |

### browser_wait

Wait for an element to become visible on the page.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `target` | string | Yes | Element target ref to wait for |
| `timeout` | number | No | Max wait time in ms (default: 30000) |

### browser_eval

Evaluate a JavaScript expression in the browser page context.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `expression` | string | Yes | JavaScript expression to evaluate |

### browser_close

Close the browser. It relaunches automatically on the next browser action.

*No parameters.*

---

## Task Tools

Task tools are created via `createTaskTools(store, runner, maxActiveTasks, getContext, options)` in `src/tools/builtin/tasks.ts`. They manage the [background task framework](background-tasks.md).

### task_add

Create a new background task that activates immediately.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | Yes | Short identifier (e.g., `"watch-ci-main"`) |
| `description` | string | Yes | What this task does |
| `prompt` | string | Yes, unless `remind` | Agent prompt to execute each run |
| `kind` | string | Yes | Task type: `scheduled`, `event`, `oneshot` |
| `at` | string | No | `oneshot` only: run once at this time instead of now (grammar below) |
| `remind` | string | No | With `at`, no `prompt`: a reminder, sent verbatim at that time with no model run |
| `interval` | string | No | Run interval: `"30m"`, `"2h"`, `"1d"` (scheduled only) |
| `cron` | string | No | Cron expression or time: `"0 9 * * MON-FRI"`, `"09:00"` (scheduled only) |
| `business_hours` | string | No | Restrict runs: `"9-17 Mon-Fri"`, `"business"` |
| `depends_on` | string | No | Task ID — runs after that task completes |
| `event_source` | string | No | Event source: `file`, `webhook`, `github`, `command` (event only) |
| `event_config` | object | No | Source-specific config (event only) |
| `workflow` | object | No | Workflow definition for deterministic execution |
| `notify` | string | No | Notification: `always`, `on_change`, `on_failure`, `never` (default: `on_change`) |
| `max_runs` | number | No | Max runs (`null` = unlimited) |
| `memory_context` | string[] | No | Memory keys to pre-load |
| `memory_category` | string | No | Category filter for proactive retrieval |

The tool description tells the model to use `at` when someone asks to be reminded, or when it needs to come back to something at a specific time.

**`at`: once at a time.** A small fixed grammar, no natural-language parsing:

| Form | Example | Meaning |
|------|---------|---------|
| absolute | `2026-12-22 09:00`, `2026-12-22 09:00:30` | that wall time in the instance's timezone |
| ISO | `2026-12-22T09:00` | the same; with `Z` or `±HH:MM` (`2026-12-22T09:00-05:00`) it is that exact instant |
| relative | `in 2h`, `in 90m`, `in 3d`, `in 1h 30m`, `in 1 week` | an exact duration from now (units `m`, `h`, `d`, `w` and their spelled-out forms) |
| day + time | `tomorrow 09:00`, `today 17:00` | that wall time on that day |

- The timezone is the instance's: the one the process runs in (`TZ`), the same zone the system prompt's date line names and cron schedules use. The lab runs `America/New_York`.
- Wall times follow daylight saving: `tomorrow 09:00` across the March change is 09:00 EDT, 23 hours away. A wall time the clocks skip (`02:30` on the spring-forward night) is refused; one the clocks repeat in the fall is its first pass. Relative times are exact durations, so `in 1d` across the change lands at a different clock hour.
- Refused: more than a minute in the past, more than a year ahead, and `at` on a `scheduled` task (use `cron` for a repeating time). `business_hours` and `depends_on` cannot be combined with `at`.
- The result echoes the resolved time with weekday and zone (`Due: Sat 2026-12-19 17:00 EST`) so a misread shows.
- At most `[tasks] max_pending_at` (default 50) timed tasks may be pending at once.

**`remind`: a reminder.** At the due time the text goes verbatim to the principal through the same line as `message_principal` (the `[principal]` address, its mention and fallback), labelled `[reminder] <task name>` with who set it, from where and when. With no `[principal]`, or when no principal address will send, it goes to the task's channel (the conversation it was created in). With neither, `task_add` refuses it. A reminder counts against `[principal] max_per_hour`; over the limit it waits 10 minutes and tries again (late, never dropped). A reminder may not have a `prompt`; without `remind`, an `at` task is a wake-up that runs its prompt.

**Late.** If the instance was down, halted or draining at the due time, the task runs once when it can, and says so: a reminder is labelled `[reminder, 2h late] …`; a wake-up's prompt opens with a note naming the due time and how late it is.

### task_propose

Propose a task for user approval. Stays inactive until approved via reaction (Discord) or command (CLI).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | Yes | Short identifier |
| `description` | string | Yes | What this task does |
| `prompt` | string | Yes | Agent prompt |
| `kind` | string | Yes | Task type: `scheduled`, `event`, `oneshot` |
| `reason` | string | Yes | Why this task would be useful |
| `interval` | string | No | Run interval (scheduled only) |
| `cron` | string | No | Cron expression (scheduled only) |
| `at` | string | No | `oneshot` only: due time once approved (as `task_add`) |
| `event_source` | string | No | Event source (event only) |
| `event_config` | object | No | Source-specific config (event only) |
| `notify` | string | No | Notification mode (default: `on_change`) |
| `max_runs` | number | No | Max runs |

### task_list

List background tasks, optionally filtered by status. A timed one-shot shows its due time and whether it is a `reminder` or a `wake`: `Due: Sun 2026-12-20 09:00 EST (reminder)`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `status` | string | No | Filter: `active`, `paused`, `proposed`, `done`, `failed` |

### task_pause

Pause an active background task.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Task ID to pause |

### task_resume

Resume a paused background task. Clears failure tracking.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Task ID to resume |

### task_cancel

Delete a background task permanently.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Task ID to cancel |

### task_run_now

Trigger a task to run immediately, regardless of schedule.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Task ID to run |

### task_history

Show recent run history for a task.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Task ID |
| `limit` | number | No | Number of runs to show (default: 5) |

---

## Adding Custom Tools

Tools implement the `Tool` interface from `src/tools/types.ts`:

```typescript
interface ToolDefinition {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, { type: string; description: string; [key: string]: unknown }>
    required?: string[]
  }
}

interface Tool {
  definition: ToolDefinition
  execute(params: Record<string, unknown>, cwd: string): Promise<ToolResult>
}
```

Register tools with the executor:

```typescript
const executor = createToolExecutor()
executor.register(myCustomTool)
```

Tool definitions are included in the system prompt and formatted according to the Qwen3 tool calling spec (see [tool-format.md](tool-format.md)).
