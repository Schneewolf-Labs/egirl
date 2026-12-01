import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractSkillName, parseSkillMarkdown } from '../../skills/parser'

/**
 * How a model's name for a skill is matched to a skill's title, for skill_read and skill_manage
 * alike. The Available Skills list shows titles, never directory names, so a title is what a
 * model passes to both.
 */
export function matchSkillTitle(titles: string[], requested: string): string | undefined {
  // The listing shows each skill with its emoji in front, and models copy it: "⚖️ Reading
  // Check Results" used to miss every time and cost a turn. Match on the letters alone.
  const wanted = requested.replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase()
  return (
    titles.find((t) => t.toLowerCase() === wanted) ??
    // Models routinely pass a slug for a display name ("code-review" for "Code Review").
    titles.find((t) => t.toLowerCase().replace(/[\s_]+/g, '-') === wanted)
  )
}

export interface SkillOnDisk {
  /** The directory name: what skill_manage writes, archives and records under. */
  dir: string
  /** The `# Title`, as the Available Skills list shows it. */
  title: string
  path: string
}

/** Every skill in these directories, first directory first, as the loader titles them. */
export function listSkillsOnDisk(dirs: string[]): SkillOnDisk[] {
  const found: SkillOnDisk[] = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const path = join(dir, entry.name, 'SKILL.md')
      if (!existsSync(path)) continue
      const parsed = parseSkillMarkdown(readFileSync(path, 'utf8'))
      found.push({ dir: entry.name, title: extractSkillName(parsed.content) || entry.name, path })
    }
  }
  return found
}
