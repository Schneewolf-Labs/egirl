/**
 * A VAPID pair shared across instances: `[push]` in config, `EGIRL_VAPID_PRIVATE_KEY` in .env,
 * and `egirl push keygen` to make one. A browser binds a subscription to one public key, so the
 * point is that every instance serves and signs with the same pair -- and that a key change
 * does not leave dead subscriptions behind pretending to work.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLoop } from '../src/agent'
import { type APIDeps, startAPIServer } from '../src/api'
import { runPush } from '../src/commands/push'
import { parseEnvFile } from '../src/config/env-files'
import { loadConfig } from '../src/config/index'
import { createPushNotifier, PushStore, resolveVapidKeys } from '../src/push'
import { generateVapidKeys } from '../src/push/vapid'
import { log } from '../src/util/logger'

let dir: string
const saved = {
  config: process.env.EGIRL_CONFIG,
  key: process.env.EGIRL_VAPID_PRIVATE_KEY,
}

function writeConfig(section: string): void {
  const path = join(dir, 'egirl.toml')
  writeFileSync(path, `[workspace]\npath = "${dir}/workspace"\n\n[local]\nmodel = "m"\n${section}`)
  process.env.EGIRL_CONFIG = path
}

/** Every line the logger is handed, at every level, for the duration of `fn`. */
async function captureLogs(fn: () => unknown | Promise<unknown>): Promise<string[]> {
  const lines: string[] = []
  const record = (_c: string, m: string, data?: unknown): void => {
    lines.push(data === undefined ? m : `${m} ${JSON.stringify(data)}`)
  }
  const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
    spyOn(log, level).mockImplementation(record),
  )
  try {
    await fn()
  } finally {
    for (const s of spies) s.mockRestore()
  }
  return lines
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-shared-vapid-')).replace(/\\/g, '/')
  delete process.env.EGIRL_VAPID_PRIVATE_KEY
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  for (const [name, value] of [
    ['EGIRL_CONFIG', saved.config],
    ['EGIRL_VAPID_PRIVATE_KEY', saved.key],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('[push] config', () => {
  test('configured keys are the ones signed with and served at /push/key', async () => {
    const keys = generateVapidKeys()
    writeConfig(
      `\n[push]\nvapid_public_key = "${keys.publicKey}"\nvapid_private_key = "${keys.privateKey}"\nsubject = "mailto:nick@example.com"\n`,
    )
    const config = loadConfig()
    // includeText comes from the same [push] section (#277); unset here, so false.
    expect(config.push).toEqual({
      vapid: keys,
      subject: 'mailto:nick@example.com',
      includeText: false,
    })

    const store = new PushStore(join(dir, 'push.db'))
    const used = resolveVapidKeys(store, config.push?.vapid)
    expect(used).toEqual(keys)
    const server = startAPIServer({ host: '127.0.0.1', port: 0 }, {
      agentFactory: () => ({}) as unknown as AgentLoop,
      agents: new Map(),
      push: createPushNotifier(store, used, 'mailto:nick@example.com'),
      pushStore: store,
    } as unknown as APIDeps)
    try {
      const base = `http://127.0.0.1:${server.port}`
      const res = await fetch(`${base}/push/key`)
      expect(((await res.json()) as { public_key: string }).public_key).toBe(keys.publicKey)

      // A subscription records the key it was made with, so a later key change can find it.
      await fetch(`${base}/push/subscribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: 'https://push.example/one' }),
      })
      expect(store.dropSubscriptionsNotFor(keys.publicKey)).toBe(0)
      expect(store.dropSubscriptionsNotFor(generateVapidKeys().publicKey)).toBe(1)
    } finally {
      server.stop(true)
      store.close()
    }
  })

  test('the private key can come from EGIRL_VAPID_PRIVATE_KEY, and wins over the file', () => {
    const keys = generateVapidKeys()
    const other = generateVapidKeys()
    writeFileSync(join(dir, 'vapid.key'), `${other.privateKey}\n`)
    process.env.EGIRL_VAPID_PRIVATE_KEY = keys.privateKey
    writeConfig(`\n[push]\nvapid_public_key = "${keys.publicKey}"\n`)
    expect(loadConfig().push?.vapid).toEqual(keys)

    writeConfig(
      `\n[push]\nvapid_public_key = "${keys.publicKey}"\nvapid_private_key_file = "${dir}/vapid.key"\n`,
    )
    expect(loadConfig().push?.vapid).toEqual(keys)
  })

  test('a private key file is read when there is no env key', () => {
    const keys = generateVapidKeys()
    writeFileSync(join(dir, 'vapid.key'), `${keys.privateKey}\n`)
    writeConfig(
      `\n[push]\nvapid_public_key = "${keys.publicKey}"\nvapid_private_key_file = "${dir}/vapid.key"\n`,
    )
    expect(loadConfig().push?.vapid).toEqual(keys)
  })

  test('one [push] section carries both the shared pair and include_text', () => {
    // The VAPID keys (#275) and include_text (#277) arrived as two separate `push` entries in
    // the schema and two assignments in the loader, the second silently replacing the first.
    const keys = generateVapidKeys()
    writeFileSync(join(dir, 'vapid.key'), `${keys.privateKey}\n`)
    writeConfig(
      `\n[push]\nvapid_public_key = "${keys.publicKey}"\nvapid_private_key_file = "${dir}/vapid.key"\nsubject = "mailto:me@example.org"\ninclude_text = true\n`,
    )
    const push = loadConfig().push
    expect(push?.vapid).toEqual(keys)
    expect(push?.subject).toBe('mailto:me@example.org')
    expect(push?.includeText).toBe(true)

    writeConfig('\n[push]\ninclude_text = true\n')
    expect(loadConfig().push).toMatchObject({ includeText: true })
    expect(loadConfig().push?.vapid).toBeUndefined()
  })

  test('a half-configured, mismatched or malformed pair is a config error', () => {
    const keys = generateVapidKeys()
    writeConfig(`\n[push]\nvapid_public_key = "${keys.publicKey}"\n`)
    expect(() => loadConfig()).toThrow(/no private key/)

    process.env.EGIRL_VAPID_PRIVATE_KEY = keys.privateKey
    writeConfig('')
    expect(() => loadConfig()).toThrow(/vapid_public_key is not/)

    writeConfig(`\n[push]\nvapid_public_key = "${generateVapidKeys().publicKey}"\n`)
    expect(() => loadConfig()).toThrow(/does not belong/)

    process.env.EGIRL_VAPID_PRIVATE_KEY = 'not-a-key'
    writeConfig(`\n[push]\nvapid_public_key = "${keys.publicKey}"\n`)
    expect(() => loadConfig()).toThrow(/private key is invalid/)

    delete process.env.EGIRL_VAPID_PRIVATE_KEY
    writeConfig('\n[push]\nsubject = "egirl@example.com"\n')
    expect(() => loadConfig()).toThrow(/mailto: address or an https:\/\/ URL/)
  })

  test('unset: no [push], and the stored pair is generated once and reused', async () => {
    writeConfig('')
    expect(loadConfig().push).toBeUndefined()

    const path = join(dir, 'push.db')
    const first = new PushStore(path)
    first.subscribe({ endpoint: 'https://push.example/old' }) // a row from before vapid_key
    const keys = resolveVapidKeys(first)
    first.close()
    const second = new PushStore(path)
    const logs = await captureLogs(() => {
      expect(resolveVapidKeys(second)).toEqual(keys)
    })
    // Rows with no recorded key were made with the stored pair: nothing is dropped.
    expect(second.list().length).toBe(1)
    expect(logs).toEqual([])
    second.close()
  })
})

describe('a VAPID key change', () => {
  test('drops the subscriptions made with the old key, with one warning naming the count', async () => {
    const store = new PushStore(join(dir, 'push.db'))
    const stored = resolveVapidKeys(store)
    store.subscribe({ endpoint: 'https://push.example/a' })
    store.subscribe({ endpoint: 'https://push.example/b', vapidKey: stored.publicKey })
    const shared = generateVapidKeys()
    store.subscribe({ endpoint: 'https://push.example/c', vapidKey: shared.publicKey })

    const logs = await captureLogs(() => {
      expect(resolveVapidKeys(store, shared)).toEqual(shared)
    })
    expect(logs.length).toBe(1)
    expect(logs[0]).toContain('2 push subscription(s)')
    expect(logs[0]).toContain('[push]')
    expect(store.list().map((s) => s.endpoint)).toEqual(['https://push.example/c'])

    // Removing [push] again goes back to the stored pair, and the shared-key one is now dead.
    const back = await captureLogs(() => resolveVapidKeys(store))
    expect(back.length).toBe(1)
    expect(back[0]).toContain('1 push subscription(s)')
    expect(store.list()).toEqual([])
    store.close()
  })
})

describe('egirl push keygen', () => {
  test('prints a pair that loads back through the config loader', () => {
    const lines = runPush(['keygen'])
    const out = lines.join('\n')
    const env = parseEnvFile(out)
    expect(env.EGIRL_VAPID_PRIVATE_KEY).toBeTruthy()
    process.env.EGIRL_VAPID_PRIVATE_KEY = env.EGIRL_VAPID_PRIVATE_KEY

    const tomlStart = lines.indexOf('[push]')
    writeConfig(`\n${lines.slice(tomlStart).join('\n')}\n`)
    const push = loadConfig().push
    expect(push?.vapid?.privateKey).toBe(env.EGIRL_VAPID_PRIVATE_KEY as string)
    expect(push?.vapid?.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/)
    expect(push?.subject).toBe('mailto:you@example.com')
  })

  test('each run is a fresh pair, and anything but keygen is a usage error', () => {
    expect(runPush(['keygen']).join()).not.toBe(runPush(['keygen']).join())
    expect(() => runPush([])).toThrow(/usage: egirl push keygen/)
    expect(() => runPush(['keygen', 'extra'])).toThrow(/usage/)
  })
})

describe('the private key', () => {
  test('never reaches the logger, through config, startup, a key change or delivery', async () => {
    const keys = generateVapidKeys()
    process.env.EGIRL_VAPID_PRIVATE_KEY = keys.privateKey
    const svc = Bun.serve({ port: 0, fetch: () => new Response('', { status: 500 }) })
    const lines = await captureLogs(async () => {
      writeConfig(`\n[push]\nvapid_public_key = "${keys.publicKey}"\n`)
      const config = loadConfig()
      const store = new PushStore(join(dir, 'push.db'))
      resolveVapidKeys(store) // a stored pair first, so the configured one is a change
      store.subscribe({ endpoint: 'https://push.example/stale' })
      store.subscribe({ endpoint: `http://127.0.0.1:${svc.port}/x`, vapidKey: keys.publicKey })
      const used = resolveVapidKeys(store, config.push?.vapid)
      await createPushNotifier(store, used, 'mailto:a@b.c').notify('test')
      store.close()

      // And a config error about the key does not quote it.
      writeConfig(`\n[push]\nvapid_public_key = "${generateVapidKeys().publicKey}"\n`)
      try {
        loadConfig()
      } catch (e) {
        log.error('main', 'Failed to load config:', e)
      }
    })
    svc.stop(true)
    // The warning about the dropped subscription and the failed push both got logged...
    expect(lines.some((l) => l.includes('VAPID key changed'))).toBe(true)
    expect(lines.some((l) => l.includes('HTTP 500'))).toBe(true)
    // ...and none of it carried the secret, or any recognisable piece of it.
    const all = lines.join('\n')
    expect(all).not.toContain(keys.privateKey)
    expect(all).not.toContain(keys.privateKey.slice(-40))
  })
})
