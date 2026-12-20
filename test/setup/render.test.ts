import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lineDiff } from '../../src/setup/diff'
import { chooseDestination, type SetupPlan } from '../../src/setup/plan'
import { renderConfig } from '../../src/setup/render'
import { validateConfig } from '../../src/setup/write'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-setup-render-'))
  dirs.push(dir)
  return dir
}

function loads(plan: SetupPlan) {
  const dir = tmp()
  const path = join(dir, 'egirl.toml')
  const content = renderConfig(plan, { isFragment: false })
  writeFileSync(path, content)
  return validateConfig({ path, loadPath: path, isFragment: false, envDir: dir }, content)
}

describe('renderConfig through the real loader', () => {
  test('llama-server operator', () => {
    const workspace = join(tmp(), 'ws')
    const result = loads({
      workspace,
      operator: {
        kind: 'local',
        endpoint: 'http://127.0.0.1:8195',
        model: 'B6-27B-Q8_0.gguf',
        contextLength: 32768,
        isContextKnown: true,
        isHosted: false,
        serverLabel: 'llama-server',
      },
      codeAgent: 'claude',
      embeddings: { provider: 'qwen3-vl', endpoint: 'http://127.0.0.1:8082' },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.local).toMatchObject({ model: 'B6-27B-Q8_0.gguf', contextLength: 32768 })
    expect(result.config.local.isHosted).toBeUndefined()
    expect(result.config.local.embeddings).toMatchObject({ provider: 'qwen3-vl', dimensions: 2048 })
    expect(result.config.channels.codeAgent?.provider).toBe('claude')
    expect(result.config.tools.codeAgent).toBe(true)
    // A package ships no base egirl.toml to turn the task runner on: setup's file has to.
    expect(result.config.tools.tasks).toBe(true)
  })

  test('hosted operator, no code agent, llamacpp embeddings', () => {
    const result = loads({
      workspace: join(tmp(), 'ws'),
      operator: {
        kind: 'local',
        endpoint: 'http://127.0.0.1:11434',
        model: 'qwen3:32b',
        contextLength: 32768,
        isContextKnown: false,
        isHosted: true,
        serverLabel: 'Ollama',
      },
      codeAgent: 'none',
      embeddings: { provider: 'llamacpp', endpoint: 'http://127.0.0.1:8083' },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.local.isHosted).toBe(true)
    expect(result.config.local.embeddings?.dimensions).toBe(768)
    expect(result.config.tools.codeAgent).toBe(false)
    expect(result.config.channels.codeAgent).toBeUndefined()
  })

  test('Claude operator', () => {
    const result = loads({
      workspace: join(tmp(), 'ws'),
      operator: { kind: 'claude' },
      codeAgent: 'codex',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.local.isClaude).toBe(true)
    expect(result.config.operator?.provider).toBe('claude')
    expect(result.config.local.embeddings).toBeUndefined()
  })

  test('Antigravity operator and code agent', () => {
    const bin = join(tmp(), 'agy_acp_server.par')
    const result = loads({
      workspace: join(tmp(), 'ws'),
      operator: { kind: 'antigravity', binaryPath: bin, model: 'gemini-3-pro' },
      codeAgent: 'antigravity',
      antigravityPath: bin,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.operator?.provider).toBe('antigravity')
    expect(result.config.operator?.antigravityPath).toBe(bin)
    expect(result.config.operator?.model).toBe('gemini-3-pro')
    expect(result.config.local.isAntigravity).toBe(true)
    expect(result.config.channels.codeAgent?.provider).toBe('antigravity')
    expect(result.config.channels.codeAgent?.antigravityPath).toBe(bin)
  })

  test('Codex operator', () => {
    const result = loads({
      workspace: join(tmp(), 'ws'),
      operator: { kind: 'codex', model: 'gpt-5-codex' },
      codeAgent: 'none',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.operator?.provider).toBe('codex')
    expect(result.config.operator?.model).toBe('gpt-5-codex')
    expect(result.config.local.isNone).toBe(true)
  })

  test('Windows workspace paths survive as TOML', () => {
    const workspace = 'C:\\Users\\Developer\\Game Projects\\workspace'
    const content = renderConfig(
      { workspace, operator: { kind: 'claude' }, codeAgent: 'none' },
      { isFragment: false },
    )
    expect(content).toContain(`path = ${JSON.stringify(workspace)}`)
    expect(Bun.TOML.parse(content)).toMatchObject({ workspace: { path: workspace } })
  })
})

describe('chooseDestination', () => {
  const checkout = (root: string): void => {
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'egirl.toml'), '')
    writeFileSync(join(root, 'src', 'index.ts'), '')
  }

  test('a checkout gets egirl.d/local.toml, loaded through its egirl.toml', () => {
    const root = tmp()
    checkout(root)
    const dest = chooseDestination({ cwd: root, home: tmp(), env: {}, exists: existsSync })
    expect(dest).toEqual({
      path: join(root, 'egirl.d', 'local.toml'),
      loadPath: join(root, 'egirl.toml'),
      isFragment: true,
      envDir: root,
    })
  })

  test('anywhere else, ~/.egirl/egirl.toml', () => {
    const home = tmp()
    const dest = chooseDestination({ cwd: tmp(), home, env: {}, exists: existsSync })
    expect(dest.path).toBe(join(home, '.egirl', 'egirl.toml'))
    expect(dest.isFragment).toBe(false)
  })

  test('--config wins; EGIRL_CONFIG naming a checkout (the launcher) means its fragment', () => {
    const root = tmp()
    checkout(root)
    const cwd = tmp()
    expect(
      chooseDestination({
        cwd,
        home: tmp(),
        env: {},
        configFlag: 'x/egirl.toml',
        exists: existsSync,
      }).path,
    ).toBe(join(cwd, 'x', 'egirl.toml'))
    const viaLauncher = chooseDestination({
      cwd,
      home: tmp(),
      env: { EGIRL_CONFIG: join(root, 'egirl.toml') },
      exists: existsSync,
    })
    expect(viaLauncher.path).toBe(join(root, 'egirl.d', 'local.toml'))
  })
})

test('lineDiff shows only what changed', () => {
  expect(lineDiff('a\nb\nc\n', 'a\nB\nc\n')).toEqual(['- b', '+ B'])
  expect(lineDiff('same\n', 'same\n')).toEqual([])
})
