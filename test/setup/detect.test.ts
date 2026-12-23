/**
 * Detection against real servers on random ports: a llama-server look-alike, an OpenAI-style
 * server with only /v1/models, an Ollama and a vLLM shape, one that accepts and never answers,
 * and a closed port.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  detectAntigravityBinary,
  detectCodeAgents,
  detectEmbeddings,
  detectModelServers,
  localServerUrls,
  probeModelServer,
} from '../../src/setup/detect'
import { defaultServerIndex, operatorFromServer } from '../../src/setup/plan'

const llama = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/props') {
      return Response.json({
        // -c 65536 -np 2: the per-slot context is half the -c
        default_generation_settings: { n_ctx: 32768, params: {} },
        total_slots: 2,
        model_path: '/mnt/models/B6-27B-Q8_0.gguf',
        modalities: { vision: true },
      })
    }
    if (path === '/v1/models') {
      return Response.json({
        data: [{ id: '/mnt/models/B6-27B-Q8_0.gguf', meta: { n_ctx: 65536, n_ctx_train: 262144 } }],
      })
    }
    return new Response('not found', { status: 404 })
  },
})

const openai = Bun.serve({
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === '/v1/models') {
      return Response.json({ object: 'list', data: [{ id: 'qwen3-32b' }, { id: 'qwen3-8b' }] })
    }
    return new Response('not found', { status: 404 })
  },
})

const ollama = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/v1/models') return Response.json({ data: [{ id: 'qwen3:32b' }] })
    if (path === '/api/ps') {
      return Response.json({ models: [{ name: 'qwen3:32b', context_length: 8192 }] })
    }
    return new Response('not found', { status: 404 })
  },
})

const vllm = Bun.serve({
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === '/v1/models') {
      return Response.json({ data: [{ id: 'Qwen/Qwen3-32B', max_model_len: 40960 }] })
    }
    return new Response('not found', { status: 404 })
  },
})

// Accepts the connection and never writes a byte.
const hang = Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  socket: { data() {}, open() {} },
})

const embeddings = Bun.serve({
  port: 0,
  fetch(req) {
    return new URL(req.url).pathname === '/health'
      ? Response.json({ status: 'healthy' })
      : new Response('not found', { status: 404 })
  },
})

afterAll(() => {
  for (const server of [llama, openai, ollama, vllm, embeddings]) server.stop(true)
  hang.stop(true)
})

const url = (server: { port: number | undefined }): string => `http://127.0.0.1:${server.port}`
const CLOSED = 'http://127.0.0.1:1'

function found<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a server')
  return value
}
const HANG = `http://127.0.0.1:${hang.port}`

describe('probeModelServer', () => {
  test('llama-server: per-slot n_ctx from default_generation_settings, never n_ctx_train', async () => {
    const server = await probeModelServer(url(llama))
    expect(server).toEqual({
      kind: 'llama',
      url: url(llama),
      model: 'B6-27B-Q8_0.gguf',
      contextLength: 32768,
      hasVision: true,
    })
    const operator = operatorFromServer(found(server))
    expect(operator.contextLength).toBe(32768)
    expect(operator.isHosted).toBe(false)
  })

  test('an OpenAI-style server with only /v1/models is hosted, model from data[].id', async () => {
    const server = await probeModelServer(url(openai))
    expect(server?.kind).toBe('openai')
    if (server?.kind !== 'openai') return
    expect(server.models).toEqual(['qwen3-32b', 'qwen3-8b'])
    const operator = operatorFromServer(server)
    expect(operator).toMatchObject({ isHosted: true, model: 'qwen3-32b', contextLength: 32768 })
    expect(operator.isContextKnown).toBe(false)
    expect(operatorFromServer(server, 'qwen3-8b').model).toBe('qwen3-8b')
  })

  test('Ollama and vLLM report the context they run with', async () => {
    const o = await probeModelServer(url(ollama))
    expect(o).toMatchObject({ kind: 'openai', flavor: 'ollama' })
    expect(operatorFromServer(found(o))).toMatchObject({
      contextLength: 8192,
      isContextKnown: true,
    })

    const v = await probeModelServer(url(vllm))
    expect(v).toMatchObject({ kind: 'openai', flavor: 'vllm' })
    expect(operatorFromServer(found(v))).toMatchObject({ contextLength: 40960, isHosted: true })
  })

  test('a hanging server is cut off by the timeout', async () => {
    const started = performance.now()
    expect(await probeModelServer(HANG, 200)).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test('a closed port is nothing', async () => {
    expect(await probeModelServer(CLOSED)).toBeUndefined()
  })
})

describe('detectModelServers', () => {
  test('probes in parallel, keeps the order, drops what did not answer', async () => {
    const started = performance.now()
    const found = await detectModelServers([HANG, url(openai), CLOSED, url(llama)], 300)
    // In parallel: one timeout's worth, not one per probe.
    expect(performance.now() - started).toBeLessThan(900)
    expect(found.map((s) => s.url)).toEqual([url(openai), url(llama)])
    expect(defaultServerIndex(found)).toBe(1)
  })

  test('EGIRL_LOCAL_ENDPOINT is probed first, beside the default ports', () => {
    const urls = localServerUrls({ EGIRL_LOCAL_ENDPOINT: 'http://127.0.0.1:8195/' })
    expect(urls[0]).toBe('http://127.0.0.1:8195')
    expect(urls).toContain('http://127.0.0.1:11434')
    expect(localServerUrls({})).toHaveLength(5)
  })
})

describe('detectCodeAgents and detectEmbeddings', () => {
  test('code agents come back in codex, opencode, antigravity order', () => {
    const onPath = new Set(['opencode', 'codex'])
    expect(detectCodeAgents((c) => (onPath.has(c) ? `/bin/${c}` : null))).toEqual([
      'codex',
      'opencode',
    ])
  })

  test('detectAntigravityBinary finds agy_acp_server on PATH or in ~/.egirl/antigravity/bin', () => {
    expect(
      detectAntigravityBinary((c) =>
        c === 'agy_acp_server' ? '/usr/local/bin/agy_acp_server' : null,
      ),
    ).toBe('/usr/local/bin/agy_acp_server')

    const home = join('home', 'test')
    const bin = join(home, '.egirl', 'antigravity', 'bin', 'agy_acp_server.par')
    expect(
      detectAntigravityBinary(
        () => null,
        home,
        (p) => p === bin,
      ),
    ).toBe(bin)

    expect(detectCodeAgents(() => null, { antigravityPath: bin })).toEqual(['antigravity'])
  })

  test('services/embeddings answers /health; a closed 8083 is not llamacpp', async () => {
    expect(await detectEmbeddings({ qwen3vl: url(embeddings), llamacpp: CLOSED })).toEqual([
      { provider: 'qwen3-vl', endpoint: url(embeddings) },
    ])
    expect(await detectEmbeddings({ qwen3vl: HANG, llamacpp: CLOSED }, 200)).toEqual([])
  })
})
