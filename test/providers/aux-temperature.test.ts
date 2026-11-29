/**
 * `[local.auxiliary] temperature` used to be only the provider default, and every side-work
 * caller sends `temperature: 0.1` per request, so the configured value never reached the wire.
 * Configured, it now wins for requests the auxiliary serves; unset, the callers' value holds;
 * and a request that falls back to the operator runs at the operator's own temperature.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { loadConfig } from '../../src/config'
import type { RuntimeConfig } from '../../src/config/schema'
import { createProviderRegistry } from '../../src/providers'
import { log } from '../../src/util/logger'

function sse(): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      c.enqueue(
        enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`),
      )
      c.enqueue(enc.encode('data: [DONE]\n\n'))
      c.close()
    },
  })
}

/** A llama-server stand-in that records the temperature of each chat request. */
function chatServer(): { url: string; temperatures: unknown[]; stop: () => void } {
  const temperatures: unknown[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith('/chat/completions')) return Response.json({})
      const body = (await req.json()) as { temperature?: unknown }
      temperatures.push(body.temperature)
      return new Response(sse(), { headers: { 'Content-Type': 'text/event-stream' } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, temperatures, stop: () => server.stop(true) }
}

const operator = chatServer()
const aux = chatServer()
afterAll(() => {
  operator.stop()
  aux.stop()
})

function config(auxiliary: RuntimeConfig['local']['auxiliary']): RuntimeConfig {
  const base = loadConfig()
  return {
    ...base,
    local: {
      ...base.local,
      endpoint: operator.url,
      temperature: 0.7,
      witchgrid: undefined,
      isHosted: false,
      isClaude: false,
      auxiliary,
    },
  }
}

// What every side-work caller sends (memory/extractor.ts, agent/context-summarizer.ts, ...).
const sideWork = { messages: [{ role: 'user' as const, content: 'summarize' }], temperature: 0.1 }

describe('[local.auxiliary] temperature', () => {
  test('a configured value wins over the per-request 0.1', async () => {
    aux.temperatures.length = 0
    const registry = createProviderRegistry(
      config({ endpoint: aux.url, model: 'small', temperature: 0.6 }),
    )
    await registry.auxiliary?.chat(sideWork)
    expect(aux.temperatures).toEqual([0.6])
  })

  test('unset, the caller keeps its own temperature', async () => {
    aux.temperatures.length = 0
    const registry = createProviderRegistry(config({ endpoint: aux.url, model: 'small' }))
    await registry.auxiliary?.chat(sideWork)
    expect(aux.temperatures).toEqual([0.1])
  })

  test('a request that falls back to the operator runs at the operator temperature', async () => {
    operator.temperatures.length = 0
    const warn = spyOn(log, 'warn').mockImplementation(() => {})
    try {
      const registry = createProviderRegistry(
        config({ endpoint: 'http://127.0.0.1:1', model: 'small', temperature: 0.6 }),
      )
      await registry.auxiliary?.chat(sideWork)
    } finally {
      warn.mockRestore()
    }
    expect(operator.temperatures).toEqual([0.7])
  })

  test('unset, a request that falls back goes as the caller sent it', async () => {
    operator.temperatures.length = 0
    const warn = spyOn(log, 'warn').mockImplementation(() => {})
    try {
      const registry = createProviderRegistry(
        config({ endpoint: 'http://127.0.0.1:1', model: 'small' }),
      )
      await registry.auxiliary?.chat(sideWork)
    } finally {
      warn.mockRestore()
    }
    expect(operator.temperatures).toEqual([0.1])
  })

  test('the operator itself is untouched', async () => {
    operator.temperatures.length = 0
    const registry = createProviderRegistry(
      config({ endpoint: aux.url, model: 'small', temperature: 0.6 }),
    )
    await registry.local.chat(sideWork)
    expect(operator.temperatures).toEqual([0.1])
  })
})
