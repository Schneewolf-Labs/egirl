import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLedger } from '../../src/skills/ledger'
import { createSkillManageTool, findPatchTarget } from '../../src/tools/builtin/skill-manage'

let skillsDir: string
let ledgerDir: string

const GOOD_BODY = `# Wine Probe Capture

Use when capturing Wine game screens: drives probe scripts and collects stderr.

## When to Use

Any capture task.

## Instructions

Run the probe script.`

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'egirl-sm-'))
  skillsDir = join(root, 'skills')
  ledgerDir = join(root, '.skill-ledger')
  mkdirSync(skillsDir, { recursive: true })
})

describe('findPatchTarget', () => {
  test('exact unique match', () => {
    const r = findPatchTarget('abc def ghi', 'def')
    expect('start' in r && r.start).toBe(4)
  })

  test('ambiguous match errors', () => {
    const r = findPatchTarget('x y x', 'x')
    expect('error' in r && r.error).toContain('more than once')
  })

  test('whitespace-tolerant match maps to raw offsets', () => {
    // The quoted text lost its indentation (a transcript re-quote); exact match fails,
    // the tolerant pass still lands on the indented original.
    const content = 'line one\n  foo step\n  bar step\nline four'
    const r = findPatchTarget(content, 'foo step\nbar step')
    expect('start' in r).toBe(true)
    if ('start' in r) {
      expect(content.slice(r.start, r.end)).toBe('  foo step\n  bar step')
    }
  })
})

describe('skill_manage', () => {
  test('create stamps origin, writes the file, records the ledger', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    const r = await tool.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    expect(r.success).toBe(true)
    const written = readFileSync(join(skillsDir, 'wine-probe-capture/SKILL.md'), 'utf8')
    expect(written).toContain('origin: agent')
    expect(written).toContain('# Wine Probe Capture')
    expect(readLedger(ledgerDir)).toHaveLength(1)
  })

  test('create refuses an existing skill and points at patch', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    await tool.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    const r = await tool.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('patch')
  })

  test('create with structural lint errors is not written', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    const r = await tool.execute(
      { action: 'create', name: 'BadName', content: GOOD_BODY },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(existsSync(join(skillsDir, 'BadName'))).toBe(false)
  })

  test('patch replaces uniquely matching text', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    await tool.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    const r = await tool.execute(
      {
        action: 'patch',
        name: 'wine-probe-capture',
        old_text: 'Run the probe script.',
        new_text: 'Run the probe script with WINEDEBUG=+loaddll.',
      },
      skillsDir,
    )
    expect(r.success).toBe(true)
    expect(readFileSync(join(skillsDir, 'wine-probe-capture/SKILL.md'), 'utf8')).toContain(
      'WINEDEBUG=+loaddll',
    )
    expect(readLedger(ledgerDir)).toHaveLength(2)
  })

  test('background actor may not touch non-agent skills', async () => {
    // A hand-authored skill without origin: agent frontmatter.
    mkdirSync(join(skillsDir, 'user-skill'), { recursive: true })
    writeFileSync(join(skillsDir, 'user-skill/SKILL.md'), GOOD_BODY)
    const tool = createSkillManageTool([skillsDir], ledgerDir, { actor: 'background' })
    const r = await tool.execute(
      { action: 'patch', name: 'user-skill', old_text: 'probe', new_text: 'x' },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('not agent-created')
  })

  test('archive moves the skill, never deletes', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    await tool.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    const r = await tool.execute({ action: 'archive', name: 'wine-probe-capture' }, skillsDir)
    expect(r.success).toBe(true)
    expect(existsSync(join(skillsDir, 'wine-probe-capture'))).toBe(false)
    expect(existsSync(join(skillsDir, '.archive/wine-probe-capture/SKILL.md'))).toBe(true)
  })
})

describe('background actor on agent-owned skills', () => {
  test('background CAN patch a skill created by skill_manage (provenance round-trip)', async () => {
    // Regression: provenance was stamped under a nested metadata: key the parser does not
    // read, so isAgentOwned was false even for the tool's own creations and the review fork
    // could never evolve anything.
    const creator = createSkillManageTool([skillsDir], ledgerDir)
    await creator.execute(
      { action: 'create', name: 'wine-probe-capture', content: GOOD_BODY },
      skillsDir,
    )
    const background = createSkillManageTool([skillsDir], ledgerDir, { actor: 'background' })
    const r = await background.execute(
      {
        action: 'patch',
        name: 'wine-probe-capture',
        old_text: 'Run the probe script.',
        new_text: 'Run the probe script under WINEDEBUG.',
      },
      skillsDir,
    )
    expect(r.success).toBe(true)
  })
})

describe('registration', () => {
  test('offered with a skills dir, withheld when [tools] skill_manage = false', async () => {
    const { createDefaultToolExecutor } = await import('../../src/tools/index')
    const { makeConfig, makeWorkspace } = await import('../agent/helpers')
    const workspace = makeWorkspace()
    const config = makeConfig(workspace)
    config.skills = { dirs: [join(workspace, 'skills')] }
    const names = () =>
      createDefaultToolExecutor(config)
        .getDefinitions()
        .map((d) => d.name)
    expect(names()).toContain('skill_manage')
    config.tools.skillManage = false
    expect(names()).not.toContain('skill_manage')
  })
})

/**
 * 2026-11-30: the system prompt lists skills by title ("⏳ Run Long Jobs") and skill_read takes
 * that, but skill_manage wanted the directory name (long-jobs), which the model never sees.
 */
describe('names as the Available Skills list shows them', () => {
  const LONG_JOBS = `---\nopenclaw:\n  emoji: "⏳"\n---\n\n# Run Long Jobs\n\nUse when a command takes minutes.\n\n## When to Use\n\nBuilds.\n\n## Instructions\n\n1. Start it.`

  beforeEach(() => {
    mkdirSync(join(skillsDir, 'long-jobs'), { recursive: true })
    writeFileSync(join(skillsDir, 'long-jobs/SKILL.md'), LONG_JOBS)
  })

  for (const name of ['⏳ Run Long Jobs', 'Run Long Jobs', 'run-long-jobs', 'long-jobs']) {
    test(`patch finds the skill by "${name}"`, async () => {
      const tool = createSkillManageTool([skillsDir], ledgerDir)
      const r = await tool.execute(
        { action: 'patch', name, old_text: '1. Start it.', new_text: '1. Start it with setsid.' },
        skillsDir,
      )
      expect(r.output).toContain('Patched skill "long-jobs"')
      expect(readFileSync(join(skillsDir, 'long-jobs/SKILL.md'), 'utf8')).toContain('setsid')
      expect(readLedger(ledgerDir)[0]?.path).toBe(join(skillsDir, 'long-jobs/SKILL.md'))
    })
  }

  test('archive by title moves the directory under its own name', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    const r = await tool.execute({ action: 'archive', name: '⏳ Run Long Jobs' }, skillsDir)
    expect(r.success).toBe(true)
    expect(existsSync(join(skillsDir, '.archive/long-jobs/SKILL.md'))).toBe(true)
  })

  test('not found lists the directory names it can edit, and says bundled ones are read-only', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    const r = await tool.execute(
      { action: 'patch', name: 'Code Review', old_text: 'a', new_text: 'b' },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('long-jobs ("Run Long Jobs")')
    expect(r.output).toContain('read-only')
  })

  test('create still demands a kebab-case directory name', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir)
    const r = await tool.execute(
      { action: 'create', name: 'Wine Probe Capture', content: GOOD_BODY },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('Invalid skill name')
  })

  test('background actor still may not patch a user skill reached by its title', async () => {
    const tool = createSkillManageTool([skillsDir], ledgerDir, { actor: 'background' })
    const r = await tool.execute(
      { action: 'patch', name: '⏳ Run Long Jobs', old_text: '1. Start it.', new_text: 'x' },
      skillsDir,
    )
    expect(r.success).toBe(false)
    expect(r.output).toContain('not agent-created')
    expect(readFileSync(join(skillsDir, 'long-jobs/SKILL.md'), 'utf8')).toBe(LONG_JOBS)
  })
})
