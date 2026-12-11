import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadConfig } from '../../src/config/index'

describe('[peer_discovery] config', () => {
  let dir: string
  const savedConfig = process.env.EGIRL_CONFIG

  function write(section: string): void {
    const path = join(dir, 'egirl.toml')
    writeFileSync(
      path,
      `[workspace]\npath = "${dir}/workspace"\n\n[local]\nmodel = "m"\n${section}`,
    )
    process.env.EGIRL_CONFIG = path
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egirl-peerdisc-cfg-')).replace(/\\/g, '/')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (savedConfig === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = savedConfig
  })

  test('absent section, nothing', () => {
    write('')
    expect(loadConfig().peerDiscovery).toBeUndefined()
  })

  test('reads the registry card', () => {
    write(`
[peer_discovery]
enabled = true
self_url = "http://192.168.1.20:3002"
description = "Housekeeping for the lab."
capabilities = ["housekeeping", "triage"]
`)
    expect(loadConfig().peerDiscovery).toEqual({
      enabled: true,
      selfUrl: 'http://192.168.1.20:3002',
      description: 'Housekeeping for the lab.',
      capabilities: ['housekeeping', 'triage'],
    })
  })

  test('a mailbox-only instance still gets its card, with discovery off', () => {
    write(`
[peer_discovery]
description = "Housekeeping for the lab."
`)
    expect(loadConfig().peerDiscovery).toEqual({
      enabled: false,
      description: 'Housekeeping for the lab.',
    })
  })

  test('loads [mailbox] trusted_senders, trimming blanks', () => {
    write(`
[mailbox]
enabled = true
trusted_senders = [" oxana ", "", "Juno"]
`)
    expect(loadConfig().mailbox).toEqual({
      enabled: true,
      registry: 'wald',
      schedule: '*/5 * * * *',
      trustedSenders: ['oxana', 'Juno'],
    })
  })

  test('omits trustedSenders when absent or blank', () => {
    write(`
[mailbox]
enabled = true
trusted_senders = ["  "]
`)
    expect(loadConfig().mailbox).toEqual({
      enabled: true,
      registry: 'wald',
      schedule: '*/5 * * * *',
    })
  })
})
