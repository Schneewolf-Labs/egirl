import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadConfig } from '../../src/config/index'

describe('[image_gen] config', () => {
  let dir: string
  const savedConfig = process.env.EGIRL_CONFIG
  const savedKey = process.env.TEST_IMAGE_KEY
  const savedGeminiKey = process.env.GEMINI_API_KEY

  function write(section: string): void {
    const path = join(dir, 'egirl.toml')
    writeFileSync(
      path,
      `[workspace]\npath = "${dir}/workspace"\n\n[local]\nmodel = "m"\n${section}`,
    )
    process.env.EGIRL_CONFIG = path
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-imagegen-cfg-')).replace(/\\/g, '/')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (savedConfig === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = savedConfig
    if (savedKey === undefined) delete process.env.TEST_IMAGE_KEY
    else process.env.TEST_IMAGE_KEY = savedKey
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = savedGeminiKey
  })

  test('is absent unless a backend is configured', () => {
    write('')
    expect(loadConfig().imageGen).toBeUndefined()
    write('\n[image_gen]\n')
    expect(loadConfig().imageGen).toBeUndefined()
  })

  test('resolves backends with defaults, the key from env, and the first as default', () => {
    process.env.TEST_IMAGE_KEY = 'tok'
    write(`
[[image_gen.backends]]
name = "qwen"
endpoint = "http://192.168.8.218:19182/v1/"
model = "qwen-image-2.1"
description = "Natural-language prompts."
api_key_env = "TEST_IMAGE_KEY"

[[image_gen.backends]]
name = "sdxl"
endpoint = "http://einhorn:8080"
timeout_ms = 60000
edits = false
extras = "sd_cpp"
`)
    expect(loadConfig().imageGen).toEqual({
      defaultBackend: 'qwen',
      backends: [
        {
          name: 'qwen',
          provider: 'openai',
          endpoint: 'http://192.168.8.218:19182',
          model: 'qwen-image-2.1',
          description: 'Natural-language prompts.',
          apiKey: 'tok',
          timeoutMs: 300_000,
          edits: true,
          extras: 'fields',
        },
        {
          name: 'sdxl',
          provider: 'openai',
          endpoint: 'http://einhorn:8080',
          timeoutMs: 60_000,
          edits: false,
          extras: 'sd_cpp',
        },
      ],
    })
  })

  test('resolves a gemini backend with Google defaults and supports overrides', () => {
    process.env.GEMINI_API_KEY = 'g-default'
    process.env.TEST_IMAGE_KEY = 'g-custom'
    write(`
[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"

[[image_gen.backends]]
name = "nb2"
provider = "GEMINI"
endpoint = "https://proxy.example.com/v1beta/"
model = "gemini-3.1-flash-image"
api_key_env = "TEST_IMAGE_KEY"
description = "Nano Banana 2 via proxy."
`)
    expect(loadConfig().imageGen).toEqual({
      defaultBackend: 'nanobanana',
      backends: [
        {
          name: 'nanobanana',
          provider: 'gemini',
          endpoint: 'https://generativelanguage.googleapis.com',
          model: 'gemini-nano-banana-3',
          apiKey: 'g-default',
          timeoutMs: 300_000,
          edits: true,
          extras: 'fields',
        },
        {
          name: 'nb2',
          provider: 'gemini',
          endpoint: 'https://proxy.example.com',
          model: 'gemini-3.1-flash-image',
          description: 'Nano Banana 2 via proxy.',
          apiKey: 'g-custom',
          timeoutMs: 300_000,
          edits: true,
          extras: 'fields',
        },
      ],
    })
  })

  test('default names a backend', () => {
    write(`
[image_gen]
default = "SDXL"
[[image_gen.backends]]
name = "qwen"
endpoint = "http://a"
[[image_gen.backends]]
name = "sdxl"
endpoint = "http://b"
`)
    expect(loadConfig().imageGen?.defaultBackend).toBe('sdxl')
  })

  test('a profile can carry the section', () => {
    write(`
[defaults]
profile = "art"
[profiles.art.image_gen]
[[profiles.art.image_gen.backends]]
name = "qwen"
endpoint = "http://a"
`)
    expect(loadConfig().imageGen?.backends[0]?.name).toBe('qwen')
  })

  test('rejects a default that names no backend', () => {
    write(`
[image_gen]
default = "flux"
[[image_gen.backends]]
name = "qwen"
endpoint = "http://a"
`)
    expect(() => loadConfig()).toThrow(/default "flux" names no backend/)
  })

  test('rejects duplicate names and a non-http endpoint', () => {
    write(`
[[image_gen.backends]]
name = "qwen"
endpoint = "http://a"
[[image_gen.backends]]
name = "Qwen"
endpoint = "http://b"
`)
    expect(() => loadConfig()).toThrow(/used twice/)
    write(`
[[image_gen.backends]]
name = "qwen"
endpoint = "merlin:19182"
`)
    expect(() => loadConfig()).toThrow(/must be an http\(s\) URL/)
  })

  test('rejects an unknown extras mode', () => {
    write(`
[[image_gen.backends]]
name = "sdxl"
endpoint = "http://a"
extras = "comfy"
`)
    expect(() => loadConfig()).toThrow(/extras must be "fields" or "sd_cpp", got "comfy"/)
  })

  test('rejects an unknown provider or extras on gemini', () => {
    write(`
[[image_gen.backends]]
name = "nb"
provider = "vertex"
`)
    expect(() => loadConfig()).toThrow(/provider must be "openai" or "gemini", got "vertex"/)
    write(`
[[image_gen.backends]]
name = "nb"
provider = "gemini"
extras = "sd_cpp"
`)
    expect(() => loadConfig()).toThrow(/extras is only for provider = "openai"/)
  })

  test('rejects a backend without an endpoint', () => {
    write(`
[[image_gen.backends]]
name = "qwen"
`)
    expect(() => loadConfig()).toThrow()
  })

  test('keyless gemini backend routes through Antigravity built-in image gen when on Antigravity operator', () => {
    delete process.env.GEMINI_API_KEY
    write(`
[operator]
provider = "antigravity"

[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"
`)
    const config = loadConfig()
    expect(config.operator).toEqual({ provider: 'antigravity', imageGeneration: true })
    expect(config.imageGen).toBeUndefined()
  })

  test('keyless gemini backend alongside another backend enables Antigravity image gen and keeps the other backend', () => {
    delete process.env.GEMINI_API_KEY
    write(`
[operator]
provider = "antigravity"

[image_gen]
default = "nanobanana"

[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"

[[image_gen.backends]]
name = "qwen"
endpoint = "http://merlin:19182"
`)
    const config = loadConfig()
    expect(config.operator).toEqual({ provider: 'antigravity', imageGeneration: true })
    expect(config.imageGen).toEqual({
      defaultBackend: 'qwen',
      backends: [
        {
          name: 'qwen',
          provider: 'openai',
          endpoint: 'http://merlin:19182',
          timeoutMs: 300_000,
          edits: true,
          extras: 'fields',
        },
      ],
    })
  })

  test('gemini backend with an API key stays on the Gemini API even on Antigravity', () => {
    process.env.GEMINI_API_KEY = 'g-live-key'
    write(`
[operator]
provider = "antigravity"

[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"
`)
    const config = loadConfig()
    expect(config.operator).toEqual({ provider: 'antigravity' })
    expect(config.imageGen?.backends).toHaveLength(1)
    expect(config.imageGen?.backends[0]?.apiKey).toBe('g-live-key')
  })

  test('keyless gemini backend with a custom endpoint stays on HTTP even on Antigravity', () => {
    delete process.env.GEMINI_API_KEY
    write(`
[operator]
provider = "antigravity"

[[image_gen.backends]]
name = "nb-proxy"
provider = "gemini"
endpoint = "http://proxy.internal:8080"
`)
    const config = loadConfig()
    expect(config.operator).toEqual({ provider: 'antigravity' })
    expect(config.imageGen?.backends).toHaveLength(1)
    expect(config.imageGen?.backends[0]?.endpoint).toBe('http://proxy.internal:8080')
  })

  test('keyless gemini backend on a non-Antigravity operator stays as a Gemini API backend', () => {
    delete process.env.GEMINI_API_KEY
    write(`
[operator]
provider = "claude"

[[image_gen.backends]]
name = "nanobanana"
provider = "gemini"
`)
    const config = loadConfig()
    expect(config.operator).toEqual({ provider: 'claude' })
    expect(config.imageGen?.backends).toHaveLength(1)
    expect(config.imageGen?.backends[0]?.provider).toBe('gemini')
    expect(config.imageGen?.backends[0]?.apiKey).toBeUndefined()
  })
})
