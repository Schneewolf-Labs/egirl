/**
 * The registry card's defaults: who a new row says this instance is, and which address it can
 * honestly publish. The fleet PWA reaches an agent at its endpoint_url, so publishing a
 * loopback address (or one picked out of thin air) would list an agent nobody can talk to.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildRuntimeCard,
  GENERIC_DESCRIPTION,
  personaDescription,
  resolveSelfUrl,
} from '../../src/peers/registry-card'
import { serverModelName } from '../../src/providers/server-props'

const ROOT = join(import.meta.dir, '../..')

describe('personaDescription', () => {
  test('names the persona and keeps the role to the sentences that fit', () => {
    const identity = readFileSync(join(ROOT, 'examples/personas/emma/IDENTITY.md'), 'utf8')
    expect(personaDescription(identity)).toBe(
      "Emma Nakamura: Technical lead and product manager for Schneewolf Labs — the peer other agents report to when they hit a question their own work can't answer.",
    )
  })

  test('reads the template persona', () => {
    const identity = readFileSync(join(ROOT, 'src/workspace/templates/IDENTITY.md'), 'utf8')
    expect(personaDescription(identity)).toStartWith("Kira: egirl's default persona")
  })

  test('a second sentence that fits is kept', () => {
    expect(
      personaDescription('## Name\nPip\n## Role\nA familiar. Small and loyal. Third one.'),
    ).toBe('Pip: A familiar. Small and loyal.')
  })

  test('takes "What it is" where there is no Role', () => {
    const identity = '## Name\n\nPip\n\n## What it is\n\nA familiar. Small and loyal.\n'
    expect(personaDescription(identity)).toBe('Pip: A familiar. Small and loyal.')
  })

  test('a name with no role still names it', () => {
    expect(personaDescription('## Name\n\nPip\n')).toBe(`Pip: ${GENERIC_DESCRIPTION}`)
  })

  test('caps a long role', () => {
    const role = `${'word '.repeat(100)}end.`
    const out = personaDescription(`## Name\nPip\n## Role\n${role}`) ?? ''
    expect(out.length).toBeLessThanOrEqual('Pip: '.length + 301)
    expect(out.endsWith('…')).toBe(true)
  })

  test('no IDENTITY.md, no persona card', () => {
    expect(personaDescription('')).toBeUndefined()
  })
})

describe('resolveSelfUrl', () => {
  test('explicit self_url wins', () => {
    expect(
      resolveSelfUrl({
        selfUrl: 'http://emma.lan:3002/',
        pairingUrl: 'https://x',
        api: { host: '0.0.0.0', port: 3000 },
      }),
    ).toEqual({ url: 'http://emma.lan:3002', source: 'self_url' })
  })

  test('the pairing URL is next: it is where devices already reach the API', () => {
    expect(
      resolveSelfUrl({ pairingUrl: 'https://emma.lan/', api: { host: '127.0.0.1', port: 3000 } }),
    ).toEqual({ url: 'https://emma.lan', source: 'pairing.url' })
  })

  test('a loopback bind publishes nothing', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      const r = resolveSelfUrl({ api: { host, port: 3000 } })
      expect(r.url).toBeUndefined()
      expect('reason' in r && r.reason).toContain('only this machine')
    }
  })

  test('a wildcard bind publishes nothing rather than guessing an address', () => {
    for (const host of ['0.0.0.0', '::']) {
      const r = resolveSelfUrl({ api: { host, port: 3000 } })
      expect(r.url).toBeUndefined()
      expect('reason' in r && r.reason).toContain('names no address')
    }
  })

  test('a specific LAN bind is published as-is', () => {
    expect(resolveSelfUrl({ api: { host: '192.168.1.20', port: 3002 } })).toEqual({
      url: 'http://192.168.1.20:3002',
      source: 'api host',
    })
    expect(resolveSelfUrl({ api: { host: 'fd00::5', port: 3000 } }).url).toBe(
      'http://[fd00::5]:3000',
    )
  })

  test('no API, no address', () => {
    expect(resolveSelfUrl({}).url).toBeUndefined()
  })
})

describe('serverModelName & buildRuntimeCard', () => {
  test('prefers model_alias, else strips directory from model_path', () => {
    expect(
      serverModelName({
        model_alias: 'qwen4-graft',
        model_path: '/models/Qwen4-35B-A3B-Enpitsu-Graft-UD-Q4_K_XL.gguf',
      }),
    ).toBe('qwen4-graft')
    expect(
      serverModelName({
        model_path: '/models/Qwen4-35B-A3B-Enpitsu-Graft-UD-Q4_K_XL.gguf',
      }),
    ).toBe('Qwen4-35B-A3B-Enpitsu-Graft-UD-Q4_K_XL.gguf')
    expect(serverModelName({ model_path: 'C:\\models\\foo.gguf' })).toBe('foo.gguf')
    expect(serverModelName(undefined)).toBeUndefined()
  })

  test('local operator prefers live server model over static local model', () => {
    expect(
      buildRuntimeCard({
        operatorProvider: 'local',
        localModel: 'local',
        serverModel: 'Qwen4-35B-A3B-Enpitsu-Graft-UD-Q4_K_XL.gguf',
        mailboxEnabled: true,
        peerDiscoveryEnabled: false,
        host: 'silberfang',
      }),
    ).toEqual({
      runtime: {
        operator: 'local',
        model: 'Qwen4-35B-A3B-Enpitsu-Graft-UD-Q4_K_XL.gguf',
        mailbox_enabled: true,
        peer_discovery_enabled: false,
        host: 'silberfang',
      },
    })
  })

  test('hosted operator reports operator model and omits local model', () => {
    expect(
      buildRuntimeCard({
        operatorProvider: 'antigravity',
        localModel: 'unused-local',
        mailboxEnabled: true,
        peerDiscoveryEnabled: true,
      }),
    ).toEqual({
      runtime: {
        operator: 'antigravity',
        mailbox_enabled: true,
        peer_discovery_enabled: true,
      },
    })
  })
})
