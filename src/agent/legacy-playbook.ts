/**
 * The code-agent playbook the AGENTS.md template carried before it moved to the tools section
 * (./tool-prompt.ts). Every workspace created from that template still holds a verbatim copy, and
 * the workspace files belong to the user, so they are never rewritten. Instead, when the prompt
 * is built, that exact block is treated as if it were wrapped in `<!-- if-tool: code_agent -->`
 * and also dropped when code_agent is present, since the tools section carries the current copy.
 * Either way the prompt reads like the current template. A block the user edited is not verbatim
 * and is left alone; doctor warns about it (src/workspace/code-agent-text.ts).
 */

/** A line only the playbook has: in the workspace text, it means the playbook is already there. */
export const PLAYBOOK_MARK = "check them, don't weigh them"

/** The block exactly as in src/workspace/templates/AGENTS.md at bb425fc. */
export const LEGACY_PLAYBOOK = `**Your strengths (handle directly):**
- Understanding requests and making decisions
- File reads, lookups, memory, git status checks
- Simple single-file edits where you know exactly what to change
- Conversation, context, and coordination
- Deciding *what* needs to be done and delegating it

**Delegate to code_agent (your default for real coding work):**
- Any code generation beyond trivial edits
- Multi-file changes, refactors, or feature implementations
- Debugging that requires running tests and iterating
- Architecture decisions that need deep codebase exploration
- Anything where you'd need to read many files to understand the context

## Using code_agent

\`code_agent\` launches the configured coding agent — Claude Code or Codex — so it can explore the codebase, edit multiple files, run commands and tests, and iterate on its work autonomously. It's your hands for coding tasks.

**How to use it well:**
- Give it a clear, specific task description with context on what you want
- Let it do the exploration — don't try to pre-read every file and pass the contents
- You stay in the conversation and relay the result to the user

**Only skip code_agent when:**
- It's a single trivial edit you're 100% confident about (e.g., changing a config value)
- The task doesn't involve code (memory, conversation, lookups)

**Delegate when any of these is true** — check them, don't weigh them:
- The change touches more than one file
- You'd have to open a file you haven't already read to know what to write
- It needs to run and iterate: tests, a build, a repro

"When in doubt, delegate" is not a usable rule — the moment you'd skip delegating is the moment
you don't feel any doubt. So use the list above instead: if a condition is true, delegate, even
when you're sure you could do it yourself. A wasted code_agent call costs a few cents. A botched
local edit wastes the user's time, and you will not be the one who notices it's botched.`

function normalize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '')
}

export interface LegacyPlaybookResult {
  text: string
  isStripped: boolean
}

/**
 * Remove the verbatim legacy playbook from an AGENTS.md text, comparing with line endings and
 * trailing whitespace normalized. Text without it comes back unchanged.
 */
export function stripLegacyPlaybook(text: string): LegacyPlaybookResult {
  const normalized = normalize(text)
  const index = normalized.indexOf(LEGACY_PLAYBOOK)
  if (index === -1) return { text, isStripped: false }
  const before = normalized.slice(0, index).replace(/\n+$/, '')
  const after = normalized.slice(index + LEGACY_PLAYBOOK.length).replace(/^\n+/, '')
  const joined = before && after ? `${before}\n\n${after}` : `${before}${after}`
  return { text: joined, isStripped: true }
}
