import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { chatWithRetry } from '../../src/agent/chat'
import type { RuntimeConfig } from '../../src/config'
import { createProviderRegistry } from '../../src/providers'
import { isAuxUnreachable } from '../../src/providers/fallback'
import { ProviderFailure } from '../../src/providers/provider-failure'
import { ContextSizeError } from '../../src/providers/types'
import { log } from '../../src/util/logger'
import { makeConfig } from '../agent/helpers'

const endpoint =
  'https://private-user:private-password@model.invalid/private-path?key=private-key#private-fragment'
const witchgrid = { url: 'http://grid.invalid', profile: 'blue', token: 'private-token' }
const proxy = `${witchgrid.url}/v1/llama/blue`
const messages = [{ role: 'user' as const, content: 'private-prompt' }]
const readiness = 'auto-spawned service did not become ready in 60s'
const refused = Object.assign(new Error(`connect ECONNREFUSED ${endpoint}`), {
  code: 'ECONNREFUSED',
})

let fetchSpy: ReturnType<typeof spyOn>
let logs: ReturnType<typeof spyOn>
beforeEach(() => {
  fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'))
  logs = spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  fetchSpy.mockRestore()
  logs.mockRestore()
})

function provider(overrides: Partial<RuntimeConfig['local']> = {}) {
  const config = makeConfig('')
  config.local = {
    ...config.local,
    endpoint,
    model: 'org/dawn',
    apiKey: 'private-bearer',
    ...overrides,
  }
  return createProviderRegistry(config).local
}

async function failure(request: Promise<unknown>): Promise<ProviderFailure> {
  const error = await request.catch((error) => error)
  expect(error).toBeInstanceOf(ProviderFailure)
  log.error('test', 'channel failure', error)
  expect([String(error), JSON.stringify(error), ...logs.mock.calls].join('\n')).not.toContain(
    'private-',
  )
  expect(String(error)).not.toMatch(/llama\.cpp|sabrewing|GPU|crash/i)
  return error as ProviderFailure
}

describe('model endpoint failures', () => {
  test('a moved direct endpoint uses the failing proxy and keeps the three application attempts', async () => {
    const posts: string[] = []
    fetchSpy.mockImplementation(async (input: string) => {
      const { pathname, hostname } = new URL(input)
      if (pathname.startsWith('/resolve/')) return Response.json({}, { status: 404 })
      if (pathname.startsWith('/api/')) return Response.json({})
      posts.push(hostname)
      if (hostname === 'model.invalid') throw refused
      return Response.json({ error: readiness, prompt: 'private-prompt' }, { status: 503 })
    })
    // A model name containing "401" must not change the retry classifier.
    const model = 'dawn-401'
    const error = await failure(
      chatWithRetry({ provider: provider({ witchgrid, model }), messages, tools: [] }),
    )
    expect(posts).toEqual(['model.invalid', 'grid.invalid', 'grid.invalid', 'grid.invalid'])
    expect(error.message).toBe(
      'Model dawn-401 (Witchgrid proxy, profile blue, HTTP 503) — backend did not become ready within 60s. Check the profile or try again later.',
    )
    expect(error.diagnostic).toMatchObject({
      adapter: 'llamacpp',
      model,
      profile: 'blue',
      route: 'witchgrid-proxy',
      origin: witchgrid.url,
      status: 503,
      kind: 'readiness_timeout',
      readinessSeconds: 60,
    })
    const output = logs.mock.calls.flat().join('\n')
    expect(output).toContain('retrying in 1000ms')
    expect(output).toContain('retrying in 2000ms')
    expect(output).toContain('"attempts": 3')
  }, 10000)

  test('proxy readiness uses only the reported duration from a known error field', async () => {
    const client = provider({ witchgrid, endpoint: proxy, model: witchgrid.profile })
    fetchSpy
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(
        Response.json({ error: { message: readiness.replace('60s', '17s') } }, { status: 503 }),
      )
      .mockResolvedValueOnce(
        Response.json({ prompt: readiness, error: 'private-detail' }, { status: 503 }),
      )
    const cold = await failure(client.chat({ messages }))
    expect(cold.message).toContain('Model blue (Witchgrid proxy, HTTP 503)')
    expect(cold.message).toContain('within 17s')
    const unknown = await failure(client.chat({ messages }))
    expect(unknown.diagnostic.kind).toBe('server')
    expect(unknown.message).not.toMatch(/ready|60s/)
  })

  test('promotion takes effect before reporting an HTTP failure, without re-resolving a 503', async () => {
    fetchSpy.mockImplementation(async (input: string) => {
      if (input.includes('/resolve/')) return Response.json({ base_url: endpoint })
      if (input.includes('/api/idle/')) return Response.json({})
      return Response.json({ error: readiness }, { status: 503 })
    })
    const error = await failure(provider({ witchgrid, endpoint: proxy }).chat({ messages }))
    expect(error.message).toContain('direct endpoint, Witchgrid profile blue, HTTP 503')
    expect(error.message).not.toMatch(/proxy|60s/)
    expect(error.diagnostic).toMatchObject({
      origin: 'https://model.invalid',
      route: 'direct',
      kind: 'server',
    })
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('/resolve/'))).toHaveLength(1)
    expect(isAuxUnreachable(error)).toBe(true)
  })

  for (const [status, kind, body] of [
    [401, 'auth', '{"error":"private-token"}'],
    [403, 'auth', 'private-prose'],
    [429, 'rate_limit', ''],
    [400, 'request', 'template failed: private-prompt'],
    [502, 'server', '<html>private-prose</html>'],
    [503, 'server', '{"error": "private-truncated'],
    [500, 'server', '{"unknown":{"password":"private-password"}}'],
  ] as const) {
    test(`hosted HTTP ${status} keeps sensitive and malformed responses out of errors and logs`, async () => {
      fetchSpy.mockResolvedValue(new Response(body, { status }))
      const error = await failure(provider({ isHosted: true }).chat({ messages }))
      expect(error.message).toContain(`Model org/dawn (hosted API, HTTP ${status})`)
      expect(error.diagnostic.kind).toBe(kind)
      expect(isAuxUnreachable(error)).toBe(status >= 500)
    })
  }

  test('a connection refusal retains the original exception privately and has no HTTP status', async () => {
    fetchSpy.mockRejectedValue(refused)
    const error = await failure(provider().chat({ messages }))
    expect(error.originalError()).toBe(refused)
    expect(error.message).toContain('connection refused')
    expect(error.diagnostic.code).toBe('ECONNREFUSED')
    expect(error.diagnostic.status).toBeUndefined()
    expect(isAuxUnreachable(error)).toBe(true)
  })

  test('a transport timeout never acquires a readiness duration or an HTTP status', async () => {
    fetchSpy.mockRejectedValue(Object.assign(new Error('private-prose'), { code: 'ETIMEDOUT' }))
    const error = await failure(provider().chat({ messages }))
    expect(error.message).toContain('request timed out')
    expect(error.diagnostic.kind).toBe('timeout')
    expect(error.message).not.toMatch(/HTTP|ready|60s/)
  })

  test('an abort propagates intact, without re-resolution or retry', async () => {
    const controller = new AbortController()
    const abort = new DOMException('aborted', 'AbortError')
    controller.abort(abort)
    fetchSpy.mockRejectedValue(abort)
    const result = chatWithRetry({
      provider: provider(),
      messages,
      tools: [],
      signal: controller.signal,
    })
    expect(await result.catch((e) => e)).toBe(abort)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('a body-only auth failure still fails fast without publishing the reason', async () => {
    fetchSpy.mockImplementation(async () =>
      Response.json({ error: 'invalid API key private-token' }, { status: 400 }),
    )
    const error = await failure(chatWithRetry({ provider: provider(), messages, tools: [] }))
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(error.diagnostic.kind).toBe('auth')
    expect(String(error.originalError())).toContain('invalid API key')
  })

  test('an explicit error code identifies a rejected key even when the status is 400', async () => {
    fetchSpy.mockImplementation(async () =>
      Response.json(
        { error: { code: 'invalid_api_key', message: 'private-prose' } },
        { status: 400 },
      ),
    )
    const error = await failure(
      chatWithRetry({ provider: provider({ model: 'dawn-429' }), messages, tools: [] }),
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(error.message).toContain('authentication failed')
    expect(error.diagnostic).toMatchObject({ kind: 'auth', status: 400 })
  })

  test('a context overflow still propagates to the refit handler', async () => {
    fetchSpy.mockResolvedValue(
      Response.json(
        { error: { type: 'exceed_context_size_error', n_ctx: 300, n_prompt_tokens: 400 } },
        { status: 400 },
      ),
    )
    const result = chatWithRetry({ provider: provider(), messages, tools: [] })
    const error = await result.catch((e) => e)
    expect(error).toBeInstanceOf(ContextSizeError)
    expect(error.contextSize).toBe(300)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('the original body still triggers a single image-stripping retry', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        Response.json({ error: 'image input is not supported private-detail' }, { status: 500 }),
      )
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'))
    const result = await chatWithRetry({
      provider: provider(),
      messages: [{ role: 'user', content: 'data:image/png;base64,AAAA' }],
      tools: [],
    })
    expect(result.content).toBe('ok')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(fetchSpy.mock.calls[1]?.[1].body).toContain('image omitted')
  })
})
