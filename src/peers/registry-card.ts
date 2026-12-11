/**
 * What this instance says about itself in the agent registry, when nothing better exists.
 *
 * The registry is the fleet's directory: peers and the fleet PWA both read a row's
 * description to know who an agent is, and its endpoint_url to reach the agent's egirl API.
 * A curated row always beats anything here (see registerSelf); these are only the defaults
 * for an instance registering for the first time, and the address it can honestly publish.
 */

import { identityName } from '../channels/cli-title'
import { identitySection } from '../workspace/identity'
import { PEER_PROTOCOL } from './protocol'

const MAX_DESCRIPTION = 300

/** The last-resort description: says what it is, nothing about who. */
export const GENERIC_DESCRIPTION = `egirl instance reachable over ${PEER_PROTOCOL}`

/** Up to `count` whole sentences that fit under the cap; a first sentence too long is cut at a word. */
function firstSentences(text: string, count: number): string {
  const sentences = (text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [text]).map((x) => x.trim())
  let out = sentences[0] ?? ''
  if (out.length > MAX_DESCRIPTION) {
    const cut = out.slice(0, MAX_DESCRIPTION)
    return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).trim()}…`
  }
  for (const next of sentences.slice(1, count)) {
    if (out.length + 1 + next.length > MAX_DESCRIPTION) break
    out = `${out} ${next}`
  }
  return out
}

/**
 * `Name: first sentence or two of the role`, from IDENTITY.md's `## Name` and `## Role` (or
 * `## What it is`, as the familiar persona writes it). Undefined when the file names nobody.
 */
export function personaDescription(identity: string): string | undefined {
  const name = identityName(identity)
  if (!name) return undefined
  const role = identitySection(identity, ['role', 'what it is'])
    .filter((l) => !l.startsWith('- '))
    .join(' ')
  if (!role) return `${name}: ${GENERIC_DESCRIPTION}`
  return `${name}: ${firstSentences(role, 2)}`
}

export interface SelfUrlInput {
  /** `[peer_discovery] self_url`. */
  selfUrl?: string
  /** `[pairing] url`: already the address devices reach this API at. */
  pairingUrl?: string
  /** `[channels.api]`, when this instance serves the HTTP API. */
  api?: { host: string; port: number }
}

export type SelfUrl =
  | { url: string; source: 'self_url' | 'pairing.url' | 'api host' }
  | { url: undefined; reason: string }

function isLoopback(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.')
}

function isWildcard(host: string): boolean {
  return host === '' || host === '0.0.0.0' || host === '::' || host === '[::]'
}

/**
 * The address to publish, if there is one that works off this box.
 *
 * Explicit config first; then the API's own bind address, but only when it is a specific
 * routable one. A loopback bind is unreachable from the LAN, and a wildcard bind says nothing
 * about which of the box's addresses a client should use — picking one (or the hostname) would
 * be inventing an address, so both publish nothing and say how to fix it.
 */
export function resolveSelfUrl(input: SelfUrlInput): SelfUrl {
  if (input.selfUrl) return { url: input.selfUrl.replace(/\/+$/, ''), source: 'self_url' }
  if (input.pairingUrl) return { url: input.pairingUrl.replace(/\/+$/, ''), source: 'pairing.url' }
  const api = input.api
  if (!api) return { url: undefined, reason: 'it serves no HTTP API ([channels.api] is unset)' }
  if (isLoopback(api.host)) {
    return { url: undefined, reason: `its API binds ${api.host}, which only this machine reaches` }
  }
  if (isWildcard(api.host)) {
    return {
      url: undefined,
      reason: `its API binds ${api.host || 'every interface'}, which names no address to publish`,
    }
  }
  const host = api.host.includes(':') && !api.host.startsWith('[') ? `[${api.host}]` : api.host
  return { url: `http://${host}:${api.port}`, source: 'api host' }
}

export interface RuntimeCardInput {
  operatorProvider: string
  operatorModel?: string
  localModel?: string
  serverModel?: string
  mailboxEnabled: boolean
  peerDiscoveryEnabled: boolean
  host?: string
}

/**
 * Live runtime metadata merged into Wald's `agent_card.runtime` at startup.
 *
 * Nested under `runtime` so shallow-merging `agent_card` in Wald refreshes live facts
 * (what operator and model this process is actually running, whether its mailbox is on)
 * without overwriting operator-curated top-level fields in `content/agents/*.toml`.
 */
export function buildRuntimeCard(input: RuntimeCardInput): { runtime: Record<string, unknown> } {
  const model =
    input.operatorProvider === 'local'
      ? input.serverModel || input.localModel || undefined
      : input.operatorModel || undefined
  const runtime: Record<string, unknown> = {
    operator: input.operatorProvider,
    ...(model && { model }),
    mailbox_enabled: input.mailboxEnabled,
    peer_discovery_enabled: input.peerDiscoveryEnabled,
    ...(input.host && { host: input.host }),
  }
  return { runtime }
}
