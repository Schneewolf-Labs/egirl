# Changelog

## 1.1.1 — 2026-12-26

### Added

- **Attach workspace videos to Discord replies (#366).** Agents can attach `.mp4`, `.webm`, and
  `.mov` files from their workspace using `![alt](path)`, behind the same realpath containment
  guard as images. Per-file upload caps now follow the guild's boost tier (10/10/50/100 MiB, or
  10 MiB for DMs, minus a 256 KiB margin) instead of a fixed 8 MiB limit, and oversized workspace
  files leave an explicit size note in the message rather than silent literal markdown.

### Fixed

- **Abort and drain orphaned tool calls when a hosted turn ends or crashes (#368).**
  `execute_command` now honors `ctx.signal` with the same process-group `SIGTERM` → `SIGKILL`
  escalation used for timeouts. `HostedSession` passes a per-turn `AbortSignal` into tool calls
  and aborts/drains in-flight calls when `drive()` exits or crashes, releasing `SessionMutex`
  and preventing orphaned subprocesses from running until timeout. `AntigravityOperator` now
  closes its loopback MCP bridge before tearing down the ACP transport and logs any orphaned jobs.

- **Improve Discord outbound Markdown formatting (#367).** Normalizes unsupported Discord
  constructs across all outbound Discord paths (replies, slash commands, REST outbound,
  `post_to_room`, and switchboard live replies): renders compact link-free GFM tables as aligned
  box-drawn monospace blocks and wider/link-bearing tables as bullet lists, converts deep headings
  and LaTeX math to readable Discord text/Unicode, unwraps local `file://` links while keeping
  image/video embeds intact, and preserves indentation across split code blocks and nested lists.

- **Stop sending Discord background notices to the literal `'dm'` target (#365).** Selects the
  first `passive_channels` entry (or first non-`dm` allowed channel) as Discord's default target,
  and routes explicit `'dm'` targets (including existing stored tasks) to `owner_users[0]` on both
  gateway and REST outbound paths instead of failing with `50035 channel_id: Value "dm" is not snowflake`.

## 1.1.0 — 2026-12-22

### Added

- **Instant interactive CLI startup & lazy command loading.** `egirl cli` now renders the banner
  and `✦ you` prompt immediately (~85ms) while workspace bootstrap, SQLite stores, skills,
  `/props` probing, MCP connections, and dependency health checks warm up in the background.
  All commands, config loading (for pre-config commands like `--version` and `--help`), and heavy
  SDKs (`@modelcontextprotocol/sdk`, `@agentclientprotocol/sdk`) are lazy-loaded, cutting
  `egirl --version` from ~165ms to ~25ms. Pass `--timing` to print per-phase startup timings to
  stderr.

- **Single-binary compilation (`bun run build:bin`).** Bundles `egirl` into a standalone native
  binary at `dist/egirl` via `bun build --compile` (keeping optional channels external).

- **Auto-detected repository verification (`code_agent` `verify: "auto"`).** Passing
  `verify = "auto"` to `code_agent` auto-detects the project's test/check runner (Bun, npm,
  Cargo, Go, pytest, or Make `test:` target) and runs it after the agent finishes.

- **Keyless Gemini / Nano Banana image generation on the Antigravity operator (`[operator] image_generation = true` or keyless `[[image_gen.backends]] provider = "gemini"`).**
  On an `[operator] provider = "antigravity"` instance, either setting `image_generation = true`
  under `[operator]` or configuring a `provider = "gemini"` backend (Google's default endpoint)
  without a `GEMINI_API_KEY` automatically routes Gemini image generation through Antigravity's
  built-in `generate_image` tool using the Antigravity Google sign-in — no API key needed.
  Other operators (or a Gemini backend with an API key or custom endpoint) continue to call the
  Gemini REST API. Generated images are saved to `<workspace>/images/`, attached to the reply,
  and passed as a path note into the next resumed turn. See
  [configuration](docs/configuration.md#image-generation-antigravity).

- **Gemini / Nano Banana image generation (`[[image_gen.backends]] provider = "gemini"`).**
  `generate_image` and `edit_image` now talk to Google's Nano Banana models over Gemini's
  `generateContent` REST API alongside OpenAI-Images-API servers. A minimal `provider = "gemini"`
  backend defaults to `https://generativelanguage.googleapis.com`, `gemini-nano-banana-3`, and
  `GEMINI_API_KEY` (all overridable, so `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`,
  `gemini-3-pro-image`, `gemini-2.5-flash-image`, or a custom proxy work the same way). `size`
  also accepts resolution tiers (`512`, `1K`, `2K`, `4K`, `8K`) and `<ratio> <tier>` (`16:9 2K`),
  passed natively via `imageConfig` on Gemini; interim `thought: true` draft images are skipped,
  safety blocks and text-only refusals surface as tool errors, and `n > 1` runs parallel calls.
  See [configuration](docs/configuration.md#image_gen).

- **Save attached images for tools (`[inbound_images] save_dir`, `keep`).** A text-only model
  could only be told it was sent an image it can't view, so a tool that works on photos (an MCP
  image editor, `run_code`) had nothing to work on. With `save_dir = "uploads"` each image a
  person attaches on Discord is downloaded once and written to
  `<workspace>/uploads/<yyyymmddThhmmssZ>-<8 hex>.<ext>` (name generated, extension from the
  magic bytes), and the turn carries one `[image attached: uploads/….png]` line per image. A
  model that can see still gets the image itself as well; an image sent mid-turn is saved and
  its path handed to the running turn. `keep` (default 50) prunes the oldest saved images. A
  `save_dir` outside the workspace is refused at load with a warning. Unset, nothing changes.
  See [docs/configuration.md](docs/configuration.md#inbound_images).

- **A real off switch for memory (`[memory] enabled = false`).** Turning off
  `proactive_retrieval`, `auto_extract` and `[tools] memory` still left startup opening
  `memory.db` and building the embeddings client. With `enabled = false` (top level or per
  profile) no memory store or embeddings client exists at all: no recall, no extraction, no
  `memory_*` or `working_memory` tools whatever `[tools] memory` says, and startup logs
  `Memory: off ([memory] enabled = false)`. `/info` reports `memory: false` and
  `embeddings: null`. For a bot serving several people, where one shared store leaked one
  user's facts to another. Default stays on. See
  [docs/configuration.md](docs/configuration.md#memory).

- **Discord DM allow-list (`[channels.discord] dm_users`).** A separate list of who may DM her,
  same format as `allowed_users` (including `"*"`). Set, a DM is handled only when its author is
  in both lists, so `allowed_users = ["*"]` with `dm_users = ["<id>"]` answers anyone in her guild
  channels but only that one person by DM. It also gates slash commands, button presses and
  answers to her asks in a DM. Unset (the default), nothing changes: `allowed_users` decides DMs.
  Startup logs a `DMs allowed:` line when it is set.

- **Discord team rooms (`team_channels`, `max_bot_hops`).** Several egirl bots, each in its own
  process, can now talk to each other in a channel (or a thread under it) their human watches.
  There, other bots' messages are read as context instead of dropped; she answers only an explicit
  `<@id>` mention, from an allowed human or another bot, and her turn carries who is in the room,
  how to mention them and what was said since she last spoke, attributed per author. A hop limit
  (default 6 bot turns since an allowed human spoke, counted from the channel's history) stops a
  bot-to-bot loop with one note until a human speaks. Bot messages outside team rooms are still
  ignored. Discord replies now never ping @everyone, @here or roles.

- **Configurable auto-recall match-quality gate (`[memory] min_match_quality`) and env overrides.**
  Proactive memory recall now checks raw FTS+vector `matchQuality` (`min_match_quality`, default
  `0.25`, env `EGIRL_MEMORY_MIN_MATCH_QUALITY`) alongside the composite `score_threshold` (default
  `0.35`, env `EGIRL_MEMORY_SCORE_THRESHOLD`), and only increments `access_count` for memories that
  pass both gates and fit the token budget — stopping unrelated recent or frequently-seen memories
  from riding recency/access inflation into every turn. Keyword-only hybrid searches (no embeddings
  or degraded fallback) now use the full normalized FTS score as `matchQuality` instead of scaling
  it down by `ftsWeight`.

- **The terminal tab says who is running and what she is doing.** `egirl cli` titles the tab
  `egirl - Juno` (the name under `## Name` in `IDENTITY.md`, else the instance name, else just
  `egirl`), `⏳ egirl - Juno` while a turn runs and `❓ egirl - Juno` while she waits on an answer
  at the terminal, so a background tab shows when it needs you. The previous title is pushed on
  the xterm title stack at start and popped on `/exit`, Ctrl-C, SIGTERM or a crash; terminals
  without the stack ignore it. Only on a real terminal (not piped, not `TERM=dumb`, never in
  `-m` / `--json` runs); off with `[cli] terminal_title = false` or `EGIRL_TERMINAL_TITLE=0`.

- **Edit and drop queued messages in the terminal.** A message typed while a turn runs is
  queued; until now the only fix for a typo in one was dropping the whole queue. ↑ on an empty
  line takes the most recent queued message back onto the line: Enter puts the edited text back
  where it was in the queue, Esc (or Ctrl-C) puts the original back unchanged. ↑ on that line is
  history as usual, and ↑ is history whenever nothing is queued or the line has text; the slash
  menu's own ↑/↓ win while it is open. While a turn runs with something queued, the empty line
  shows a dim `↑ edit queued · /queue to list`. `/queue` now ends with how to act on the list:
  `/queue edit N` (the same edit for any message, requeued at N), `/queue drop N` (shows what it
  dropped) and `/queue clear` (says how many); a number outside the queue names the valid range.
  `/queue ` opens a menu of the three.

- **`/context <size>` changes the context window while the instance runs.** Presets `16k 32k 48k
  64k 96k 128k`, any token count or `Nk`, and `default` to go back to `context_length`. It applies
  to every session from the next turn and lasts until restart, like `/think`: the point is to try
  a smaller window on a hosted endpoint, where a 128k window resends up to 128k every turn. It is
  refused below what the system prompt, tools and output reserve need and above the server's
  per-slot `n_ctx` (each reply names the limit); a hosted API has no known cap, so it is allowed
  with a note; a hosted operator (Claude, Codex, Antigravity) runs its own window and says so.
  Every budget (fitting, rollover, nudges, the final answer, `/context`, the CLI's context bar,
  `GET /sessions/:id/context`) reads the new size. `/context` without a size adds the window and
  where it came from (`64k · set by /context; config 128k`); in the terminal, `/context ` (and
  `/think `) open a menu of the choices with what each does, the current one marked. Discord's
  registered `/context` takes the size as its argument. The API's response shapes are unchanged;
  the operator's in-process status gains `contextSource` and `configuredContextLength`.

- **`/settings` is grouped and aligned.** "Now" (what a command set, each with the command that
  changes it, the context window with its source), "Model" (operator, model, endpoint without
  credentials, the window and the server's slot), and "At startup" (what needs a config edit and
  a restart), then the config-drift warning. Aligned columns; on a chat channel the reply is a code
  block so Discord and Matrix keep them aligned.

- **Progress while she writes a tool call.** A large `write_file` is minutes of argument tokens
  that are never shown, so the CLI looked frozen and then printed everything at once. The local
  provider (llama.cpp and a hosted OpenAI-compatible endpoint) now reports how far along a call
  is, from the server's `delta.tool_calls` and from a call written as `<tool_call>` text alike,
  at most about four times a second: the CLI status line reads `writing src/foo.ts · 12.3 KB`
  (or `writing code_agent call · 1.2k chars` for a call without a path) and is replaced when the
  call runs, the Discord status message says the same within its usual edit limit, and the
  session stream gets a new informational `tool_input` event (`{ name, chars, path? }`; see
  [the API](docs/api.md#post-chat)). The file's content itself is never shown while it streams.
  A Claude operator's tool calls now carry the path too.

- **The Discord bot's status shows what she is doing.** While any run in the process is live (a
  Discord turn, another channel's turn, a background task), the member list shows a coarse
  activity: "Thinking", "Writing", "Running a shell command", "Reading a file", "Checking GitHub",
  "Working in git", "Working with the code agent", and "Working" for any other tool. It goes back
  to idle when the last run ends, errors included. Presence is public to every server the bot is
  in, so the text is only a fixed phrase picked from the tool's name: never its arguments, a
  path, a URL or anything from the conversation. Updates go out at most once every 5 seconds,
  with the latest state always flushed. `[channels.discord.presence]` takes `enabled` (default
  false: presence is opt-in) and `idle_text` (default unset: plain online). The live status line
  on chat turns now also names GitHub (`gh_*`), process, `glob_files` and `run_code` tools
  instead of "using gh pr view".

- **Every message carries when it arrived.** Each message the principal sends reaches the model
  as `[Fri 2026-12-04 21:42 EST] ...`, in the machine's timezone (a zone with no short name
  shows its UTC offset), and is stored that way, so a session that runs for days shows the model
  how long ago each message came in. Applies on local, Claude and Codex operators and through
  every way in: chat channels, the API, tasks, and a message sent while a run is going, which
  gets its own time. Tool results and the loop's own nudges are not stamped, and a message is
  never stamped twice. `GET /sessions/:id` returns messages without the stamp, and memory
  extraction reads them without it. `[conversation] turn_timestamps = false` turns it off. See
  [configuration](docs/configuration.md#conversation).

- **She can look at image files.** `read_file` on a PNG, JPEG, GIF or WebP (by magic bytes,
  not name) returns the image for the model to see, scaled so its long side is at most 1568 px
  with ImageMagick or ffmpeg when either is installed; it used to return the bytes as text, a
  garbage blob that could blow the tool-result limit. Without a resizer an image over 5 MB is
  refused with a clear message. On a local endpoint without vision it returns a line naming the
  image's size and format instead. The local loop's image tool turn now reads "Image from the
  tool call above." rather than calling every image a screenshot. See
  [tools](docs/tools.md#read_file).
- **`generate_image` / `edit_image` speak stable-diffusion.cpp's dialect.** A backend with
  `extras = "sd_cpp"` sends `seed`, `steps`, `negative_prompt` and `guidance` as an
  `<sd_cpp_extra_args>` JSON block at the end of the prompt instead of as top-level fields,
  which `sd-server` silently ignores (a call with seed 7 ran with seed 42). The default,
  `"fields"`, is unchanged, and the agent passes the same tool parameters either way. See
  [configuration](docs/configuration.md#image_gen).
- **Image generation on your own image servers.** `[[image_gen.backends]]` names servers that
  speak the OpenAI Images API (the lab's Qwen-Image and SDXL boxes, `sd-server`, LocalAI,
  OpenAI) and gives the agent `generate_image`, plus `edit_image` for backends that take edits
  (multipart upload of attached images or workspace files). The tool description lists each
  backend with its `description`, so the model prompts each the way it wants; `size` takes
  `WxH`, `auto` or an aspect ratio, and `seed` / `steps` / `negative_prompt` / `guidance` pass
  through. Images are saved to `<workspace>/images/` and named at the end of the reply, so
  Discord attaches them as it does a Codex operator's images; the result reports the seed, size
  and time when the server sends them. Works on local, Claude and Codex operators. No backends,
  no tools. See [configuration](docs/configuration.md#image_gen).
- **A Codex operator can generate images again, if the instance asks for it.**
  `[operator] image_generation = true` (Codex only, off by default) keeps Codex's built-in
  `image_gen` tool, which the operator isolation switched off with everything else; no other
  isolation switch changes. Each image is saved to `<workspace>/images/` and named at the end of
  the reply as a markdown image, so Discord attaches it and the terminal prints its path, and
  the model learns where it went. Images count against the ChatGPT plan's image allowance.
- **She sees images you attach on Discord.** PNG, JPEG, GIF and WebP attachments go to the model
  with the message, as POST /chat `images` do: up to 4 per turn, 10 MB each, downloaded with a
  timeout. An image-only message starts a turn wherever text would, and a burst coalesced into
  one turn carries all its images. An image that cannot be had (over the cap, too large, a failed
  download) is named in the turn text instead of dropped. On a local endpoint that reports no
  vision nothing is downloaded and the model is told it was sent images it cannot view. An image
  sent mid-turn is not injected (the operator's inject takes text): the running turn gets the
  text and a note to send the image again afterwards. Other chat transports are unchanged; the
  download helper (`src/channels/inbound-images.ts`) is theirs to use later.

- **She can pin things in a Discord channel.** A `pin` tool, offered on Discord message turns
  (channels, threads and DMs), pins a decision, a link or a config change so the channel's pins
  become a running "what did we decide" list. `pin("message")` pins the message she is answering
  at once; `pin("reply")` (the default) pins her own reply once it is sent, by its first message
  when it is chunked or streamed. A turn that ends with only a reaction, is stopped or fails pins
  nothing. A pin Discord refuses (no Pin Messages permission, the channel's pin limit, a deleted
  message) never fails the turn: the tool result or a debug log says why, and nothing is ever
  unpinned. Works for local, Claude and Codex operators (a Codex thread started before this does
  not see the tool until `/reset`). `[channels.discord] pins = false` turns it off.

- **She can take work to a Discord thread.** When a conversation in a channel turns into real
  work (long logs, diffs, a multi-step task), a `thread` tool starts a public thread off the
  message she is answering, and the rest of that turn's reply goes there: whatever she streamed
  before the call stays in the channel, everything after lands in the thread, and so do the
  status line and any gated permission ask that turn's own work raises meanwhile (answer it with
  the buttons or by typing in the thread); an ask from anything else aimed at that channel, a task
  or cron run, stays in the channel. Follow-ups in a thread she started continue the parent
  channel's session, so she keeps the context she moved, and follow the parent's rules: passive in
  her home channel, a mention in an allowed one. Offered only on guild text and announcement
  channels, not in DMs or inside a thread. A thread that cannot be started (no Create Public
  Threads permission, no access to the channel, or the message already has a thread someone else
  started) never fails the turn: the reply stays in the channel and the tool says so. A turn that
  moves and then only reacts leaves a one-line note in the thread rather than an empty one. Works for local, Claude and
  Codex operators (a Codex thread started before this does not see the tool until `/reset`).
  `[channels.discord] threads = false` turns it off.

- **She can answer a Discord message with only a reaction.** "haha", "ok" or "thanks" no longer
  needs a text reply: a `react` tool, offered only on Discord message turns, puts one emoji on the
  message she is answering, and a turn that reacted and wrote nothing sends no message. That
  turn's working reaction comes down and no done reaction goes up, so "nothing to say" stays
  distinct from "finished". A reply of exactly one emoji becomes a reaction too. A message with a
  `?` always gets text: the tool still reacts, but the reply is still sent. An emoji that cannot be
  a reaction (not a single emoji, or one Discord rejects) is sent as text instead, and a failed
  reaction never fails the turn; failed turns keep the failed reaction and their error text. Works
  for local, Claude and Codex operators (a Codex thread started before this gets the one-emoji
  form only, until `/reset`). The local loop no longer nudges for text after a reaction that ends
  the turn. `[channels.discord] react_only_replies = false` turns it off; other transports are
  unchanged.

- **Discord acknowledgement reactions are configurable per persona.**
  `[channels.discord.reactions]` (or `[profiles.<name>.channels.discord.reactions]`) takes
  `working`, `done` and `failed` lists of emoji, unicode or custom `<:name:id>`; each message
  gets one picked at random from the state's list, so a persona can vary its reactions while
  the state stays readable at a glance. Defaults: 👀 🫡 🤔 while working, ✅ 👍 🙌 when done,
  ⚠️ 😵 🫠 on failure. `done = []` only removes the working reaction; `working = []` skips it;
  `failed` cannot be empty. Bad entries, and an emoji used by two states, are dropped at startup
  with a warning, and an emptied state falls back to its defaults; startup never fails over
  reactions. A reaction Discord rejects (an unknown custom emoji) is retried once with the
  state's default. The working reaction removed is now the one actually placed on that message.

- **Discord replies stream a paragraph at a time.** On Discord the answer goes out as it is
  written: each paragraph is sent once the next one starts, short ones (a heading, "Sure.") ride
  with the next, and a code block waits for its closing fence. Text written before a tool call
  ("let me check the repo…") goes out when the call starts. The end of the turn sends only what
  was not already sent, with Show work on the last message; reasoning is never streamed. A
  streamed paragraph takes the status message down, and the next tool call posts a fresh one
  below it. Works for local, Claude and Codex operators. `[channels.discord] stream_replies =
  false` keeps one reply per turn; `/tools` or `/think` output turns streaming off for that
  conversation. Other transports are unchanged; the buffering (`src/channels/reply-stream.ts`)
  is theirs to opt into. A long code block cut across messages now stays a valid block in each.

- **Discord buttons, files and plain posts.** A gated permission request on Discord is a
  question ("Can I run `npm publish` in `~/Projects/egirl`? It's gated: …") with Allow and Deny
  buttons; a press, or a typed yes/no, edits it to "✅ Allowed by Nick", "🚫 Denied by Nick",
  "⌛ No answer — denied and carried on" (or "stopped") or "Answered elsewhere" instead of posting
  "Allowed.". The status message gets a Stop button that stops the turn and leaves "⏹️ Stopped
  by Nick". A reply to a turn that used tools gets Show work, which shows that turn's tool calls
  privately to whoever pressed it (last 20 turns per conversation). Only `allowed_users` and
  `owner_users` can press. Code blocks over 40 lines and diffs go out as file attachments with a
  one-line reference. Task and heartbeat results, and `report` messages, are plain messages (a
  bold lead, then the text) instead of embeds. Other transports are unchanged.
- **A Claude operator takes messages mid-turn.** A message sent while a Claude operator's turn
  runs (a Discord or terminal interjection, `POST /sessions/:id/interrupt` with `action =
  "inject"`) now reaches Claude at its next step, as on the local and Codex operators, instead of
  queueing behind the turn. Each turn's prompt is an SDK input stream and the message goes down
  it; Claude Code presents it as the user's own mid-turn message. After the turn's result it
  queues as before.
- **`code_agent` results name human approvals.** When a gated request was answered by a human
  during the run (allow or deny), or went unanswered, the result ends with a line saying so and
  who answered: "During this run your principal was asked: allowed \`npm publish\` on
  discord:123 · \`gh release create\` went unanswered (denied, continued)." Works for every
  backend. Before, the approval wait was invisible to the operator.
- **Gated asks reach Discord from `egirl cli` and `egirl api`.** With
  `[permission_supervisor.escalation] to = "discord:<channel id>"`, both now post the request
  through Discord's REST API with the bot token (send-only, no gateway login). The reply is heard
  by `egirl serve` and handed over through `asks.db`, as Matrix already worked; with `serve` down
  the ask times out as unanswered.

- **Discord flows like a conversation.** A message sent while she is working on a reply in the
  same Discord conversation is handed to the running turn (👂) instead of waiting behind it;
  after the reply is written it queues as before (every operator, Claude included as of the
  entry above). A long turn shows one live status message ("working… searching the web · 3 steps ·
  0:42"), edited in place and deleted when the reply lands, in place of the tool-call lines,
  which are now off by default on Discord (`/tools on` restores them; other surfaces are
  unchanged). Discord sessions get a short system-prompt note to write like a person in a chat,
  and long replies split at paragraph breaks. A home channel (every message answered, no
  mention) is `passive_channels` plus `require_wake = false`, now documented.
- **Gated permission requests reach a human on chat and in the terminal.** Before, only
  `egirl api` had anyone to ask, so under `serve` and the CLI a gated request could never be
  approved. New `[permission_supervisor.escalation] to = "<channel>:<target>"` (default:
  `report.to` when it is a chat channel; a `peer:` value is refused at load) names the human:
  `serve` asks there, `api` asks the console and there, the interactive CLI asks at the terminal
  (`Allow? [y/N]`) and there when it is Matrix. The first answer wins and the others are
  withdrawn. Replies: `yes`/`y`/`allow`/`approve`/`ok` allow, `no`/`n`/`deny`/`reject` deny,
  anything else is a no. A reply is matched on the room, not the sender, but every transport
  drops senders off its allow list first: in a shared room any allowed user can answer, so with
  the allow list set to the principal alone only the principal can (docs/permissions.md).
- **The operator approves escalations; gated requests go to a human.** A judge `ask_user` (and
  `ask_user_below_confidence`) no longer dead-ends `code_agent` with "needs user approval": the
  run pauses and the result names the request, the supervisor's reason, the `resume_session`
  handle and an approval id. `code_agent` takes a new `approve` param: resuming with it allows
  that one request once (single use, that session only, 24h; `policy.deny` and gating still
  win). Claude, Codex and opencode return the full paused result; ACP, which cannot resume, says
  so. Requests matching `policy.ask_user` (or `mode = "ask_user"`) are gated: only a human may
  approve them, through `/asks` under `egirl api`, and the operator's `approve` is refused for
  them. New `[permission_supervisor.escalation]`: `timeout_ms` (default 600000) is how long a
  gated request waits, with the code agent's own timeouts paused meanwhile, and
  `on_unanswered` = `"continue"` (default: deny it, the agent carries on) or `"halt"` (stop,
  resumable).

### Changed

- **`@anthropic-ai/claude-agent-sdk` 0.3.289 → 0.3.337 (bundled Claude Code 2.1.337).** Claude
  Code 2.1.289 refused Claude Fable 5.2 (`400 … version 2.1.290 or newer is required`) and
  resolved the `fable` alias to Fable 5.1. With 0.3.337 a Claude operator or `code_agent` takes
  `model = "claude-fable-5-2"`, and `"fable"` resolves to Fable 5.2. Behavior changes from the SDK
  that reach egirl: a Claude `code_agent` run in `permission_mode = "auto"` now fails with an
  error when auto mode meets an action it can't check (`CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1`
  opts out); `/think off` runs as adaptive thinking on models that can't turn thinking off; and
  Claude Code's auto-compact now triggers near 400K tokens on most 1M-context models.

- **`/clear` clears the screen and never touches the queue.** Typed mid-turn it used to drop
  every queued message, silently, when what was usually wanted was a tidy screen (at the prompt
  it already cleared the screen). It now clears the terminal the same way at the prompt and
  mid-turn, and when messages are still queued says so in one line:
  `2 messages still queued · /queue clear drops them`. To drop the queue, use `/queue clear`.
  On chat channels `/clear` and `/queue` are still terminal-only.

- **The system prompt's date line names the timezone.** It reads `Current date: 2026-12-04
  (Friday), timezone America/New_York`. It stays day-granular, so the prompt cache still hits
  all day; the time of day rides on each message instead.

- **Repeated log lines collapse into counts.** An info, warn or error line identical to one
  logged less than its repeat window ago (2 h for info, 30 min for warn and error) is counted
  instead of printed, so a 30-minute heartbeat or a failing 2-minute poll no longer buries a long
  `serve` log. A repeat that keeps happening gets a `… still happening: ×N since … (last …)`
  line every 6 h for info and every 15 min for warn and error, so failures stay loud. The
  leftover count is written as `… ×N more since … (last …)` when the category logs something
  else, the line goes quiet for a whole repeat window, or the process exits. Lines
  with data and debug lines are never collapsed. `EGIRL_LOG_COLLAPSE=0` turns it off. See
  [configuration](docs/configuration.md#running-an-instance-as-a-service).

- **A permission ask in `/asks` now means a gated request.** The judge's own escalations go to
  the operator instead of the console. An unanswered or dismissed permission ask now follows
  `on_unanswered`: by default the request is refused and the agent carries on, where it used to
  halt the run.

- **Permission supervisor stops blocking harmless actions.** A deterministic read-only tier
  (`[permission_supervisor] read_only_tier`, default `true`) allows read-only Claude tools
  (`Read`, `Glob`, `Grep`, `LS`, `NotebookRead`, `TodoWrite`) and single read-only shell commands
  (`git status`/`diff`/`log`/..., `ls`, `cat`, `rg`, ...) without asking the model, as long as
  every path stays inside the working directory and none looks like a secret; `policy.deny` and
  `policy.ask_user` still win. The tier never runs repo code: tests and package scripts go to the
  judge. The judge prompt now judges risk only, not task
  scope, and `memory_recall` defaults to `false`: recalled project memories made the judge
  enforce procedure (it escalated a plain `git diff` as off-task). Set `memory_recall = true` to
  restore the old behavior.

- **`[local] cache_slots` defaults to `max_concurrent`** (was 1). With llama-server at `-np 2`
  and `max_concurrent = 2`, every session was pinned to slot 0 and concurrent sessions evicted
  each other's prompt cache (~35k tokens re-read per call). An explicit value is kept; one below
  `max_concurrent` (other than 0, which turns pinning off) warns at load.

### Fixed

- **Hosted operators wrap up at their turn cap instead of being cut off before the reply.** A
  Codex operator counted its cap in tool calls and interrupted the turn the moment the last one
  was served, so a bounded task run ended with "(Stopped at the N-turn limit before writing a
  reply.)", N being the model turns so far (12–19 for a 30-call cap), not the cap that fired.
  Claude's SDK cap stopped the same way. The cap now lives in the hosted session: the calls up
  to it run, the one that reaches it says it was the last, and any call after it is refused with
  a tool result telling the model to write its final reply (what it did, what is verified, what
  is left). The run is stopped only if the model keeps calling past three refusals, or has not
  finished three minutes after reaching the cap. A reply written after the cap stands as the
  run's content and still carries `turnLimitReached`. The stand-in names the limit that fired:
  "(Stopped at the 30-tool-call limit before writing a reply.)" on Codex, the unchanged
  "N-turn limit" on Claude. Codex's cap warning now counts calls too, so a batch of parallel
  calls can no longer skip past it.

- **A task run stopped at its turn limit before writing a reply is no longer booked as done
  (#349).** The run's result was only the stand-in `(Stopped at the N-turn limit before writing
  a reply.)`, yet history said `success` and a oneshot was set `done`, so nothing resumed the
  work and the ledger hid the stall from supervisors. Now such a run is a `failure` of the new
  kind `turn_limit`, with the error `Stopped at the N-turn limit before writing a reply` (or
  `N-tool-call limit`, as a Codex operator's stand-in names it). A
  oneshot stays active and runs again after a minute; a scheduled task keeps its regular next
  run. The next run continues the stopped run's conversation, as after a time limit, opening
  with `[Your previous run hit its N-turn limit and was stopped before it wrote a reply. ...]`.
  Three such stops in a row pause the task. A run that hit the limit after writing a real reply
  is still a success, but its result opens with `[Stopped at its turn/tool-call limit: the reply
  below is where the run got to.]`. Either way the run record keeps the flag (`turn_limit_reached` on
  `GET /tasks/:id/history`), and a Claude or Codex operator's `run_end` event now carries
  `turn_limit_reached` as the local loop's already did. Declared deliverables are checked on
  turn-limit runs too, and a reply written on the corrective turn counts as the run's reply.

- **Discord team rooms no longer race on multi-chunk bot replies or block quiet reactions.**
  When a bot posted a multi-chunk reply in a team room, another bot mentioned in chunk 1 woke up
  immediately and fetched history `before: chunk1.id`, missing chunks 2..N entirely. Team rooms
  now disable paragraph-by-paragraph streaming (sending the finished reply whole once the turn
  ends), settle incoming bot bursts briefly (2 s after the last chunk, up to 15 s) before
  queuing, fetch the latest channel tail, stitch the triggering bot's contiguous chunks together
  (up to 12,000 chars, deduplicating repeated mentions across chunks), and include any messages
  posted by other participants before the turn starts. Reaction-only answers in team rooms now
  check the triggering message text rather than the wrapped room history (so an old `?` in
  history no longer blocks reacting to a statement), and allow a silent reaction (e.g. 👀) on
  multi-agent mentions or when another agent already replied. Live status lines (`working…`) and
  `-# ` meta lines are skipped in hop counts, burst stitching, and room transcripts.

- **A model no longer makes up image links in place of calling its image tool.** A tool that
  makes an image (an MCP `send_selfie`, say) saves it in the workspace and hands back a line like
  `![selfie](images/selfie-<stamp>.webp)` to put in the reply, which Discord turns into an
  attachment. After a few of those in history, a local model started writing the line itself
  with a fresh stamp and no tool call: no file existed, and Discord posted the markdown as
  literal text (three in a row for one persona). Now, in the local agent loop, a reply that shows
  a workspace image that does not exist is handed back once per try (up to
  `[recovery] nudge_retries`) with a note that the file does not exist and an image exists only
  if a tool made it, so the model calls the tool or answers without the image. If it keeps
  doing it, the reference is removed from the reply. The made-up attempt and the note are never
  stored, so history holds only the reply that went out. Discord also no longer posts a
  reference to a missing workspace image: it is removed from the message and logged as a
  warning, which covers Claude and Codex operators too. Image URLs are untouched; one that cannot
  be fetched stays in the text as before.

- **Restarting no longer wipes the instance's curated Wald card.** Every startup called Wald's
  `register_agent` with `egirl instance reachable over egirl-peer/1` and no capabilities, and
  Wald overwrites every field it is given, so a card loaded by `wald-seed` (Emma's housekeeping
  description and nine capabilities, Lyra's) went back to the generic text on each restart. The
  instance now reads its own row first and sends back its description, capabilities and name
  unchanged, updating only `endpoint_url` and `protocol` (still `egirl-peer/1`). New
  `[peer_discovery] description`, with the existing `capabilities`, wins over the row when set;
  a new row takes `IDENTITY.md`'s name and the first sentence or two of its `## Role`. If the
  registry cannot be read, the instance skips registering that startup and warns, instead of
  writing blind. The address is `self_url`, else `[pairing] url`, else the `[channels.api]` host
  when it is a specific address; a loopback or `0.0.0.0` bind publishes nothing new, keeps the
  row's existing endpoint rather than nulling it, and logs at info that the instance is not
  reachable off the machine. The card keys in `[peer_discovery]` now apply to a mailbox-only
  instance too. See [docs/peers.md](docs/peers.md#the-registry-card).

- **A streamed tool call could lose part of its arguments.** The local provider split each
  network read on newlines on its own, so an SSE `data:` line cut across two reads was dropped:
  the first half failed to parse and was skipped silently, the second did not start with
  `data: `. A `write_file` came back as valid JSON with a hole in the file (`AAAA` `BBBB`
  `CCCC` arriving as `AAAACCCC`), and the same could drop reply text or reasoning. Lines are now
  buffered across reads (`\n`, `\r\n` and `\r` endings), the last line is read even without a
  trailing newline, and a `data:` line that still fails to parse is logged at debug instead of
  vanishing.

- **A Claude operator sees today's date and current workspace files on a resumed session.**
  Claude Code records the first request's system prompt in the session transcript and replays
  it on every resume, ignoring the prompt the SDK is handed later, so the per-turn refresh had
  no effect: a session begun on Monday still read `Current date: 2026-11-30 (Monday)` on Friday,
  and edits to SOUL.md, MEMORY.md and the rest waited for `/clear`. The prompt now goes to the
  SDK with snapshotting off, so each turn's rebuilt prompt is the one Claude sees. An unchanged
  prompt is byte-identical, so its cache still hits.

- **An MCP server that restarts no longer breaks its tools until egirl is restarted too.** A
  streamable-HTTP server (Wald) forgets its sessions on restart and answers the old session id
  with 404 "Session not found"; every later call failed, and the mailbox poll logged
  `read_inbox failed` every two minutes. The client now starts a new session and re-sends the
  call once, which is safe even for `send_agent_message` because the server rejected it unrun.
  A call that fails because the server is unreachable is not re-sent; the next call reconnects
  instead, and keeps trying on later calls until the server is back. Timeouts are never re-sent.
  See [MCP servers](docs/mcp.md#when-a-server-is-down).
- **An image tool result no longer floods the terminal with base64.** `read_file` on an image,
  `screenshot`, `browser_screenshot` and MCP image results were shown as their whole data URL.
  Wherever a person sees a tool result (the terminal, the `tool_done` stream event and the
  trace journal that records it, ACP tool updates, debug logs) an image is now one line, e.g.
  `[image: PNG 1024×1024, 1.2 MB]`, and a long data URL embedded in text output is replaced the
  same way. The model still receives the image itself.
- **One session's long wait no longer stalls every other session.** The process-wide tool lock
  was held across a tool's whole run, so while one session waited on a human's answer to a
  `report` ask (up to 30 minutes), a peer's reply to `peer_message` (up to 2 minutes), or a
  `code_agent` run (up to 30 minutes, including any permission ask it escalated), every other
  chat, task and cron run queued its tools behind it and failed after 10 minutes. Those waits now
  let the lock go and take it back, in queue order, before the tool returns; ordinary tool calls
  from different sessions are still serialized as before. Two `code_agent` runs in the same
  working directory still take turns; runs in different directories now overlap.

- **A Discord question answered only with a reaction no longer vanishes.** A Claude or Codex
  operator could react to a message with a `?` and then write nothing; with streaming on nothing
  was sent and the done reaction went up, and without it the reply was `(empty response)`. Such a
  turn now sends "(I reacted but didn't write a reply — ask again?)" and gets the failed reaction.
  Non-questions, replies that streamed in full and turns stopped by the human are unchanged.

- **The Codex operator sees only egirl's tools, not the machine's Codex setup.** An instance with
  `[operator] provider = "codex"` was handed everything `~/.codex` configures: the ChatGPT
  account's connectors (it tried to open a PR through Codex's GitHub connector and was refused
  with "approval policy is never"), MCP servers, plugins and their skills, sub-agents, hooks,
  and `AGENTS.md` project docs, plus a prompt describing Codex's read-only sandbox, which it
  passed on to its code agent as "the environment is read-only". app-server now starts with all
  of that switched off (`-c` overrides; `CODEX_HOME` and the login are untouched), each MCP
  server in the effective config is disabled by name on the thread, and Codex's sandbox is no
  longer described to the model. As with the Claude operator, its tools are egirl's. Needs
  codex 0.172 or later.
- **A process without a mailbox no longer takes the mailbox task.** Two processes of one
  instance share tasks.db; one started before `[mailbox]` was on (an `egirl cli`) claimed the
  `mailbox` task every poll and recorded "Mailbox is not enabled" as a success, so the process
  that could read the inbox never ran it. Such a process now leaves the task unclaimed and
  records no run.
- **Mailbox replies are the result text only.** A mailbox request's answer went back on its
  Wald thread as a rendered chat card (a bold `• mail from …` title and a `_background task_`
  footer). The thread now gets the task's final answer alone; chat channels keep the card.

### Removed

- **Dropped `@anthropic-ai/claude-agent-sdk` and the legacy `egirl claude-code` (`cc`) bridge.**
  Removed `[operator] provider = "claude"`, `[local] provider = "claude"`, `[channels.claude_code]`,
  and the `claude` code-agent backend. egirl now standardizes on open, wire-level stdio protocols
  (ACP for Antigravity and ACP-compatible adapters, JSON-RPC for Codex, direct CLI for opencode)
  with deterministic process-tree supervision, instant CLI startup, and clean single-binary builds.
  Users who still want Claude Code can connect it via `[channels.code_agent] provider = "acp"`
  with an ACP adapter and zero vendor SDK dependency.

## 1.0.0 — 2026-11-29

Local agents with a persona, a memory and hands.

First stable release. From here on, breaking changes to `egirl.toml`, the public HTTP API or the
`egirl-peer` protocol bump the major version.

### What 1.0 covers

- **Operator** — a local llama.cpp model by default, a hosted OpenAI-compatible API
  (`[local] hosted = true`), or a Claude / Codex instance via `[operator] provider`, chosen once
  per instance.
- **Persona** — Markdown workspace files (`IDENTITY.md`, `SOUL.md`, `AGENTS.md`, `USER.md`);
  Kira by default.
- **Memory and continuity** — keyword search on SQLite, plus matching by meaning when
  embeddings are configured; auto-extraction, memory GC, conversation persistence, handoff and
  compaction.
- **Surfaces and APIs** — CLI, Discord, XMPP, Telegram, Matrix, the HTTP API with sessions and an
  OpenAI-compatible `/v1/chat/completions`, the web console (`egirl api`) and ACP (`egirl acp`).
- **Tools** — files, shell, git, GitHub, Playwright browser, web research, skills, MCP.
- **Autonomy** — background tasks, cron schedules, the autonomy loop and awaiting-input tasks.
- **Peers** — `peer_message`, Wald discovery and the Wald mailbox (`delegate`).
- **Reporting** — `report` notify/ask to a person or a supervising agent.
- **`code_agent`** — for operator instances: delegates engineering work to Claude Code, Codex,
  opencode or any ACP agent on subscription auth, with supervisor permissions, spiral/repetition
  guards and a `verify` step that runs the repo's own checks afterward.

### What 1.0 promises

A breaking change to `egirl.toml` keys, the public HTTP routes, the `egirl-peer/1` protocol, the
CLI commands and flags in the README, workspace file names and the `HEARTBEAT.md` format, or the
skill format bumps the major version. Deprecated keys keep loading, with a warning, through 1.x.
Console routes, `/traces`, log text and `doctor` wording are not covered. The full list is in
[docs/api.md](docs/api.md#what-10-promises).

### Added

- `egirl setup` (alias `init`): detects a model server, code-agent CLIs and embeddings, writes
  the config and runs `doctor` (#265).
- npm package: `bunx egirl setup` or `bun add -g egirl` (#269).
- `egirl install` puts a launcher on PATH; `egirl cli <instance>` (#217).
- `egirl memory reembed` (`--all`) re-embeds memories after a model or dimension change (#268).
- `egirl version` / `egirl --version`; `egirl help` and startup show version and commit (#262).
- Hosted OpenAI-compatible operator: `[local] hosted = true` (#210).
- `[local] provider = "claude"` runs side work on Claude for Claude instances (#242).
- Bundled skills: investigate, shared-server, long-jobs, cut-release, memory-hygiene,
  check-access, harness-trouble (#261).
- `process_wait` tool (#226).
- `doctor` probes every dependency even with the operator down; startup prints `[deps]`
  warnings for dependencies that are down (#259).
- `code_agent`: 30-minute cap, stall cap and live progress (#243).
- Turn-cap warning: a checklist before the cap ends a run (#219, #247).
- Restart briefing (#230).
- `/settings` shows now-vs-restart values and warns when config files changed (#231, #236).
- "As of now" answers with no tool call are retried once with search (#209).
- CLI: `/tasks` (#215), tab completion (#218), stats line and `/stats` (#223), markdown and
  `/markdown` (#225), persistent history and multi-line paste (#229), Ctrl-R search (#232),
  edit diffs (#233), pinned status row (#237), slash-command popup (#238), `/theme` and 15 new
  themes (#239), `/interrupt` (#244), `/log` (#250).
- docs/api.md: the HTTP API reference.

### Changed

- The version lives in one place, `package.json`. The HTTP API root, the ACP agent info and
  the Codex / ACP client handshakes all report it.
- `egirl update` follows release tags; `--edge` follows `main` (#208).
- SQLite stores carry a schema version (#208).
- Higher defaults: run cap 40 turns, task cap 30, discovery 10 turns every 2 h, task timeout
  30 min (#245).
- Memory works keyword-only without embeddings (#221).
- `doctor`: embeddings, code-agent and served-model checks corrected (#259); embeddings
  probed per provider (#267).
- Deprecated keys warn once; `[channels.claude_code]` as the code-agent config is a `doctor`
  warning (#267).
- `[local.auxiliary] temperature` is honored (#267).
- `execute_command` runs under bash with no stdin (#249).
- Command-filter hard blocks match shell structure (#252, #253).
- Memory recall skipped on greetings and harness turns (#254).
- No memory extraction after a no-op task run (#255).
- Discovery uses read-only tools and skips when work is queued (#246).
- Task wrap-ups get the run record (#248).
- Code-agent guidance in the prompt only when `code_agent` is on (#263).
- `HEARTBEAT.md` ships with no checks (#264).
- `setup` writes `web_search = false` until SearXNG is configured (#265).
- A Claude operator loads nothing from the machine's Claude Code setup (#207).
- Stale tool results keep their first and last lines (#220).
- Compaction trims to 70% of the window (#241).
- "Waiting for model" says what it is waiting for (#224).
- Context readouts show the last prompt sent (#211).
- The operator is told config edits apply at restart (#235).
- Routine log lines moved to debug (#250).

### Fixed

- Side work falls back to the operator when the auxiliary model is down (#258).
- No `/tokenize` spam on endpoints without it (#228).
- CLI respects `max_turns` (#213).
- CLI shows queued turns (#212).
- Log lines no longer split a reply mid-stream (#240).
- Compaction summaries coalesced (#251).
- CLI command gaps (#227).
- Codex: an interrupted turn reports what it had done.
- `code_agent`: a missing `working_dir` fails up front, naming it.
- Permission supervisor accepts an option id given as the action.
- `/context` counts an attached image as an image.
- Peer discovery reaches the peer tools (#266).
- Memories are no longer dropped after an embedding dimension change (#268).
