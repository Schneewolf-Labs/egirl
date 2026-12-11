/**
 * Resolve peers from a Wald agent registry instead of a hand-maintained list.
 *
 * Declaring peers statically means every instance carries an entry for every other instance:
 * N instances, N-1 entries each, and adding one means editing N configs. A registry inverts
 * that — each instance announces itself once and asks who else is there.
 *
 * Discovery covers *addresses*, not credentials. Wald deliberately stores a reference to
 * where a secret lives rather than the secret, so it can tell you a peer exists at a URL and
 * cannot hand you the token to talk to it. Tokens keep coming from
 * `EGIRL_PEER_<NAME>_TOKEN`, exactly as with static peers. That still removes the part that
 * actually churns: a peer that moves, or a new instance appearing, needs no config edit
 * anywhere.
 *
 * The registry is reached through the MCP tools already connected for it, rather than a
 * second HTTP client — one connection, one credential, one place it can be misconfigured.
 *
 * A registry that is down is not fatal. Static peers still work, discovery contributes
 * nothing, and the agent starts: the same rule the MCP client follows, because an optional
 * source of addresses should never be able to stop an agent from running.
 */

import type { Tool } from '../tools/types'
import { log } from '../util/logger'
import { PEER_PROTOCOL, type PeerEntry, peerTokenEnvKey } from './protocol'
import { GENERIC_DESCRIPTION } from './registry-card'

/** What a Wald `list_agents` row looks like once parsed. */
interface RegistryAgent {
  slug: string
  name?: string
  description?: string
  endpoint_url?: string | null
  protocol?: string
  status?: string
  capabilities?: string[]
}

export interface DiscoveryOptions {
  /** Tools from the connected MCP servers; the registry's are namespaced `<server>_<tool>`. */
  tools: Tool[]
  /** This instance's own name, so it does not discover itself as a peer. */
  selfName: string
  /** MCP server name the registry is configured under. */
  registry?: string
  /** Advertise this instance to the registry before reading it. */
  selfUrl?: string
  /** Why there is no selfUrl, for the log line that says the instance is unreachable. */
  noUrlReason?: string
  /** Explicit config. Wins over the registry's row; absent, the row's own value stays. */
  description?: string
  /** Explicit config. Wins over the registry's row; absent, the row's own value stays. */
  capabilities?: string[]
  /** Name and description for a row that does not exist yet (from the persona). */
  defaultName?: string
  defaultDescription?: string
  timeoutMs?: number
  /**
   * Register even without a selfUrl. A mailbox needs a registry row to send from and receive
   * at; it does not need an address, since nobody calls it directly.
   */
  hasMailbox?: boolean
  /**
   * Live runtime metadata to shallow-merge into the registry's `agent_card`. Sent only when
   * the connected registry's `register_agent` schema accepts `agent_card`.
   */
  agentCard?: Record<string, unknown>
}

function findTool(tools: Tool[], registry: string, name: string): Tool | undefined {
  return tools.find((t) => t.definition.name === `${registry}_${name}`)
}

function acceptsParam(tool: Tool, name: string): boolean {
  const params = tool.definition.parameters as { properties?: Record<string, unknown> } | undefined
  const props = params?.properties
  if (!props || Object.keys(props).length === 0) return true
  return name in props
}

/**
 * MCP tools return a string. Wald's return JSON, but a failure returns prose, so parse
 * defensively rather than assuming — a registry that answers with an error message should
 * degrade to "no peers", not throw during startup.
 */
export function parseMcpRows(output: string): unknown[] {
  try {
    const parsed = JSON.parse(output)
    if (Array.isArray(parsed)) return parsed
    // FastMCP sends one content block per row, so a single-row result is a bare object.
    // Treating that as "no rows" hid the only agent in a one-agent registry.
    if (parsed && typeof parsed === 'object') return [parsed]
    return []
  } catch {
    // Several rows: Wald's content blocks, concatenated with newlines.
    const rows: unknown[] = []
    for (const chunk of output.split(/\n(?=\{)/)) {
      try {
        const one = JSON.parse(chunk)
        if (one && typeof one === 'object') rows.push(one)
      } catch {
        // Not JSON — a prose error or a partial block. Skip it.
      }
    }
    return rows
  }
}

function parseAgents(output: string): RegistryAgent[] {
  return parseMcpRows(output) as RegistryAgent[]
}

/** This instance's own row, read back before writing it. Undefined: the read failed. */
async function readOwnRow(
  tools: Tool[],
  registry: string,
  slug: string,
): Promise<{ row: RegistryAgent | undefined } | undefined> {
  const tool = findTool(tools, registry, 'list_agents')
  if (!tool) return undefined
  // Inactive rows too: a retired agent's card is still curated, and is what comes back.
  const result = await tool.execute({ include_inactive: true }, '/tmp')
  if (!result.success) return undefined
  const output = String(result.output).trim()
  const rows = parseAgents(output)
  // Prose that parsed to nothing is not an empty registry; taking it for one would write the
  // generic card over a curated row, which is the clobber this read exists to prevent.
  if (rows.length === 0 && !['', '[]', '(no output)'].includes(output)) return undefined
  const self = slug.toLowerCase()
  return { row: rows.find((r) => r.slug?.toLowerCase() === self) }
}

/**
 * Announce this instance so other agents can find it. Best-effort.
 *
 * Wald's register_agent overwrites every field of the row, so registering blind wipes a card
 * someone curated (a description, a capability list) back to whatever this sends. So the row
 * is read first and its own description, capabilities and name go back unchanged; only the
 * address and protocol are this instance's to update. Config set explicitly wins over the
 * row, which is how an operator fixes a card from here. A registry that cannot be read is not
 * written to: skipping one startup's registration costs nothing, a clobbered card costs the
 * fleet directory its curation.
 */
export async function registerSelf(opts: DiscoveryOptions): Promise<boolean> {
  const registry = opts.registry ?? 'wald'
  const tool = findTool(opts.tools, registry, 'register_agent')
  if (!tool) return false
  const why = opts.noUrlReason ? `: ${opts.noUrlReason}` : ''
  if (!opts.selfUrl && !opts.hasMailbox) {
    log.info(
      'peers',
      `Not registering with '${registry}': not reachable off this machine${why}. Set [peer_discovery] self_url to the address others reach this API at.`,
    )
    return false
  }

  const read = await readOwnRow(opts.tools, registry, opts.selfName)
  if (!read) {
    log.warn(
      'peers',
      `Could not read '${opts.selfName}' from registry '${registry}'; not registering this startup, so its card is not overwritten blind`,
    )
    return false
  }
  const { row } = read
  // Empty, or the generic line earlier versions wrote over every card: nothing curated to keep.
  const rowDescription =
    row?.description && row.description !== GENERIC_DESCRIPTION ? row.description : undefined

  // No address of our own: keep the row's (Wald would null it), and say why there is none.
  const endpoint = opts.selfUrl ?? row?.endpoint_url ?? undefined
  if (!opts.selfUrl) {
    log.info(
      'peers',
      `Not reachable off this machine${why}. ${
        endpoint ? `Keeping the registry's endpoint ${endpoint}` : 'Publishing no endpoint'
      }; set [peer_discovery] self_url to the address others reach this API at.`,
    )
  }

  const sendAgentCard =
    opts.agentCard && Object.keys(opts.agentCard).length > 0 && acceptsParam(tool, 'agent_card')

  const result = await tool.execute(
    {
      slug: opts.selfName,
      name: row?.name || opts.defaultName || opts.selfName,
      description:
        opts.description ?? rowDescription ?? opts.defaultDescription ?? GENERIC_DESCRIPTION,
      capabilities: opts.capabilities ?? row?.capabilities ?? [],
      ...(endpoint && { endpoint_url: endpoint }),
      // The registry's own `protocol` field is the discriminator: only rows speaking the
      // egirl peer protocol are peers, so a Wald full of unrelated agents stays harmless.
      protocol: PEER_PROTOCOL,
      ...(sendAgentCard && { agent_card: opts.agentCard }),
    },
    '/tmp',
  )
  if (!result.success) log.warn('peers', `Registering with '${registry}' failed: ${result.output}`)
  return result.success
}

/**
 * Peers from the registry, excluding this instance.
 *
 * Rows without an endpoint are skipped: an agent that has not published an address cannot be
 * messaged, and inventing one would produce a peer that fails at call time instead of simply
 * not appearing.
 */
export async function discoverPeers(opts: DiscoveryOptions): Promise<PeerEntry[]> {
  const registry = opts.registry ?? 'wald'
  const tool = findTool(opts.tools, registry, 'list_agents')
  if (!tool) return []

  const result = await tool.execute({}, '/tmp')
  if (!result.success) return []

  const self = opts.selfName.toLowerCase()
  const peers: PeerEntry[] = []
  for (const agent of parseAgents(String(result.output))) {
    if (!agent.slug || !agent.endpoint_url) continue
    if (agent.protocol !== PEER_PROTOCOL) continue
    if (agent.slug.toLowerCase() === self) continue
    if (agent.status && agent.status !== 'active') continue

    const token = process.env[peerTokenEnvKey(agent.slug)]
    peers.push({
      name: agent.slug,
      url: agent.endpoint_url.replace(/\/+$/, ''),
      ...(token && { token }),
      timeoutMs: opts.timeoutMs ?? 120_000,
    })
  }
  return peers
}

/**
 * Static peers plus discovered ones, with static winning on a name collision.
 *
 * Config beats registry deliberately: an operator who pinned a peer's URL by hand did so for
 * a reason, and a registry entry silently overriding it would be a very confusing way to
 * find that out.
 */
export function mergePeers(configured: PeerEntry[], discovered: PeerEntry[]): PeerEntry[] {
  const byName = new Map(configured.map((p) => [p.name.toLowerCase(), p]))
  for (const peer of discovered) {
    // Tagged as it goes in, so a human reading the peer list can tell which addresses were
    // pinned by hand and which the registry supplied.
    if (!byName.has(peer.name.toLowerCase())) {
      byName.set(peer.name.toLowerCase(), { ...peer, discovered: true })
    }
  }
  return [...byName.values()]
}
