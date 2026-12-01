# Permission Supervisor

egirl has a shared permission supervisor for code-agent prompts. It normalizes backend-specific prompts into one decision flow so policy, local-model judgment, and memory can be configured in one place.

## Decision Flow

1. Normalize the backend prompt into a permission request.
2. Apply configured policy rules in order: `deny`, `ask_user`, the read-only tier, then `allow`.
3. If nothing matched and mode is `supervised`, recall relevant memories when `memory_recall = true` (off by default).
4. Ask the local model to judge the action's risk, as strict JSON:

```json
{"action":"allow|deny|choose|ask_user","optionId":"...","reason":"...","confidence":0.8}
```

   The judge judges risk, not task scope: it allows ordinary reads, writes, edits, builds, tests and local commits in the working directory, denies destructive or irreversible actions (deleting outside the working directory, force-pushes, shared-history rewrites, publishing, credentials and secrets, unneeded network access), and asks only when an action is both high risk and ambiguous.

5. If configured, escalate low-confidence decisions to `ask_user`.
6. Optionally write a compact decision trace to memory.

A resumed run carrying an operator approval (below) checks it right after `deny` and `ask_user`:
the approved request is allowed once without the judge, but `policy.deny` and gating still win.

## Who Approves What

The operator (the model that called `code_agent`) may approve anything by default. Only the
requests the owner gated go to a human.

| Escalation | Raised by | Who decides | Unanswered |
|------------|-----------|-------------|------------|
| **Gated** | `policy.ask_user` matched, or `mode = "ask_user"` | A human, through the approver (see [Who answers where](#who-answers-where)) | `escalation.on_unanswered` |
| **Operator** | The judge answered `ask_user` (including `ask_user_below_confidence`), or `default_action = "ask_user"` with no judge | The operator, on resume | — |

**Gated.** The request waits for a human for `escalation.timeout_ms` (default 10 minutes). The
code agent's own clocks (`timeout_ms`, `idle_timeout_ms`) are paused while it waits, so the wait
never reads as a stall. `allow` lets it run; `deny` refuses it and the agent carries on. If
nobody answers, or the process has nobody to ask:

- `on_unanswered = "continue"` (default): the request is denied, without stopping the run, with
  a message telling the agent nobody approved it in time, not to retry it, and to continue
  without it.
- `on_unanswered = "halt"`: the run stops and `code_agent` returns a paused result marked as
  needing the user. It is resumable; resuming without approval and hitting the same request
  sends it to the user again. The operator cannot approve it: `approve` with its id is refused.

### Who answers where

Where a gated request goes depends on the process the code agent runs in. When it goes to more
than one place it goes to all at once; the first answer wins and the others are withdrawn (the
console ask leaves `/asks`, the chat gets "Answered elsewhere." (on Discord the question is
edited to say so), the terminal prompt clears).

| Process | Asked |
|---------|-------|
| `egirl api` | The console inbox (`GET /asks`, push), and the chat target when this process can send there |
| `egirl serve` (and `discord`, `xmpp`, `telegram`, `matrix`) | The chat target |
| `egirl cli`, interactive | The terminal, and the chat target when it is Matrix or Discord |
| `egirl cli -m` | Nobody: `on_unanswered` applies at once |

The chat target is `[permission_supervisor.escalation] to`, or `[report] to` when that is a
chat channel (`<channel>:<target>`). A `peer:` target is never used: only a human may approve a
gated request. `egirl api` and the CLI send on chat only through Matrix and Discord, both
send-only: Matrix as for reports, Discord through its REST API with the bot token from
`[channels.discord]` (no gateway login, so it runs beside `serve`). An XMPP or Telegram target is
asked only from `egirl serve`, which owns those connections. A reply is heard by whichever
process owns the channel and handed to the waiting request through the workspace's `asks.db`, as
for a `report` ask. For a Discord target that is `egirl serve` (or `egirl discord`): if it is not
running, nobody hears the reply, and an ask sent from the CLI or `api` times out as unanswered.

When a human answers a gated request during a `code_agent` run, or nobody does, the run's result
ends with a line naming it, so the operator knows the gate stopped the agent and who decided:

```
During this run your principal was asked: allowed `npm publish` on discord:123 · denied `git push --force` in the terminal · `gh release create` went unanswered (denied, continued).
```

Where it says who answered, that is the approver that took the answer: `in the console`, `in the
terminal`, or `on <channel>:<target>`. Requests nobody was asked about (no approver in this
process) are not listed.

On XMPP, Telegram and Matrix the message reads like:

```
kira: claude code agent wants to run `git push --force` in /repo. Reason: <supervisor's reason>. Reply yes to allow or no to deny (expires in 10 min).
```

On Discord it is a question with **Allow** and **Deny** buttons:

```
Can I run `git push --force` in `~/Projects/egirl`? It's gated: <supervisor's reason>.
expires in 10 min                                              [ Allow ] [ Deny ]
```

A press answers that request, exactly as typing yes or no would. Either way the question is then
edited in place, its buttons removed, to say how it ended: "✅ Allowed by Nick", "🚫 Denied by
Nick", "⌛ No answer — denied and carried on" (or "— stopped" under `on_unanswered = "halt"`), or
"Answered elsewhere". No separate acknowledgement is posted. Only users in `allowed_users` or
`owner_users` can press; anyone else is told privately it is not theirs. A press on a request
that already closed (it expired, or egirl restarted) marks the message closed and changes
nothing. When the request was asked from another process (through `asks.db`) the edit omits the
name.

A typed reply is trimmed and case-insensitive. `yes`, `y`, `allow`, `approve` or `ok` allows it;
`no`, `n`, `deny` or `reject` denies it. Anything else is taken as a no (fail closed), and the
reply says so. Off Discord, each decision gets a one-line acknowledgement ("Allowed." /
"Denied."); a request nobody answered gets "Expired, treated as no answer." and `on_unanswered`
applies. At the terminal the prompt is `Allow? [y/N]`: only a yes allows, Enter alone denies. It
takes the input line while the turn runs, as plan approval does.

**Who can answer.** A reply is matched on the channel and the target, not on its sender, but
every transport drops senders off its allow list before the reply reaches the request, so only
allowed users ever answer (an empty list admits no one):

| Transport | Target | Filtered first | So in a shared room |
|-----------|--------|----------------|---------------------|
| Discord | channel id | bots, and users not in `allowed_users` | any user in `allowed_users` can answer by typing; buttons also take `owner_users` |
| Telegram | chat id | bots, and users not in `allowed_users` | any user in `allowed_users` in that group can answer |
| Matrix | room id | senders not in `allowed_users`, rooms not in `allowed_rooms` | any user in `allowed_users` in that room can answer |
| XMPP | the sender's bare JID | JIDs not in `allowed_jids` | only that account can answer |

With `allowed_users` set to the principal alone, only the principal can approve, even in a shared
channel. The room caveat bites when the list names other people or is `"*"`: then anyone it
admits who is in that room can approve. A DM or a private room avoids the question. Asks waiting
on one target are answered oldest first, so a typed reply goes to a `report` ask already waiting
there; a Discord button press goes to its own request.

**Operator.** The run stops at once (deny with interrupt; nothing goes to the console) and
`code_agent` returns a paused result:

```
Paused: the code agent wants approval for Bash: `git push origin main` in /repo. Supervisor: <reason>. Approval id: apr-1a2b3c4d.
To allow it: code_agent({resume_session: "claude:<session>", approve: "apr-1a2b3c4d", task: "continue"}).
To refuse: code_agent({resume_session: "claude:<session>", task: "<what to do instead>"}).
If you are unsure and you have a supervisor, ask it with report first.
```

The result is `success: false`, keeps any partial output, and never fails over to another
backend.

### Approving

`approve` on `code_agent` takes the approval id, and only together with `resume_session`. It is
refused for an id issued for a different session, for a gated request, for an id already used,
and after 24 hours. Approvals live in memory: a restart forgets them. On the resumed run, the
first request that matches the approved one is allowed once without the judge; a second
identical request, or a different one, is judged as usual.

A request matches on backend, tool and subject: the command for shell requests (Claude `Bash`,
Codex command approvals), the file for file tools (`Write`, `Edit`, `MultiEdit`,
`NotebookEdit`), the url for `WebFetch`, the query for `WebSearch`, else the tool input as
sorted JSON without per-turn ids. So Claude re-issuing a `Bash` call with a different
`description` still matches; a different command does not.

### Backends

Claude, Codex and opencode return the full paused result. ACP has no session resume, so its
paused result names the request and the reason and says it cannot be approved and continued: run
a new task that avoids the action, or ask the principal.

### An operator with a supervisor

An operator is not alone when it answers to another agent. With `[report] to = "peer:<name>"`,
the paused result's last line is the cue: the operator can `report` the request to its
supervising egirl, wait for the answer, and then resume with `approve` or with a different task.

## Read-Only Tier

With `read_only_tier = true` (the default), in `supervised` and `rules_only` modes, requests that cannot change anything are allowed without asking the model (reason `Read-only action (deterministic tier)`). `policy.deny` and `policy.ask_user` still win over it. The classifier is `src/permissions/read-only.ts`; it covers:

- Claude tools `Read`, `Glob`, `Grep`, `LS`, `NotebookRead`, `TodoWrite` (not `WebSearch` or `WebFetch`).
- A Claude `Bash` command or a Codex command approval that is one of: `git status|diff|log|show|rev-parse|ls-files|blame|grep`, `git branch` with listing flags only, `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `which`, `echo`, `file`, `stat`, `find` (without `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint*`, `-fls`), `grep`, `rg` (without `--pre` or `--hostname-bin`). A pipe is allowed only when every stage is on the list.

The tier never runs repo code: tests, type checks and package scripts (`bun test`, `bun run check`, `npm test`, `bunx tsc`, ...) go to the judge, which allows ordinary builds and tests. The tier also only covers paths inside the request's working directory: a tool path (`file_path`, `path`, `notebook_path`, a `Glob` pattern, a `Grep` glob) or a shell path argument that is outside it, contains a `..` segment, or looks like a secret (`.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.config/gh`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.env*`, `id_rsa`-style keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*credentials*`, `*secret*`, `/proc/`, `/etc/shadow`) goes to the judge. The `grep`/`rg` search pattern is not a path, so `rg token .` stays in the tier. The path predicates are in `src/permissions/sensitive-paths.ts`.

Anything with shell composition that could hide a write (`;`, `&&`, `||`, `&`, redirection, `$`, backticks, subshells, unquoted globs, newlines) goes to the judge, as do write- or exec-capable flags such as `git diff --output`, `--ext-diff`, `--textconv`, `git branch -D` or `git -c`. ACP and opencode requests always go to the judge. A miss only costs a judge call.

## Backend Behavior

### Codex `code_agent`

Codex runs in an interactive PTY. When egirl sees a trust, permission, or clarification prompt with numbered choices, it sends the prompt, options, recent screen context, and original task to the permission supervisor.

- `choose` sends the selected option number back to Codex.
- `deny` chooses a deny/cancel option when one is visible.
- `ask_user` stops the turn and returns a paused result with `resume_session` (see above).

### Claude `code_agent`

Claude runs in-process via the Agent SDK. When the supervisor is active (mode is not `bypass`), egirl runs Claude in a gating permission mode and passes a `canUseTool` callback, so the SDK routes each tool call it would otherwise prompt on through the supervisor. This is complementary to Claude's own permissions: Claude decides which calls are worth gating, the supervisor decides each one.

- `allow` / `choose` lets the tool call proceed.
- `deny` returns the supervisor's reason to Claude as the tool result, so it can re-steer and retry — write the reason as guidance, not just a refusal.
- `ask_user` interrupts the run and returns a paused result with `resume_session` and, for an
  operator escalation, an approval id (see above).

When mode is `bypass`, Claude keeps its prior behavior: it honors the configured `permission_mode` (including `bypassPermissions`) and the supervisor is not consulted.

### Claude Code bridge

The direct `claude-code` / `cc` bridge has its own local-model permission flow. It asks for `ALLOW` or `DENY` and answers Claude questions from task context.

## Config

```toml
[permission_supervisor]
mode = "supervised"          # bypass, supervised, rules_only, ask_user
default_action = "allow"     # allow, deny, ask_user
think_before_deciding = true
min_confidence = 0.65
ask_user_below_confidence = false
read_only_tier = true        # allow read-only tools and commands without the model
memory_recall = false        # off by default; see Memory below
memory_write = false

[permission_supervisor.escalation]
timeout_ms = 600000          # how long a gated request waits for a human
on_unanswered = "continue"   # continue (deny, agent carries on) or halt (stop, resumable)
to = "discord:<dm channel id>" # who answers on chat; default: report.to when a chat channel

[permission_supervisor.policy]
allow = ["git status", "bun test"]
deny = ["rm -rf", ".env"]
ask_user = ["git push", "curl"]
```

Policy rules are simple substring/wildcard matches across prompt text, backend, tool name, working directory, recent context, and tool input.

## Memory

Memory recall is off by default: recalled project memories made the judge enforce procedure instead of judging risk (it once escalated a plain `git diff` because a memory about a monitoring workflow made it look off-task). When `memory_recall = true`, egirl searches project and preference memories for relevant policy context. Useful examples:

- "User allows running tests without asking."
- "Never edit production Kubernetes manifests without asking."
- "This repo uses bun, not npm."

When `memory_write = true`, decisions are stored as compact project memories. Keep this off if you do not want operational decision traces in memory.
