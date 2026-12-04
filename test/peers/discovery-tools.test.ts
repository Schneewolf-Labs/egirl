/**
 * Discovery has to reach the peer tools. Bootstrap builds the tool executor before it asks the
 * registry, and then replaces `config.peers` with a new merged array, so tools that captured
 * the array at build time never saw a discovered peer, and with no static peers they were not
 * registered at all.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { RuntimeConfig } from '../../src/config'
import { discoverPeers, mergePeers } from '../../src/peers/discovery'
import { PEER_PROTOCOL, type PeerEntry, type PeerMessageRequest } from '../../src/peers/protocol'
import { createDefaultToolExecutor } from '../../src/tools'
import type { Tool } from '../../src/tools/types'

let base = ''

function cfg(extra: Record<string, unknown>): RuntimeConfig {
  return {
    tools: {
      files: false,
      exec: false,
      process: false,
      git: false,
      memory: false,
      browser: false,
      github: false,
      tasks: false,
      codeAgent: false,
      webResearch: false,
      webSearch: false,
      screenshot: false,
      peers: true,
    },
    source: { instance: 'self' },
    ...extra,
  } as unknown as RuntimeConfig
}

function registryWith(slug: string): Tool {
  const rows = [{ slug, endpoint_url: base, protocol: PEER_PROTOCOL, status: 'active' }]
  return {
    definition: {
      name: 'wald_list_agents',
      description: '',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => ({ success: true, output: JSON.stringify(rows) }),
  }
}

/** What bootstrap does once the registry's tools exist. */
async function runDiscovery(config: RuntimeConfig, slug: string): Promise<void> {
  const found = await discoverPeers({ tools: [registryWith(slug)], selfName: 'self' })
  config.peers = mergePeers(config.peers ?? [], found)
}

let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/peer/identity') {
        return Response.json({ service: 'egirl', protocol: PEER_PROTOCOL, name: 'kira' })
      }
      if (url.pathname === '/peer/message' && req.method === 'POST') {
        const body = (await req.json()) as PeerMessageRequest
        return Response.json({
          protocol: PEER_PROTOCOL,
          from: 'kira',
          content: `kira saw: ${body.message}`,
          session_id: `peer:${body.from}`,
        })
      }
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

describe('peer tools and discovery', () => {
  test('a peer discovered after the executor is built is visible to both tools', async () => {
    const pinned: PeerEntry = { name: 'luna', url: 'http://127.0.0.1:1', timeoutMs: 200 }
    const config = cfg({ peers: [pinned], peerDiscovery: { enabled: true } })
    const executor = createDefaultToolExecutor(config)

    await runDiscovery(config, 'kira')

    const list = await executor.get('peer_list')?.execute({}, '.')
    expect(list?.output).toContain('luna')
    expect(list?.output).toContain(`kira — ${base} — online as "kira"`)

    const sent = await executor.get('peer_message')?.execute({ peer: 'kira', message: 'hi' }, '.')
    expect(sent?.success).toBe(true)
    expect(sent?.output).toContain('kira saw: hi')
  })

  test('discovery with no static peers registers the tools, honest before anything is found', async () => {
    const config = cfg({ peerDiscovery: { enabled: true } })
    const executor = createDefaultToolExecutor(config)
    expect(executor.listTools()).toContain('peer_message')
    expect(executor.listTools()).toContain('peer_list')

    const empty = await executor.get('peer_list')?.execute({}, '.')
    expect(empty?.success).toBe(true)
    expect(empty?.output).toContain('No peers known yet')

    const missing = await executor
      .get('peer_message')
      ?.execute({ peer: 'kira', message: 'hi' }, '.')
    expect(missing?.success).toBe(false)
    expect(missing?.output).toContain('no such peer')

    await runDiscovery(config, 'kira')
    const sent = await executor.get('peer_message')?.execute({ peer: 'kira', message: 'yo' }, '.')
    expect(sent?.success).toBe(true)
    expect(sent?.output).toContain('kira saw: yo')
  })

  test('neither static peers nor discovery registers no peer tools', () => {
    const executor = createDefaultToolExecutor(cfg({}))
    expect(executor.listTools()).not.toContain('peer_message')
    expect(executor.listTools()).not.toContain('peer_list')
  })

  test('[tools] peers = false keeps them off even with discovery on', () => {
    const config = cfg({ peerDiscovery: { enabled: true } })
    ;(config.tools as { peers: boolean }).peers = false
    const executor = createDefaultToolExecutor(config)
    expect(executor.listTools()).not.toContain('peer_message')
  })
})
