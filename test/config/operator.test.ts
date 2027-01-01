import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { loadConfig } from '../../src/config/index'
import { createProviderRegistry } from '../../src/providers'

describe('[operator] config', () => {
  let dir: string
  const savedConfig = process.env.EGIRL_CONFIG
  const savedModel = process.env.EGIRL_LOCAL_MODEL

  function write(section: string): void {
    const path = join(dir, 'egirl.toml')
    writeFileSync(
      path,
      `[workspace]\npath = "${dir}/workspace"\n\n[local]\nmodel = "m"\n${section}`,
    )
    process.env.EGIRL_CONFIG = path
  }

  beforeEach(() => {
    delete process.env.EGIRL_LOCAL_MODEL
    dir = mkdtempSync(join(tmpdir(), 'egirl-operator-')).replace(/\\/g, '/')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (savedConfig === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = savedConfig
    if (savedModel === undefined) delete process.env.EGIRL_LOCAL_MODEL
    else process.env.EGIRL_LOCAL_MODEL = savedModel
  })

  test('is absent unless configured: the local loop drives', () => {
    write('')
    expect(loadConfig().operator).toBeUndefined()
  })

  test('an instance fragment can choose its own operator', () => {
    write('\n[instances.ag]\n[instances.ag.operator]\nprovider = "antigravity"\n')
    expect(loadConfig({ instance: 'ag' }).operator).toEqual({ provider: 'antigravity' })
  })

  test('names the Codex operator', () => {
    write('\n[operator]\nprovider = "codex"\n')
    expect(loadConfig().operator).toEqual({ provider: 'codex' })
  })

  test('Codex and Antigravity image generation is off unless the instance opts in', () => {
    write('\n[operator]\nprovider = "codex"\nimage_generation = false\n')
    expect(loadConfig().operator).toEqual({ provider: 'codex' })
    write('\n[operator]\nprovider = "codex"\nimage_generation = true\n')
    expect(loadConfig().operator).toEqual({ provider: 'codex', imageGeneration: true })
    write('\n[operator]\nprovider = "antigravity"\nimage_generation = false\n')
    expect(loadConfig().operator).toEqual({ provider: 'antigravity' })
    write('\n[operator]\nprovider = "antigravity"\nimage_generation = true\n')
    expect(loadConfig().operator).toEqual({ provider: 'antigravity', imageGeneration: true })
  })

  test('image generation requires Codex or Antigravity', () => {
    write('\n[operator]\nprovider = "local"\nimage_generation = true\n')
    expect(() => loadConfig()).toThrow(/image_generation needs provider = "codex" or "antigravity"/)
  })

  test('Codex side work stays enabled without a llama endpoint', () => {
    write('provider = "codex"\n[operator]\nprovider = "codex"\nmodel = "operator-model"\n')
    const config = loadConfig()
    expect(config.local.isCodex).toBe(true)
    expect(config.local.isNone).toBeUndefined()
    expect(config.local.model).toBe('m')
    expect(config.operator?.model).toBe('operator-model')
    const registry = createProviderRegistry(config)
    expect(registry.local.name).toBe('codex:m')
    expect(registry.auxiliary).toBeUndefined()
  })

  test('Codex helpers require a Codex operator', () => {
    for (const operator of ['', 'local', 'antigravity']) {
      write(
        'provider = "codex"\n' + (operator ? '[operator]\nprovider = "' + operator + '"\n' : ''),
      )
      expect(() => loadConfig()).toThrow('needs [operator] provider = "codex"')
    }
  })

  test('Codex helpers require an explicit model instead of the llama default', () => {
    for (const model of ['', 'model = "  "']) {
      writeFileSync(
        join(dir, 'egirl.toml'),
        '[workspace]\npath = "' +
          dir +
          '"\n[local]\nprovider = "codex"\n' +
          model +
          '\n[operator]\nprovider = "codex"\n',
      )
      process.env.EGIRL_CONFIG = join(dir, 'egirl.toml')
      expect(() => loadConfig()).toThrow('requires an explicit Codex model')
    }
  })

  test('Codex helpers reject alternate side-work routing', () => {
    for (const extra of [
      'hosted = true',
      '[local.auxiliary]\nmodel = "aux"',
      '[local.witchgrid]\nurl = "http://unused"\nprofile = "unused"',
    ]) {
      write('provider = "codex"\n' + extra + '\n[operator]\nprovider = "codex"\n')
      expect(() => loadConfig()).toThrow('cannot use auxiliary, witchgrid or hosted')
    }
  })

  test('names the Grok operator with optional model, grok_path and grok_home', () => {
    writeFileSync(
      join(dir, 'egirl.toml'),
      `[workspace]\npath = "${dir}/workspace"\n\n[operator]\nprovider = "grok"\nmodel = "grok-4.7"\ngrok_path = "${dir}/bin/grok"\ngrok_home = "${dir}/grok-home"\n`,
    )
    process.env.EGIRL_CONFIG = join(dir, 'egirl.toml')
    const config = loadConfig()
    expect(config.operator).toEqual({
      provider: 'grok',
      model: 'grok-4.7',
      grokPath: resolve(dir, 'bin', 'grok'),
      grokHome: resolve(dir, 'grok-home'),
    })
    // Omitting [local] on a hosted Grok operator defaults side work to none.
    expect(config.local.isNone).toBe(true)
  })

  test('image generation rejects Grok operator', () => {
    write('\n[operator]\nprovider = "grok"\nimage_generation = true\n')
    expect(() => loadConfig()).toThrow(/image_generation needs provider = "codex" or "antigravity"/)
  })

  test('an unknown provider is rejected', () => {
    write('\n[operator]\nprovider = "gpt"\n')
    expect(() => loadConfig()).toThrow()
  })
})
