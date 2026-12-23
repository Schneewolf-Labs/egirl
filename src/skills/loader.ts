import { readdir, readFile, stat } from 'fs/promises'
import { join } from 'path'
import { log } from '../util/logger'
import { formatLintFindings, lintSkill } from './linter'
import { extractSkillDescription, extractSkillName, parseSkillMarkdown } from './parser'
import type { Skill } from './types'

const SKILL_FILENAME = 'SKILL.md'

export async function loadSkillsFromDirectory(directory: string): Promise<Skill[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    const dirs = entries.filter((entry) => entry.isDirectory())

    const loaded = await Promise.all(
      dirs.map(async (entry): Promise<Skill | undefined> => {
        const skillPath = join(directory, entry.name, SKILL_FILENAME)
        try {
          const stats = await stat(skillPath)
          if (!stats.isFile()) return undefined

          const content = await readFile(skillPath, 'utf-8')
          const parsed = parseSkillMarkdown(content)

          const skill: Skill = {
            name: extractSkillName(parsed.content) || entry.name,
            description: extractSkillDescription(parsed.content),
            content: parsed.content,
            metadata: parsed.metadata,
            baseDir: join(directory, entry.name),
            enabled: true,
          }

          log.debug('skills', `Loaded skill: ${skill.name} from ${skillPath}`)

          // Advisory only: a badly-described skill loads fine, it just never gets routed to.
          const lint = formatLintFindings(skill.name, lintSkill(skill))
          if (lint) log.warn('skills', lint)
          return skill
        } catch {
          // No SKILL.md or couldn't read it, skip
          return undefined
        }
      }),
    )

    return loaded.filter((s): s is Skill => s !== undefined)
  } catch (error) {
    const isNotFound =
      typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    if (isNotFound) {
      log.debug('skills', `Skills directory not found (skipping): ${directory}`)
    } else {
      log.warn('skills', `Failed to read skills directory: ${directory}`, error)
    }
    return []
  }
}

export async function loadSkillsFromDirectories(directories: string[]): Promise<Skill[]> {
  const perDir = await Promise.all(directories.map((dir) => loadSkillsFromDirectory(dir)))

  // Deduplicate by name (later directories override earlier)
  const skillMap = new Map<string, Skill>()
  for (const skills of perDir) {
    for (const skill of skills) {
      skillMap.set(skill.name, skill)
    }
  }

  return Array.from(skillMap.values())
}
