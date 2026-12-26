# Code Agent Integration

`code_agent` is egirl's primary delegation tool for real engineering work. The operator stays in charge of planning and supervision, then hands coding tasks to a configured backend that can inspect the repository, edit files, run commands, and iterate.

Supported backends:

- **Codex** through `codex app-server` over stdio
- **OpenCode** through a local `opencode serve` HTTP server
- **Antigravity** through Google's [Antigravity ACP server](acp.md#antigravity)
- **ACP** through an [external agent or adapter](acp.md#egirl-as-an-acp-client-the-acp-provider)

## Mental Model

```
User
  |
  v
egirl operator
  |
  | calls code_agent when coding work is too large or risky to hand-edit
  v
Configured code agent backend
  |
  |- reads and edits the project
  |- runs commands and tests
  |- asks for permission or clarification when needed
  v
Result returned to egirl
```

The [operator](configuration.md#operator) keeps the conversation and delegates individual tasks. Choosing a code agent does not change the operator.

## Enabling the Tool

Set both the tool flag and the backend. A checkout already sets the flag in `egirl.toml`.

```toml
[tools]
code_agent = true

[channels.code_agent]
provider = "codex"
permission_mode = "default"
working_dir = "~/projects/myrepo"
# providers = ["codex", "opencode"]
```

Without `[channels.code_agent]` the tool is unavailable. If you supply the section but omit
`provider`, it defaults to `"antigravity"`, which requires `antigravity_path`. A nonempty
`providers` list takes precedence and sets the order to try if a backend cannot run the task.
Set `permission_mode` explicitly. The configuration default is `"bypassPermissions"`, while
`setup` writes `"default"`.

## Codex Backend

Codex uses the installed CLI's `app-server` over stdio with subscription authentication. Structured turn events determine completion, and command/file approvals go through the local permission supervisor. Missing supervisors, unsupported questions, and supervisor errors stop the task instead of silently approving. No terminal scraping is involved.

```toml
[channels.code_agent]
provider = "codex"
permission_mode = "default"
working_dir = "~/projects/myrepo"
# model = "gpt-5.5"
```

Requirements:

- Install and authenticate the local `codex` CLI.
- Use a CLI version that supports `codex app-server` (verified with 0.153.1).
- Set `EGIRL_CODEX_BIN` to an absolute executable path when Codex is not on PATH. Native Windows `codex.exe` is supported without a Node or PTY shim.
- For model-based approvals, configure a [side-work provider](configuration.md#operator).

Codex permission modes map to CLI sandbox choices:

| egirl mode | Codex sandbox |
|------------|---------------|
| `bypassPermissions` | danger-full-access |
| `plan` | read-only |
| `default`, `acceptEdits`, `auto` | workspace-write |

Codex ignores `max_turns`; the app-server reports when its turn completes. A successful tool result means Codex returned a final answer; read that answer for whether the requested work and tests succeeded. Timeouts and interrupted or failed turns always return failure, and the owned server process tree is stopped. Each delegation starts a fresh thread in the selected working directory. Threads are persisted (not ephemeral) so a timed-out thread can be resumed with `thread/resume`.

## OpenCode Backend

OpenCode uses the installed `opencode` CLI. egirl spawns `opencode serve` (bound to `127.0.0.1`, random port) for the duration of the task, creates a session over its HTTP API, and sends the task as a prompt. Permission requests arrive as structured events over the server's `/event` SSE stream and go to the permission supervisor unless bypassed.

```toml
[channels.code_agent]
provider = "opencode"
permission_mode = "default"
working_dir = "~/projects/myrepo"
# model = "anthropic/claude-sonnet-4-5"  # OpenCode model ID, in "provider/model" format
```

Requirements:

- Install and authenticate the local `opencode` CLI (`opencode auth login`).
- OpenCode ignores `max_turns`; the server decides when the prompt turn is complete.

OpenCode permission modes:

| egirl mode | OpenCode behavior |
|------------|--------------------|
| `bypassPermissions` | every permission request is auto-approved (`once`) without consulting the supervisor |
| anything else | each permission request is routed through the permission supervisor |

## Using the Tool

The operator decides when to call `code_agent`. Typical tasks:

- Multi-file refactors
- Debugging failures across unfamiliar code
- Writing or updating tests
- Implementing features with verification
- Repository cleanup that needs file edits and command output

Tool call shape:

```json
{
  "name": "code_agent",
  "arguments": {
    "task": "Fix the failing formatter tests and run the focused test file.",
    "working_dir": "/home/user/projects/egirl"
  }
}
```

The result includes the backend's final output plus metadata such as duration, session id, turns, or cost when the backend exposes it.

### What changed on disk

A finished run's final message is the agent's claim. egirl takes a git baseline of `working_dir` before the run and, when the run finishes, appends what git saw change since then:

```text
[On disk, checked by egirl after the run in /home/user/projects/app:

Commits since the run started:
9a5c8c5 Fix the parser

Changed since the run started (git diff --stat):
 src/parser.ts | 12 +++++++-----
 1 file changed, 7 insertions(+), 5 deletions(-)

New untracked files:
?? test/parser.test.ts]
```

The diff is taken against the starting commit, so work the agent committed counts even though it leaves the tree clean. A run that wrote nothing says `nothing changed since the run started`. Untracked files that were already there are left out. If tracked files already had uncommitted changes, a note says so, because those changes show in the diff whether or not the agent touched them. Outside a git work tree the block says the changes were not checked. The tool description tells the operator to believe the disk when it disagrees with the summary.

This is the first piece of the verification duty ([human-in-the-loop.md](human-in-the-loop.md)). It shows what changed, not whether the change is right; `verify` covers that.

### Running the repo's checks: `verify`

Pass `verify` with the check the repo documents, and egirl runs it in `working_dir` once the agent finishes:

```json
{
  "name": "code_agent",
  "arguments": {
    "task": "Fix the date parsing bug in src/parser.ts",
    "working_dir": "/home/user/projects/app",
    "verify": "bun run typecheck && bun test"
  }
}
```

The exit code decides: a failing check makes the call fail, whatever the agent reported. The last 2000 characters of output follow a `[Check run by egirl after the agent: ... passed|FAILED]` line. The check runs only after a successful run, through `execute_command`'s spawn (sanitized env, process-group kill), with a 10-minute timeout.

Because egirl runs the command itself, it answers to the same safety rules as `execute_command`: `execute_command(...)` permission rules, the command filter, and the egress guard all apply to `verify`.

## When the code agent times out

Two clocks stop a delegation. `timeout_ms` (default 30 minutes) is the total. `idle_timeout_ms` (default 10 minutes) starts over every time the agent does or says something, so it stops an agent that has gone quiet (stuck on a prompt, hung on a command) long before the total; the report then says it stalled rather than that it ran out of time. While a delegation runs, each action the agent takes (`command: bun test`, `edit: src/x.ts`) is shown in the CLI under the call and on the status line.

A delegation that runs past either one is aborted, but the work it did stays in the tree: a merge may be committed, conflicts half-resolved, a venv half-built. Codex and OpenCode return a report with a resume ID when available. ACP and Antigravity return partial text without a resumable session. For example, a Codex timeout might look like this:

```text
Code agent timed out after 1800s (codex, 6 tool calls). The work is partial: check the state below before retrying.

Actions:
- command: git add -A && git commit --no-edit
- command: python3 -m venv .venv && .venv/bin/pip install -e ".[dev]"
- command: .venv/bin/pytest tests/unit -q
- command: rg "def handle_upload" src
- edit: src/upload.py
- command: .venv/bin/pytest tests/integration -q

Last message from the agent:
Unit tests pass (412 passed). Merge is committed. Now running the integration suite...

git status --short:
 M src/upload.py

git diff --stat:
 src/upload.py | 12 +++++++-----
 1 file changed, 7 insertions(+), 5 deletions(-)

To continue: call code_agent again with resume_session="codex:4f7c2a10-..." and a narrower task for the remaining work (for example "continue: <next step only>"), or split the rest into smaller tasks.
```

- **Actions** are the last 10 tool calls with a one-line gist of the input (the command, file path, or pattern).
- **Last message** is the tail of the agent's most recent text, capped at ~1200 characters.
- **Git state** appears only when `working_dir` is a git work tree. `git status --short` and `git diff --stat` are each capped at 20 lines and run with a 3-second timeout; if git fails or is missing, the section is dropped and the report is still returned.
- **A timeout never fails over** to the next provider. The agent ran and left partial work; a second agent over the same tree is more likely to conflict than help. Failover remains for backends that could not run at all (missing binary, auth, quota, a server that never started).

### Resuming

Pass the printed value as `resume_session` with the next instruction as `task`:

```json
{
  "name": "code_agent",
  "arguments": {
    "task": "continue: the merge is done; run only tests/integration and report failures",
    "working_dir": "/home/user/projects/app",
    "resume_session": "codex:4f7c2a10-9b3e-4d8a-a1c2-6e0f5b7d9c31"
  }
}
```

The run gets a fresh timeout and keeps the agent's history. A resume runs only the backend that owns the session (the `provider:` prefix; a bare id uses the first configured provider) and never fails over. Prefer a narrower instruction or splitting the remaining work over repeating the original task — the same task will likely time out again.

| Backend | Report | Resume |
|---------|--------|--------|
| Codex | actions (commands, file changes, MCP/dynamic tools), last agent message, git, thread id | `thread/resume` (threads are persisted for this) |
| OpenCode | actions (tool parts from the event stream), last text part, git, session id | posts the next message to the existing session |

## Migration Notes

The built-in Claude operator, side-work provider, coding backend and direct
`claude-code` / `cc` bridge have been removed. To update an existing config:

1. Replace any `claude` operator and side-work settings with one of the
   [operator examples](getting-started.md#3-pick-an-operator). Remove model IDs specific
   to the previous provider.
2. Remove `[channels.claude_code]`. It no longer supplies a fallback. For delegation,
   set `[tools] code_agent = true` and use [the configuration above](#enabling-the-tool).
   Remove `claude` from any `providers` list and review the working directory and permissions.
3. To delegate to Claude Code through a separate process, configure the
   [external ACP adapter](acp.md#egirl-as-an-acp-client-the-acp-provider). This supports
   coding tasks only. Run `egirl doctor`, then test a turn and a small delegation.

## Related Docs

- [Configuration Reference](configuration.md#channelscode_agent) for all config keys
- [Built-in Tools Reference](tools.md#code_agent) for the tool schema
