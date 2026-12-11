/**
 * Peer discovery against an agent registry.
 *
 * The properties that matter are the ones that decide whether a fleet stays trustworthy as it
 * grows: a registry must not be able to redirect a peer an operator pinned by hand, must not
 * make the agent fail to start when it is unreachable, and must not turn every unrelated
 * agent in a shared hub into something egirl will try to message.
 */

import { beforeEach, describe, expect, test } from 'bun:test'
import { discoverPeers, mergePeers, registerSelf } from '../../src/peers/discovery'
import { PEER_PROTOCOL, type PeerEntry } from '../../src/peers/protocol'
import { GENERIC_DESCRIPTION } from '../../src/peers/registry-card'
import type { Tool, ToolResult } from '../../src/tools/types'

function tool(name: string, result: Partial<ToolResult> & { output: string }): Tool {
  return {
    definition: { name, description: '', parameters: { type: 'object', properties: {} } },
    execute: async () => ({ success: true, ...result }) as ToolResult,
  }
}

const AGENTS = [
  { slug: 'kira', endpoint_url: 'https://kira.local/', protocol: PEER_PROTOCOL, status: 'active' },
  {
    slug: 'scribe',
    endpoint_url: 'https://scribe.local',
    protocol: PEER_PROTOCOL,
    status: 'active',
  },
  // Not an egirl peer -- a Wald shared by other agents must not pollute the peer list.
  { slug: 'some-mcp-bot', endpoint_url: 'https://bot.local', protocol: 'mcp', status: 'active' },
  // Registered but never published an address; unreachable, so not a peer.
  { slug: 'addressless', endpoint_url: null, protocol: PEER_PROTOCOL, status: 'active' },
  {
    slug: 'retired-one',
    endpoint_url: 'https://old.local',
    protocol: PEER_PROTOCOL,
    status: 'retired',
  },
]

const listTool = tool('wald_list_agents', { output: JSON.stringify(AGENTS) })

beforeEach(() => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('EGIRL_PEER_')) delete process.env[k]
  }
})

describe('discoverPeers', () => {
  test('returns peers speaking the egirl protocol', async () => {
    const peers = await discoverPeers({ tools: [listTool], selfName: 'nobody' })
    expect(peers.map((p) => p.name).sort()).toEqual(['kira', 'scribe'])
  })

  test('finds the only agent in a one-agent registry', async () => {
    // FastMCP sends one block per row, so a single row arrives as a bare object.
    const one = tool('wald_list_agents', { output: JSON.stringify(AGENTS[0], null, 2) })
    const peers = await discoverPeers({ tools: [one], selfName: 'nobody' })
    expect(peers.map((p) => p.name)).toEqual(['kira'])
  })

  test('excludes this instance', async () => {
    const peers = await discoverPeers({ tools: [listTool], selfName: 'kira' })
    expect(peers.map((p) => p.name)).toEqual(['scribe'])
  })

  test('ignores agents that do not speak the peer protocol', async () => {
    const peers = await discoverPeers({ tools: [listTool], selfName: 'x' })
    expect(peers.find((p) => p.name === 'some-mcp-bot')).toBeUndefined()
  })

  test('ignores agents with no published address', async () => {
    // Inventing a URL would produce a peer that fails at call time rather than one that
    // simply is not there.
    const peers = await discoverPeers({ tools: [listTool], selfName: 'x' })
    expect(peers.find((p) => p.name === 'addressless')).toBeUndefined()
  })

  test('ignores agents that are not active', async () => {
    const peers = await discoverPeers({ tools: [listTool], selfName: 'x' })
    expect(peers.find((p) => p.name === 'retired-one')).toBeUndefined()
  })

  test('strips trailing slashes so URLs join predictably', async () => {
    const peers = await discoverPeers({ tools: [listTool], selfName: 'x' })
    expect(peers.find((p) => p.name === 'kira')?.url).toBe('https://kira.local')
  })

  test('takes the token from the environment, not the registry', async () => {
    // Wald stores a reference to where a secret lives, never the secret, so the token can
    // only come from .env.
    process.env.EGIRL_PEER_KIRA_TOKEN = 'tok-abc'
    const peers = await discoverPeers({ tools: [listTool], selfName: 'x' })
    expect(peers.find((p) => p.name === 'kira')?.token).toBe('tok-abc')
    expect(peers.find((p) => p.name === 'scribe')?.token).toBeUndefined()
  })

  test('an unreachable registry yields no peers rather than throwing', async () => {
    const failing = tool('wald_list_agents', { success: false, output: 'connection refused' })
    expect(await discoverPeers({ tools: [failing], selfName: 'x' })).toEqual([])
  })

  test('a registry that answers with prose yields no peers', async () => {
    const prose = tool('wald_list_agents', { output: 'Error executing tool: nope' })
    expect(await discoverPeers({ tools: [prose], selfName: 'x' })).toEqual([])
  })

  test('reads the shape Wald actually sends: one pretty-printed block per agent', async () => {
    const blocks = AGENTS.map((a) => JSON.stringify(a, null, 2)).join('\n')
    const wire = tool('wald_list_agents', { output: blocks })
    const peers = await discoverPeers({ tools: [wire], selfName: 'x' })
    expect(peers.map((p) => p.name).sort()).toEqual(['kira', 'scribe'])
  })

  test('a registry holding a single agent still yields it', async () => {
    // One block, so the output parses as a bare object rather than an array.
    const one = tool('wald_list_agents', { output: JSON.stringify(AGENTS[0], null, 2) })
    const peers = await discoverPeers({ tools: [one], selfName: 'x' })
    expect(peers.map((p) => p.name)).toEqual(['kira'])
  })

  test('no registry configured is not an error', async () => {
    expect(await discoverPeers({ tools: [], selfName: 'x' })).toEqual([])
  })

  test('honours a non-default registry name', async () => {
    const other = tool('hub_list_agents', { output: JSON.stringify(AGENTS) })
    expect(await discoverPeers({ tools: [other], selfName: 'x', registry: 'hub' })).toHaveLength(2)
    expect(await discoverPeers({ tools: [other], selfName: 'x' })).toEqual([])
  })
})

describe('mergePeers', () => {
  const configured: PeerEntry[] = [{ name: 'kira', url: 'https://pinned.local', timeoutMs: 1000 }]
  const discovered: PeerEntry[] = [
    { name: 'kira', url: 'https://registry-says.local', timeoutMs: 120_000 },
    { name: 'scribe', url: 'https://scribe.local', timeoutMs: 120_000 },
  ]

  test('a hand-pinned peer is not overridden by the registry', () => {
    // Someone pinned that URL for a reason; a registry quietly winning is a confusing way to
    // discover it changed.
    const merged = mergePeers(configured, discovered)
    expect(merged.find((p) => p.name === 'kira')?.url).toBe('https://pinned.local')
  })

  test('adds peers the config did not name', () => {
    expect(
      mergePeers(configured, discovered)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['kira', 'scribe'])
  })

  test('name matching is case-insensitive', () => {
    const merged = mergePeers(
      [{ name: 'KIRA', url: 'https://pinned.local', timeoutMs: 1 }],
      discovered,
    )
    expect(merged.filter((p) => p.name.toLowerCase() === 'kira')).toHaveLength(1)
  })

  test('no discovery leaves configured peers untouched', () => {
    expect(mergePeers(configured, [])).toEqual(configured)
  })
})

/**
 * A fake Wald: `list_agents` and `register_agent` over one in-memory table, with Wald's
 * upsert semantics. register_agent overwrites every field and nulls an endpoint it is not
 * given, which is what made registering blind a clobber.
 */
function fakeWald(rows: Record<string, unknown>[], opts: { listFails?: boolean } = {}) {
  const writes: Record<string, unknown>[] = []
  const list: Tool = {
    definition: { name: 'wald_list_agents', description: '', parameters: {} },
    execute: async () =>
      opts.listFails
        ? { success: false, output: 'MCP call to wald.list_agents failed: ECONNREFUSED' }
        : { success: true, output: rows.map((r) => JSON.stringify(r)).join('\n') },
  }
  const register: Tool = {
    definition: { name: 'wald_register_agent', description: '', parameters: {} },
    execute: async (params) => {
      writes.push(params)
      const row = {
        slug: params.slug,
        name: params.name,
        description: params.description ?? '',
        capabilities: params.capabilities ?? [],
        endpoint_url: params.endpoint_url ?? null,
        protocol: params.protocol ?? 'mcp',
        status: 'active',
      }
      const at = rows.findIndex((r) => r.slug === params.slug)
      if (at === -1) rows.push(row)
      else rows[at] = row
      return { success: true, output: JSON.stringify({ registered: row, created: at === -1 }) }
    },
  }
  return { tools: [list, register], rows, writes }
}

const EMMA = {
  slug: 'emma',
  name: 'Emma',
  description: 'Housekeeping for the lab. Runs the standing checks.',
  capabilities: ['housekeeping', 'triage', 'fleet-check'],
  endpoint_url: 'http://silberfang.beerbower.net:3002',
  protocol: PEER_PROTOCOL,
  status: 'active',
}

describe('registerSelf', () => {
  test('does not register without a self URL', async () => {
    // Publishing an address we do not have would advertise an unreachable peer.
    const wald = fakeWald([])
    expect(await registerSelf({ tools: wald.tools, selfName: 'kira' })).toBe(false)
    expect(wald.writes).toHaveLength(0)
  })

  test('keeps a curated card and updates only the address', async () => {
    const wald = fakeWald([{ ...EMMA }])
    const ok = await registerSelf({
      tools: wald.tools,
      selfName: 'emma',
      selfUrl: 'http://192.168.1.20:3002',
      defaultName: 'Emma Nakamura',
      defaultDescription: 'Emma Nakamura: Technical lead.',
    })
    expect(ok).toBe(true)
    const row = wald.rows[0]
    expect(row?.description).toBe(EMMA.description)
    expect(row?.capabilities).toEqual(EMMA.capabilities)
    expect(row?.name).toBe('Emma')
    expect(row?.endpoint_url).toBe('http://192.168.1.20:3002')
  })

  test('registers with the peer protocol as the discriminator, unchanged', async () => {
    const wald = fakeWald([{ ...EMMA, protocol: 'mcp' }])
    await registerSelf({ tools: wald.tools, selfName: 'emma', selfUrl: 'http://e.local' })
    expect(wald.writes[0]?.protocol).toBe(PEER_PROTOCOL)
    expect(wald.rows[0]?.protocol).toBe(PEER_PROTOCOL)
  })

  test('a new row takes the persona-derived card', async () => {
    const wald = fakeWald([{ ...EMMA }])
    await registerSelf({
      tools: wald.tools,
      selfName: 'juno',
      selfUrl: 'http://192.168.1.30:3000',
      defaultName: 'Juno',
      defaultDescription: 'Juno: Engineering lead for the lab.',
      capabilities: ['coding'],
    })
    const juno = wald.rows.find((r) => r.slug === 'juno')
    expect(juno?.name).toBe('Juno')
    expect(juno?.description).toBe('Juno: Engineering lead for the lab.')
    expect(juno?.capabilities).toEqual(['coding'])
    expect(juno?.protocol).toBe(PEER_PROTOCOL)
    // Someone else's row is never written.
    expect(wald.rows.find((r) => r.slug === 'emma')).toEqual(EMMA)
  })

  test('a new row with no persona falls back to the slug and generic text', async () => {
    const wald = fakeWald([])
    await registerSelf({ tools: wald.tools, selfName: 'kira', selfUrl: 'http://k.local' })
    expect(wald.rows[0]?.name).toBe('kira')
    expect(wald.rows[0]?.description).toBe(GENERIC_DESCRIPTION)
    expect(wald.rows[0]?.capabilities).toEqual([])
  })

  test('explicit config wins over the curated row', async () => {
    const wald = fakeWald([{ ...EMMA }])
    await registerSelf({
      tools: wald.tools,
      selfName: 'emma',
      selfUrl: 'http://e.local',
      description: 'Fixed from config.',
      capabilities: ['housekeeping'],
    })
    expect(wald.rows[0]?.description).toBe('Fixed from config.')
    expect(wald.rows[0]?.capabilities).toEqual(['housekeeping'])
  })

  test('a row still carrying the old generic text takes the persona card', async () => {
    const wald = fakeWald([{ ...EMMA, description: GENERIC_DESCRIPTION }])
    await registerSelf({
      tools: wald.tools,
      selfName: 'emma',
      selfUrl: 'http://e.local',
      defaultDescription: 'Emma Nakamura: Technical lead.',
    })
    expect(wald.rows[0]?.description).toBe('Emma Nakamura: Technical lead.')
    expect(wald.rows[0]?.capabilities).toEqual(EMMA.capabilities)
  })

  test('a registry that cannot be read is not written to', async () => {
    const wald = fakeWald([{ ...EMMA }], { listFails: true })
    const ok = await registerSelf({
      tools: wald.tools,
      selfName: 'emma',
      selfUrl: 'http://e.local',
    })
    expect(ok).toBe(false)
    expect(wald.writes).toHaveLength(0)
    expect(wald.rows[0]).toEqual(EMMA)
  })

  test('a read that answers prose is a failed read, not an empty registry', async () => {
    const wald = fakeWald([{ ...EMMA }])
    const prose: Tool = {
      definition: { name: 'wald_list_agents', description: '', parameters: {} },
      execute: async () => ({ success: true, output: 'database is locked' }),
    }
    const ok = await registerSelf({
      tools: [prose, wald.tools[1] as Tool],
      selfName: 'emma',
      selfUrl: 'http://e.local',
    })
    expect(ok).toBe(false)
    expect(wald.writes).toHaveLength(0)
  })

  test('a registry with no list tool is not written to', async () => {
    const wald = fakeWald([])
    const ok = await registerSelf({
      tools: [wald.tools[1] as Tool],
      selfName: 'kira',
      selfUrl: 'http://k.local',
    })
    expect(ok).toBe(false)
    expect(wald.writes).toHaveLength(0)
  })

  test('without an address of its own, the row keeps its endpoint', async () => {
    // A loopback or wildcard bind publishes nothing; Wald would null a curated endpoint.
    const wald = fakeWald([{ ...EMMA }])
    const ok = await registerSelf({
      tools: wald.tools,
      selfName: 'emma',
      hasMailbox: true,
      noUrlReason: 'its API binds 127.0.0.1',
    })
    expect(ok).toBe(true)
    expect(wald.rows[0]?.endpoint_url).toBe(EMMA.endpoint_url)
  })

  test('a new mailbox-only row publishes no address', async () => {
    // It needs a registry row to send from and receive at; nobody calls it directly.
    const wald = fakeWald([])
    expect(await registerSelf({ tools: wald.tools, selfName: 'kira', hasMailbox: true })).toBe(true)
    expect(wald.writes[0]?.slug).toBe('kira')
    expect('endpoint_url' in (wald.writes[0] ?? {})).toBe(false)
  })

  test('an empty registry reads as no row, not a failed read', async () => {
    const register = fakeWald([]).tools[1] as Tool
    const empty = tool('wald_list_agents', { output: '(no output)' })
    expect(
      await registerSelf({ tools: [empty, register], selfName: 'kira', selfUrl: 'http://k.local' }),
    ).toBe(true)
  })

  test('sends agent_card when register_agent declares it, omits for older Wald hubs', async () => {
    const card = { runtime: { operator: 'local', model: 'qwen4-graft', mailbox_enabled: true } }

    // Newer Wald schema declaring agent_card.
    const callsNew: Record<string, unknown>[] = []
    const registerNew: Tool = {
      definition: {
        name: 'wald_register_agent',
        description: '',
        parameters: {
          type: 'object',
          properties: { slug: { type: 'string' }, agent_card: { type: 'object' } },
        },
      },
      execute: async (input) => {
        callsNew.push(input)
        return { success: true, output: '{}' }
      },
    }
    const empty = tool('wald_list_agents', { output: '[]' })
    expect(
      await registerSelf({
        tools: [empty, registerNew],
        selfName: 'emma',
        selfUrl: 'http://e.local',
        agentCard: card,
      }),
    ).toBe(true)
    expect(callsNew[0]?.agent_card).toEqual(card)

    // Older Wald schema without agent_card: omitted so FastMCP does not reject the call.
    const callsOld: Record<string, unknown>[] = []
    const registerOld: Tool = {
      definition: {
        name: 'wald_register_agent',
        description: '',
        parameters: {
          type: 'object',
          properties: { slug: { type: 'string' }, endpoint_url: { type: 'string' } },
        },
      },
      execute: async (input) => {
        callsOld.push(input)
        return { success: true, output: '{}' }
      },
    }
    expect(
      await registerSelf({
        tools: [empty, registerOld],
        selfName: 'emma',
        selfUrl: 'http://e.local',
        agentCard: card,
      }),
    ).toBe(true)
    expect('agent_card' in (callsOld[0] ?? {})).toBe(false)
  })
})
