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
- `ask_user` stops the tool and returns an approval-needed message.

### Claude `code_agent`

Claude runs in-process via the Agent SDK. When the supervisor is active (mode is not `bypass`), egirl runs Claude in a gating permission mode and passes a `canUseTool` callback, so the SDK routes each tool call it would otherwise prompt on through the supervisor. This is complementary to Claude's own permissions: Claude decides which calls are worth gating, the supervisor decides each one.

- `allow` / `choose` lets the tool call proceed.
- `deny` returns the supervisor's reason to Claude as the tool result, so it can re-steer and retry — write the reason as guidance, not just a refusal.
- `ask_user` interrupts the run and returns an approval-needed message.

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
