import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { textOutsideIfToolBlocks } from '../agent/if-tool'
import type { CheckResult } from '../instances/preflight'

/**
 * Doctor's check on code-agent text in an existing workspace. The workspace files are copied
 * from the templates once and belong to the user, so older workspaces still hold the code-agent
 * playbook the AGENTS.md template used to carry. Without a code agent that text tells the model
 * to delegate to a tool it does not have; with one, the tools section now adds the playbook
 * itself and the prompt carries it twice. Neither is fatal, so both warn.
 */

const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md']

/** Present in the old AGENTS.md template's playbook, absent from the current templates. */
const OLD_PLAYBOOK = ['## Using code_agent', "check them, don't weigh them"]

const WRAP = '<!-- if-tool: code_agent --> … <!-- end-if -->'

function read(workspaceDir: string, filename: string): string {
  const path = join(workspaceDir, filename)
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}

export function checkWorkspaceCodeAgentText(
  workspaceDir: string,
  hasCodeAgent: boolean,
): CheckResult {
  const label = 'workspace prompt'
  if (hasCodeAgent) {
    const agents = read(workspaceDir, 'AGENTS.md')
    if (OLD_PLAYBOOK.some((s) => agents.includes(s))) {
      return {
        label,
        level: 'warn',
        message:
          'workspace AGENTS.md still contains the old code_agent playbook, which the tools section now adds itself, so the prompt carries it twice; delete that block from AGENTS.md',
      }
    }
    return { label, level: 'ok', message: 'no duplicated code_agent guidance' }
  }

  const mentioning = PERSONA_FILES.filter((f) =>
    textOutsideIfToolBlocks(read(workspaceDir, f)).includes('code_agent'),
  )
  if (mentioning.length > 0) {
    return {
      label,
      level: 'warn',
      message: `workspace ${mentioning.join(', ')} ${mentioning.length > 1 ? 'mention' : 'mentions'} code_agent outside an if-tool block, but code_agent isn't configured; delete those lines or wrap them in ${WRAP}`,
    }
  }
  return { label, level: 'ok', message: 'no code_agent guidance without a code agent' }
}
