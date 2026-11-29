import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { textOutsideIfToolBlocks } from '../agent/if-tool'
import { PLAYBOOK_MARK, stripLegacyPlaybook } from '../agent/legacy-playbook'
import type { CheckResult } from '../instances/preflight'

/**
 * Doctor's check on code-agent text in an existing workspace. The workspace files are copied
 * from the templates once and belong to the user, so older workspaces still hold the code-agent
 * playbook the AGENTS.md template used to carry. A verbatim copy is handled when the prompt is
 * built (src/agent/legacy-playbook.ts), so it only gets a note. What is left warns: without a
 * code agent, text that tells the model to delegate to a tool it does not have; with one, an
 * edited copy of the old playbook, which the prompt then uses instead of the harness's current one.
 */

const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md']

/** Present in the old AGENTS.md template's playbook, absent from the current templates. */
const OLD_PLAYBOOK = ['## Using code_agent', PLAYBOOK_MARK]

const WRAP = '<!-- if-tool: code_agent --> … <!-- end-if -->'

const HANDLED = 'legacy stock playbook in AGENTS.md handled automatically'

function read(workspaceDir: string, filename: string): string {
  const path = join(workspaceDir, filename)
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}

export function checkWorkspaceCodeAgentText(
  workspaceDir: string,
  hasCodeAgent: boolean,
): CheckResult {
  const label = 'workspace prompt'
  const agents = stripLegacyPlaybook(read(workspaceDir, 'AGENTS.md'))
  const text = (f: string): string => (f === 'AGENTS.md' ? agents.text : read(workspaceDir, f))

  if (hasCodeAgent) {
    if (OLD_PLAYBOOK.some((s) => agents.text.includes(s))) {
      return {
        label,
        level: 'warn',
        message:
          "workspace AGENTS.md holds an edited copy of the old code_agent playbook, which the prompt uses instead of the harness's current one; delete that block from AGENTS.md to get the current playbook",
      }
    }
    const message = agents.isStripped ? HANDLED : 'no duplicated code_agent guidance'
    return { label, level: 'ok', message }
  }

  const mentioning = PERSONA_FILES.filter((f) =>
    textOutsideIfToolBlocks(text(f)).includes('code_agent'),
  )
  if (mentioning.length > 0) {
    return {
      label,
      level: 'warn',
      message: `workspace ${mentioning.join(', ')} ${mentioning.length > 1 ? 'mention' : 'mentions'} code_agent outside an if-tool block, but code_agent isn't configured; delete those lines or wrap them in ${WRAP}`,
    }
  }
  const message = agents.isStripped ? HANDLED : 'no code_agent guidance without a code agent'
  return { label, level: 'ok', message }
}
