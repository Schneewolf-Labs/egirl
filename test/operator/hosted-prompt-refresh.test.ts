import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/agent/context'
import { HostedSession } from '../../src/operator/hosted'
import { type Drive, emptyOutcome } from '../../src/operator/hosted-types'
import type { Operator } from '../../src/operator/types'
import type { Skill } from '../../src/skills/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from '../agent/helpers'

const workspaces: string[] = []

afterEach(() => {
  setSystemTime()
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

function setup() {
  const workspace = makeWorkspace()
  workspaces.push(workspace)
  writeFileSync(join(workspace, 'SOUL.md'), 'Original test persona.')
  writeFileSync(join(workspace, 'MEMORY.md'), 'Original working memory.')
  const config = makeConfig(workspace)
  const toolExecutor = makeExecutorWithNoop()
  const skills: Skill[] = [
    {
      name: 'test-review',
      description: 'Review the test plan.',
      content: 'Private skill body.',
      metadata: {},
      baseDir: workspace,
      enabled: true,
    },
  ]
  const additionalContext = 'Channel: prompt refresh regression'
  const session = new HostedSession(
    {
      config,
      toolExecutor,
      sessionId: 'test:hosted-prompt-refresh',
      localProvider: { name: 'stub', chat: async () => stubResponse() },
      skills,
      additionalContext,
    },
    {} as Operator,
    'codex',
    200_000,
  )
  return { session, workspace, config, toolExecutor, skills, additionalContext }
}

const outcome = { ...emptyOutcome(), content: 'ok', turns: 1, sawAssistant: true }

describe('hosted prompt snapshots', () => {
  test('refreshes workspace and date while preserving context and prompt options', async () => {
    setSystemTime(new Date(2026, 10, 30, 12))
    const { session, workspace, config, toolExecutor, skills, additionalContext } = setup()
    const context = session.getContext()
    const messages = context.messages
    context.conversationSummary = 'Retain this summary.'
    session.setThinking('high')
    writeFileSync(join(workspace, 'SOUL.md'), 'Persona edited before the first turn.')
    const seen: string[] = []
    const drive: Drive = async (turn) => {
      seen.push(session.getContext().systemPrompt)
      expect(turn.thinking).toBe('high')
      return outcome
    }

    await session.run('one', {}, drive)
    expect(seen[0]).toContain('Persona edited before the first turn.')
    expect(seen[0]).toContain('Original working memory.')
    expect(seen[0]).toContain('Current date: 2026-11-30')

    setSystemTime(new Date(2026, 11, 1, 12))
    writeFileSync(join(workspace, 'IDENTITY.md'), 'Updated identity.')
    writeFileSync(join(workspace, 'SOUL.md'), 'Updated persona.')
    writeFileSync(join(workspace, 'AGENTS.md'), 'Updated operating instructions.')
    writeFileSync(join(workspace, 'USER.md'), 'Preference: Updated user preference.')
    writeFileSync(join(workspace, 'MEMORY.md'), 'Updated working memory.')
    await session.run('two', {}, drive)

    const expected = buildSystemPrompt(config, {
      tools: toolExecutor.getDefinitions(),
      skills,
      additionalContext,
    })
    expect(seen[1]).toBe(expected.full)
    expect(context.systemPrompt).toBe(expected.full)
    expect(context.stablePromptPrefix).toBe(expected.stable)
    expect(context.volatilePromptSuffix).toBe(expected.volatile)
    for (const text of [
      'Updated identity.',
      'Updated persona.',
      'Updated operating instructions.',
      'Updated user preference.',
      'test-review',
      'does nothing',
    ]) {
      expect(context.stablePromptPrefix).toContain(text)
    }
    expect(context.systemPrompt).not.toContain('Private skill body.')
    expect(context.systemPrompt).not.toContain('Original working memory.')
    expect(context.systemPrompt).not.toContain('Persona edited before the first turn.')
    expect(context.volatilePromptSuffix).toContain('Updated working memory.')
    expect(context.volatilePromptSuffix).toContain(additionalContext)
    expect(context.volatilePromptSuffix).toContain('Current date: 2026-12-01')
    expect(context.volatilePromptSuffix).not.toContain('Current date: 2026-11-30')
    expect(session.getContext()).toBe(context)
    expect(context.messages).toBe(messages)
    expect(context.sessionId).toBe('test:hosted-prompt-refresh')
    expect(context.workspaceDir).toBe(workspace)
    expect(context.conversationSummary).toBe('Retain this summary.')
    expect(messages).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'two' },
      { role: 'assistant', content: 'ok' },
    ])
  })

  test('a queued turn refreshes on admission without changing the active snapshot', async () => {
    const { session, workspace } = setup()
    let markStarted = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let activePrompt = ''
    let nextPrompt = ''
    const first = session.run('one', {}, async () => {
      activePrompt = session.getContext().systemPrompt
      markStarted()
      await gate
      return outcome
    })
    await started
    const second = session.run('two', {}, async () => {
      nextPrompt = session.getContext().systemPrompt
      return outcome
    })
    try {
      writeFileSync(join(workspace, 'SOUL.md'), 'Persona edited while a turn is running.')
      writeFileSync(join(workspace, 'MEMORY.md'), 'Memory edited while a turn is running.')
      await Promise.resolve()
      expect(nextPrompt).toBe('')
      expect(session.getContext().systemPrompt).toBe(activePrompt)
    } finally {
      release()
      await Promise.all([first, second])
    }
    expect(nextPrompt).toContain('Persona edited while a turn is running.')
    expect(nextPrompt).toContain('Memory edited while a turn is running.')
    expect(nextPrompt).not.toBe(activePrompt)
    expect(session.getContext().messages).toHaveLength(4)
  })
})
