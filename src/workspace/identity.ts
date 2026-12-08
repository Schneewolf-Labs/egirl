/**
 * Reading IDENTITY.md as the persona templates write it: `## Heading` sections, each holding a
 * short value or a paragraph. Shared by everything that names the persona outside the prompt
 * (the terminal title, the registry card) so they agree on what the file says.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** IDENTITY.md's text, or '' when the workspace has none yet. */
export function readIdentity(workspaceDir: string): string {
  try {
    return readFileSync(join(workspaceDir, 'IDENTITY.md'), 'utf8')
  } catch {
    return ''
  }
}

/**
 * The non-blank lines under the first heading matching one of `headings` (case-insensitive),
 * up to the next heading. Empty when no such section exists or it has no text.
 */
export function identitySection(identity: string, headings: string[]): string[] {
  const wanted = new Set(headings.map((h) => h.toLowerCase()))
  const lines = identity.split('\n')
  const start = lines.findIndex((l) => {
    const m = /^#{1,6}\s*(.+?)\s*$/.exec(l.trim())
    return m?.[1] !== undefined && wanted.has(m[1].toLowerCase())
  })
  if (start === -1) return []
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break
    if (line.trim()) out.push(line.trim())
  }
  return out
}
