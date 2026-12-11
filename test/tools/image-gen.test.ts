import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImageBackendConfig } from '../../src/config'
import { createDefaultToolExecutor } from '../../src/tools'
import { geminiImageConfig, readGeminiInputs } from '../../src/tools/builtin/image-gemini'
import { createImageGenTools } from '../../src/tools/builtin/image-gen'
import { resolveSize } from '../../src/tools/builtin/image-params'
import type { Tool } from '../../src/tools/types'
import { makeConfig } from '../agent/helpers'

/** A tiny PNG-ish payload: the PNG signature then some bytes, so the extension sniff says png. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9])

interface Seen {
  path: string
  auth: string | null
  googKey: string | null
  json?: Record<string, unknown>
  form?: FormData
}

type Mode =
  | 'ok'
  | 'error'
  | 'slow'
  | 'no-b64'
  | 'url-only'
  | 'text-error'
  | 'gemini-thought'
  | 'gemini-blocked'
  | 'gemini-safety'
  | 'gemini-text-only'
  | 'gemini-second-fails'

let mode: Mode = 'ok'
let seen: Seen[] = []

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const entry: Seen = {
      path,
      auth: req.headers.get('authorization'),
      googKey: req.headers.get('x-goog-api-key'),
    }
    if (path === '/v1/images/edits') entry.form = await req.formData()
    else entry.json = (await req.json()) as Record<string, unknown>
    seen.push(entry)
    if (mode === 'error') {
      return Response.json(
        { error: { message: 'n above the cap of 2', type: 'invalid_request_error', code: null } },
        { status: 400 },
      )
    }
    if (mode === 'text-error') return new Response('upstream exploded', { status: 503 })
    if (mode === 'slow') await Bun.sleep(1500)
    if (path.startsWith('/v1beta/models/')) {
      if (mode === 'gemini-second-fails' && seen.length >= 2) {
        return Response.json({ error: { code: 429, message: 'quota exhausted' } }, { status: 429 })
      }
      if (mode === 'gemini-blocked') {
        return Response.json({
          promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'policy hit' },
        })
      }
      if (mode === 'gemini-safety') {
        return Response.json({
          candidates: [{ finishReason: 'IMAGE_SAFETY', finishMessage: 'filtered' }],
        })
      }
      if (mode === 'gemini-text-only') {
        return Response.json({
          candidates: [
            { content: { parts: [{ text: 'I cannot draw that.' }] }, finishReason: 'STOP' },
          ],
        })
      }
      if (mode === 'gemini-thought') {
        return Response.json({
          modelVersion: 'gemini-nano-banana-3',
          candidates: [
            {
              content: {
                parts: [
                  {
                    thought: true,
                    inlineData: { mimeType: 'image/jpeg', data: JPEG.toString('base64') },
                  },
                  { thought: true, text: 'drafting composition' },
                  { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        })
      }
      const img = seen.length % 2 === 1 ? PNG : JPEG
      const mimeType = seen.length % 2 === 1 ? 'image/png' : 'image/jpeg'
      return Response.json({
        modelVersion: 'gemini-nano-banana-3',
        candidates: [
          {
            content: { parts: [{ inlineData: { mimeType, data: img.toString('base64') } }] },
            finishReason: 'STOP',
          },
        ],
      })
    }
    if (mode === 'no-b64') return Response.json({ created: 1, data: [{ revised_prompt: null }] })
    if (mode === 'url-only') return Response.json({ created: 1, data: [{ url: 'http://x/y.png' }] })
    const n = Number(entry.json?.n ?? entry.form?.get('n') ?? 1)
    const data = Array.from({ length: n }, (_, i) => ({
      b64_json: (i % 2 === 0 ? PNG : JPEG).toString('base64'),
      revised_prompt: null,
    }))
    return Response.json({
      created: 1764720000,
      data,
      schneewolf: {
        model: 'qwen-image-2.1',
        seed: 42,
        steps: 30,
        size: '1024x1024',
        elapsed_ms: 57000,
      },
    })
  },
})

afterAll(() => server.stop(true))

const endpoint = `http://localhost:${server.port}`

function backend(overrides: Partial<ImageBackendConfig> = {}): ImageBackendConfig {
  return {
    name: 'qwen',
    provider: 'openai',
    endpoint,
    model: 'qwen-image-2.1',
    description: 'Qwen-Image: natural-language prompts, renders text well.',
    timeoutMs: 5000,
    edits: true,
    extras: 'fields',
    ...overrides,
  }
}

function tools(
  backends: ImageBackendConfig[],
  workspaceDir: string,
  allowPaths = true,
): Map<string, Tool> {
  const list = createImageGenTools({
    backends,
    defaultBackend: backends[0]?.name ?? '',
    workspaceDir,
    allowPaths,
  })
  return new Map(list.map((t) => [t.definition.name, t]))
}

function get(map: Map<string, Tool>, name: string): Tool {
  const tool = map.get(name)
  if (!tool) throw new Error(`no ${name}`)
  return tool
}

let ws: string
beforeEach(() => {
  mode = 'ok'
  seen = []
  ws = mkdtempSync(join(tmpdir(), 'egirl-imagegen-'))
})

describe('resolveSize', () => {
  test('WxH and auto pass through; aspect ratios and tiers map cleanly', () => {
    expect(resolveSize(undefined)).toEqual({})
    expect(resolveSize('1216x832')).toEqual({ size: '1216x832' })
    expect(resolveSize('auto')).toEqual({ size: 'auto' })
    expect(resolveSize('16:9')).toEqual({ size: '1024x576' })
    expect(resolveSize('9:16')).toEqual({ size: '576x1024' })
    expect(resolveSize('1:1')).toEqual({ size: '1024x1024' })
    expect(resolveSize('3:2')).toEqual({ size: '1024x704' })
    expect(resolveSize('2K')).toEqual({ size: '2048x2048' })
    expect(resolveSize('16:9 2K')).toEqual({ size: '2048x1152' })
    expect(resolveSize('big')).toHaveProperty('error')
  })

  test('geminiImageConfig maps ratios, tiers, and WxH natively', () => {
    expect(geminiImageConfig(undefined)).toBeUndefined()
    expect(geminiImageConfig('auto')).toBeUndefined()
    expect(geminiImageConfig('16:9')).toEqual({ aspectRatio: '16:9' })
    expect(geminiImageConfig('2k')).toEqual({ imageSize: '2K' })
    expect(geminiImageConfig('16:9 2K')).toEqual({ aspectRatio: '16:9', imageSize: '2K' })
    expect(geminiImageConfig('512')).toEqual({ imageSize: '512' })
    expect(geminiImageConfig('1024x1024')).toEqual({ aspectRatio: '1:1' })
    expect(geminiImageConfig('1920x1080')).toEqual({ aspectRatio: '16:9', imageSize: '2K' })
    expect(geminiImageConfig('3840x2160')).toEqual({ aspectRatio: '16:9', imageSize: '4K' })
    expect(geminiImageConfig('2:1')).toEqual({ aspectRatio: '16:9' })
    expect(geminiImageConfig('22:9')).toEqual({ aspectRatio: '21:9' })
  })
})

describe('generate_image', () => {
  test('posts JSON asking for b64_json and saves the decoded image under images/', async () => {
    const gen = get(tools([backend({ apiKey: 'sekrit' })], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'a cat on the moon' }, ws)
    expect(result.success).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.path).toBe('/v1/images/generations')
    expect(seen[0]?.auth).toBe('Bearer sekrit')
    expect(seen[0]?.json).toEqual({
      prompt: 'a cat on the moon',
      n: 1,
      response_format: 'b64_json',
      model: 'qwen-image-2.1',
    })
    expect(result.images).toHaveLength(1)
    const path = result.images?.[0] ?? ''
    expect(path.startsWith(join(ws, 'images'))).toBe(true)
    expect(path.endsWith('.png')).toBe(true)
    expect(readFileSync(path).equals(PNG)).toBe(true)
    expect(result.output).toContain('seed 42')
    expect(result.output).toContain('size 1024x1024')
    expect(result.output).toContain('57.0s')
    expect(result.output).toContain('images/')
  })

  test('n > 1 saves every image, each under its own name and extension', async () => {
    const gen = get(tools([backend()], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'p', n: 2 }, ws)
    expect(result.images).toHaveLength(2)
    const [a, b] = result.images ?? []
    expect(a).not.toBe(b)
    expect(readFileSync(a ?? '').equals(PNG)).toBe(true)
    expect(b?.endsWith('.jpg')).toBe(true)
    expect(readFileSync(b ?? '').equals(JPEG)).toBe(true)
  })

  test('n is capped at 4', async () => {
    const gen = get(tools([backend()], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'p', n: 9 }, ws)
    expect(seen[0]?.json?.n).toBe(4)
    expect(result.output).toContain('capped at 4')
  })

  test('the extensions and size pass through', async () => {
    const gen = get(tools([backend()], ws), 'generate_image')
    await gen.execute(
      { prompt: 'p', seed: 7, steps: 20, negative_prompt: 'blurry', guidance: 4.5, size: '16:9' },
      ws,
    )
    expect(seen[0]?.json).toMatchObject({
      seed: 7,
      steps: 20,
      negative_prompt: 'blurry',
      guidance: 4.5,
      size: '1024x576',
    })
  })

  test('an OpenAI error body is surfaced as the tool error', async () => {
    mode = 'error'
    const result = await get(tools([backend()], ws), 'generate_image').execute({ prompt: 'p' }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('HTTP 400')
    expect(result.output).toContain('n above the cap of 2')
  })

  test('a non-JSON error body is shown as text', async () => {
    mode = 'text-error'
    const result = await get(tools([backend()], ws), 'generate_image').execute({ prompt: 'p' }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('HTTP 503')
    expect(result.output).toContain('upstream exploded')
  })

  test('a timeout is a clear tool error', async () => {
    mode = 'slow'
    const gen = get(tools([backend({ timeoutMs: 100 })], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'p' }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('timed out')
  })

  test('a response with no b64_json is an error, and says so when it sent a url', async () => {
    mode = 'no-b64'
    const gen = get(tools([backend()], ws), 'generate_image')
    const none = await gen.execute({ prompt: 'p' }, ws)
    expect(none.success).toBe(false)
    expect(none.output).toContain('no b64_json')
    mode = 'url-only'
    const url = await gen.execute({ prompt: 'p' }, ws)
    expect(url.output).toContain('sent a url')
    expect(existsSync(join(ws, 'images'))).toBe(false)
  })

  test('an unreachable server is a tool error, not a throw', async () => {
    const gen = get(tools([backend({ endpoint: 'http://127.0.0.1:1' })], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'p' }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('Could not reach image backend qwen')
  })

  test('picks a backend by name, and refuses an unknown one', async () => {
    const t = tools([backend(), backend({ name: 'sdxl', model: 'sdxl-base' })], ws)
    const gen = get(t, 'generate_image')
    await gen.execute({ prompt: 'p', backend: 'SDXL' }, ws)
    expect(seen[0]?.json?.model).toBe('sdxl-base')
    const bad = await gen.execute({ prompt: 'p', backend: 'flux' }, ws)
    expect(bad.success).toBe(false)
    expect(bad.output).toContain('Unknown image backend "flux"')
  })

  test('the description lists each backend and its prompt style', () => {
    const t = tools([backend(), backend({ name: 'sdxl', description: 'Tag-style prompts.' })], ws)
    const desc = get(t, 'generate_image').definition.description
    expect(desc).toContain('qwen (default): Qwen-Image: natural-language prompts')
    expect(desc).toContain('sdxl: Tag-style prompts.')
  })

  test('a missing prompt is refused before any request', async () => {
    const result = await get(tools([backend()], ws), 'generate_image').execute({}, ws)
    expect(result.success).toBe(false)
    expect(seen).toHaveLength(0)
  })
})

describe('edit_image', () => {
  test('uploads the input images as multipart with the prompt and extensions', async () => {
    const input = join(ws, 'in.png')
    writeFileSync(input, PNG)
    const edit = get(tools([backend()], ws), 'edit_image')
    const result = await edit.execute({ prompt: 'make it blue', images: ['in.png'], seed: 3 }, ws)
    expect(result.success).toBe(true)
    const req = seen[0]
    expect(req?.path).toBe('/v1/images/edits')
    expect(req?.form?.get('prompt')).toBe('make it blue')
    expect(req?.form?.get('response_format')).toBe('b64_json')
    expect(req?.form?.get('seed')).toBe('3')
    const file = req?.form?.get('image') as File
    expect(Buffer.from(await file.arrayBuffer()).equals(PNG)).toBe(true)
    expect(result.images).toHaveLength(1)
  })

  test('several input images go as image[] parts', async () => {
    writeFileSync(join(ws, 'a.png'), PNG)
    writeFileSync(join(ws, 'b.jpg'), JPEG)
    await get(tools([backend()], ws), 'edit_image').execute(
      { prompt: 'combine', images: ['a.png', join(ws, 'b.jpg')] },
      ws,
    )
    const parts = seen[0]?.form?.getAll('image[]') as File[]
    expect(parts).toHaveLength(2)
    expect(Buffer.from(await (parts[1] as File).arrayBuffer()).equals(JPEG)).toBe(true)
  })

  test('takes attachment handles from the session', async () => {
    const dir = join(ws, 'attachments', 's1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'img1-abcd1234.png'), PNG)
    const edit = get(tools([backend()], ws, false), 'edit_image')
    const result = await edit.execute({ prompt: 'p', images: ['img1'] }, ws, { sessionId: 's1' })
    expect(result.success).toBe(true)
    expect(seen[0]?.form?.get('image')).toBeTruthy()
  })

  test('without file access, paths are refused', async () => {
    writeFileSync(join(ws, 'in.png'), PNG)
    const edit = get(tools([backend()], ws, false), 'edit_image')
    const result = await edit.execute({ prompt: 'p', images: ['in.png'] }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('Image paths are disabled')
    expect(seen).toHaveLength(0)
  })

  test('a missing input image is refused before any request', async () => {
    const edit = get(tools([backend()], ws), 'edit_image')
    const result = await edit.execute({ prompt: 'p', images: ['nope.png'] }, ws)
    expect(result.success).toBe(false)
    expect(result.output).toContain('nope.png')
    expect(seen).toHaveLength(0)
  })

  test('is not registered when no backend takes edits', () => {
    expect(tools([backend({ edits: false })], ws).has('edit_image')).toBe(false)
  })

  test('refuses a backend with edits = false', async () => {
    writeFileSync(join(ws, 'in.png'), PNG)
    const t = tools([backend(), backend({ name: 'sdxl', edits: false })], ws)
    const result = await get(t, 'edit_image').execute(
      { prompt: 'p', images: ['in.png'], backend: 'sdxl' },
      ws,
    )
    expect(result.success).toBe(false)
    expect(result.output).toContain('does not take edits')
    expect(get(t, 'edit_image').definition.description).not.toContain('sdxl')
  })
})

describe('extras = "sd_cpp"', () => {
  const EXTRA_RE = /^(.*) <sd_cpp_extra_args>(.*)<\/sd_cpp_extra_args>$/s

  function splitPrompt(prompt: unknown): { text: string; args: unknown } {
    const m = String(prompt).match(EXTRA_RE)
    if (!m) throw new Error(`no sd_cpp_extra_args block in ${String(prompt)}`)
    return { text: m[1] ?? '', args: JSON.parse(m[2] ?? '') }
  }

  const sd = () => backend({ name: 'sdxl', model: 'sdxl-base', extras: 'sd_cpp' })

  test('generations: the extensions go in the prompt block, not as top-level fields', async () => {
    const gen = get(tools([sd()], ws), 'generate_image')
    const result = await gen.execute(
      { prompt: 'a cat', seed: 7, steps: 12, negative_prompt: 'lowres', guidance: 6, size: '1:1' },
      ws,
    )
    expect(result.success).toBe(true)
    const json = seen[0]?.json ?? {}
    expect(Object.keys(json).sort()).toEqual(['model', 'n', 'prompt', 'response_format', 'size'])
    const { text, args } = splitPrompt(json.prompt)
    expect(text).toBe('a cat')
    expect(args).toEqual({
      seed: 7,
      negative_prompt: 'lowres',
      sample_params: { sample_steps: 12, guidance: { txt_cfg: 6 } },
    })
  })

  test('only the given extensions are in the block', async () => {
    const gen = get(tools([sd()], ws), 'generate_image')
    await gen.execute({ prompt: 'p', seed: 0 }, ws)
    expect(splitPrompt(seen[0]?.json?.prompt).args).toEqual({ seed: 0 })
    await gen.execute({ prompt: 'p', guidance: 3.5 }, ws)
    expect(splitPrompt(seen[1]?.json?.prompt).args).toEqual({
      sample_params: { guidance: { txt_cfg: 3.5 } },
    })
  })

  test('no extensions: no block, the prompt goes as written', async () => {
    await get(tools([sd()], ws), 'generate_image').execute({ prompt: 'just a cat' }, ws)
    expect(seen[0]?.json?.prompt).toBe('just a cat')
    expect(seen[0]?.json).not.toHaveProperty('seed')
  })

  test('edits: the block rides in the multipart prompt field', async () => {
    writeFileSync(join(ws, 'in.png'), PNG)
    const edit = get(tools([sd()], ws), 'edit_image')
    const result = await edit.execute(
      { prompt: 'make it blue', images: ['in.png'], seed: 3, steps: 20 },
      ws,
    )
    expect(result.success).toBe(true)
    const form = seen[0]?.form
    for (const key of ['seed', 'steps', 'negative_prompt', 'guidance']) {
      expect(form?.has(key)).toBe(false)
    }
    const { text, args } = splitPrompt(form?.get('prompt'))
    expect(text).toBe('make it blue')
    expect(args).toEqual({ seed: 3, sample_params: { sample_steps: 20 } })
  })

  test('a fields backend beside it is unchanged', async () => {
    const t = tools([backend(), sd()], ws)
    await get(t, 'generate_image').execute({ prompt: 'p', seed: 7, backend: 'qwen' }, ws)
    expect(seen[0]?.json).toMatchObject({ prompt: 'p', seed: 7 })
  })
})

describe('provider = "gemini" (Nano Banana)', () => {
  const nb = (overrides: Partial<ImageBackendConfig> = {}) =>
    backend({
      name: 'nanobanana',
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      description: 'Google Nano Banana 3.',
      apiKey: 'g-secret',
      ...overrides,
    })

  test('generations: posts generateContent with x-goog-api-key and saves the image', async () => {
    const gen = get(tools([nb()], ws), 'generate_image')
    const result = await gen.execute(
      { prompt: 'a nano banana dish', size: '16:9 2K', seed: 42, steps: 20, guidance: 5 },
      ws,
    )
    expect(result.success).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.path).toBe('/v1beta/models/gemini-nano-banana-3:generateContent')
    expect(seen[0]?.googKey).toBe('g-secret')
    expect(seen[0]?.auth).toBeNull()
    expect(seen[0]?.json).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'a nano banana dish' }] }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        seed: 42,
        imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
      },
    })
    expect(result.images).toHaveLength(1)
    const path = result.images?.[0] ?? ''
    expect(path.endsWith('.png')).toBe(true)
    expect(readFileSync(path).equals(PNG)).toBe(true)
    expect(result.output).toContain('model gemini-nano-banana-3')
    expect(result.output).toContain('seed 42')
  })

  test('edits: sends inlineData parts for multiple images and sniffs magic bytes when needed', async () => {
    writeFileSync(join(ws, 'a.png'), PNG)
    writeFileSync(join(ws, 'b.jpg'), JPEG)
    const edit = get(tools([nb()], ws), 'edit_image')
    const result = await edit.execute({ prompt: 'blend them', images: ['a.png', 'b.jpg'] }, ws)
    expect(result.success).toBe(true)
    expect(seen[0]?.path).toBe('/v1beta/models/gemini-nano-banana-3:generateContent')
    const contents = seen[0]?.json?.contents as Array<{ parts: Array<Record<string, unknown>> }>
    expect(contents[0]?.parts).toEqual([
      { text: 'blend them' },
      { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
      { inlineData: { mimeType: 'image/jpeg', data: JPEG.toString('base64') } },
    ])
    const rawJpeg = join(ws, 'raw_jpeg')
    writeFileSync(rawJpeg, JPEG)
    expect(readGeminiInputs([rawJpeg])).toEqual([
      { mimeType: 'image/jpeg', data: JPEG.toString('base64') },
    ])
  })

  test('skips interim thought images and keeps the final rendered image', async () => {
    mode = 'gemini-thought'
    const gen = get(tools([nb()], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'complex diagram' }, ws)
    expect(result.success).toBe(true)
    expect(result.images).toHaveLength(1)
    expect(readFileSync(result.images?.[0] ?? '').equals(PNG)).toBe(true)
  })

  test('n > 1 runs parallel calls with incremented seeds and saves every image', async () => {
    const gen = get(tools([nb()], ws), 'generate_image')
    const result = await gen.execute({ prompt: 'p', n: 2, seed: 10 }, ws)
    expect(result.success).toBe(true)
    expect(seen).toHaveLength(2)
    const seeds = seen
      .map((s) => (s.json?.generationConfig as { seed?: number })?.seed)
      .sort((a, b) => (a ?? 0) - (b ?? 0))
    expect(seeds).toEqual([10, 11])
    expect(result.images).toHaveLength(2)
  })

  test('surfaces HTTP errors, safety blocks, finish reasons, text refusals, and timeouts', async () => {
    const gen = get(tools([nb({ timeoutMs: 100 })], ws), 'generate_image')

    mode = 'error'
    const httpErr = await gen.execute({ prompt: 'p' }, ws)
    expect(httpErr.success).toBe(false)
    expect(httpErr.output).toContain('HTTP 400')
    expect(httpErr.output).toContain('n above the cap of 2')

    mode = 'gemini-blocked'
    const blocked = await gen.execute({ prompt: 'p' }, ws)
    expect(blocked.success).toBe(false)
    expect(blocked.output).toContain('prompt blocked (SAFETY: policy hit)')

    mode = 'gemini-safety'
    const safety = await gen.execute({ prompt: 'p' }, ws)
    expect(safety.success).toBe(false)
    expect(safety.output).toContain('IMAGE_SAFETY: filtered')

    mode = 'gemini-text-only'
    const textOnly = await gen.execute({ prompt: 'p' }, ws)
    expect(textOnly.success).toBe(false)
    expect(textOnly.output).toContain('I cannot draw that.')

    mode = 'gemini-second-fails'
    seen = []
    const partialFail = await gen.execute({ prompt: 'p', n: 2 }, ws)
    expect(partialFail.success).toBe(false)
    expect(partialFail.output).toContain('HTTP 429')
    expect(partialFail.output).toContain('quota exhausted')

    mode = 'slow'
    const timedOut = await gen.execute({ prompt: 'p' }, ws)
    expect(timedOut.success).toBe(false)
    expect(timedOut.output).toContain('timed out')
  })

  test('coexists with an openai backend in the same tool set', async () => {
    const t = tools([backend(), nb()], ws)
    const gen = get(t, 'generate_image')
    await gen.execute({ prompt: 'local', backend: 'qwen' }, ws)
    await gen.execute({ prompt: 'cloud', backend: 'nanobanana' }, ws)
    expect(seen[0]?.path).toBe('/v1/images/generations')
    expect(seen[1]?.path).toBe('/v1beta/models/gemini-nano-banana-3:generateContent')
  })
})

describe('registration', () => {
  test('no [image_gen] backends: no image tools', () => {
    const names = createDefaultToolExecutor(makeConfig(ws))
      .getDefinitions()
      .map((d) => d.name)
    expect(names).not.toContain('generate_image')
    expect(names).not.toContain('edit_image')
  })

  test('configured backends register both tools', () => {
    const config = {
      ...makeConfig(ws),
      imageGen: { defaultBackend: 'qwen', backends: [backend()] },
    }
    const names = createDefaultToolExecutor(config)
      .getDefinitions()
      .map((d) => d.name)
    expect(names).toContain('generate_image')
    expect(names).toContain('edit_image')
  })
})
