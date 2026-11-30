/**
 * Device pairing: single-use pairing codes and the per-device API tokens they turn into.
 *
 * A phone should not hold the instance's EGIRL_API_TOKEN: that is the admin key, it can't be
 * revoked without rotating every other client, and pasting it into a browser leaves it in that
 * browser's storage. `egirl pair` mints a short-lived code instead; the device trades it on
 * POST /pair for its own token, scoped and revocable.
 *
 * Neither secret is stored. Codes and tokens are kept as SHA-256 hashes, so a copy of
 * devices.db lets nobody in. A token is 32 random bytes, so an unsalted hash is enough; a code
 * is shorter, but it lives ten minutes and is burned on first use.
 *
 * The API server and the `egirl pair` / `egirl tokens` commands are separate processes on one
 * file. Every check reads the database, nothing is cached, so a code minted in a terminal works
 * at once and a revoke takes effect on the very next request.
 */

import type { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'

const DEVICES_SCHEMA: StoreSchema = { name: 'devices', version: 1 }

export type DeviceScope = 'chat' | 'admin'
export const DEVICE_SCOPES: readonly DeviceScope[] = ['chat', 'admin']

export function isDeviceScope(value: unknown): value is DeviceScope {
  return value === 'chat' || value === 'admin'
}

/** No 0/O, 1/I/L, or U/V: a code read off a screen or typed in has one spelling. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTWXYZ23456789'
const CODE_LENGTH = 10
export const CODE_TTL_MS = 10 * 60 * 1000
export const TOKEN_PREFIX = 'egd_'
/** last_used_at is written at most this often per token, so a busy client isn't a write per request. */
const LAST_USED_THROTTLE_MS = 60 * 1000
const MAX_NAME_LENGTH = 64

export interface DeviceToken {
  id: string
  name: string
  scope: DeviceScope
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export type RedeemResult =
  | { ok: true; token: string; tokenId: string; scope: DeviceScope }
  | { ok: false }

interface TokenRow {
  id: string
  token_hash: string
  name: string
  scope: string
  created_at: number
  last_used_at: number | null
  revoked_at: number | null
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Uppercased with spaces and dashes dropped, so `abcd-efgh-jk` is the same code as `ABCDEFGHJK`. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '')
}

/** A device name from a request: control characters removed, trimmed, bounded. */
export function cleanDeviceName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return cleaned ? cleaned.slice(0, MAX_NAME_LENGTH) : undefined
}

export class DeviceStore {
  private db: Database
  private now: () => number

  constructor(path: string, opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now
    this.db = openDatabase(path, DEVICES_SCHEMA)
    this.db.run(`CREATE TABLE IF NOT EXISTS pairing_codes (
      code_hash TEXT PRIMARY KEY,
      name TEXT,
      scope TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`)
    this.db.run(`CREATE TABLE IF NOT EXISTS device_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    )`)
    stampSchemaVersion(this.db, DEVICES_SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  /** Mint a pairing code. The plaintext is returned once and never stored. */
  createCode(opts: { scope: DeviceScope; name?: string }): { code: string; expiresAt: number } {
    const now = this.now()
    // Spent and expired codes are worth nothing; drop them so the table doesn't grow forever.
    this.db.run('DELETE FROM pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
    let code = ''
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
    const expiresAt = now + CODE_TTL_MS
    this.db.run(
      'INSERT INTO pairing_codes (code_hash, name, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      [sha256(code), cleanDeviceName(opts.name) ?? null, opts.scope, now, expiresAt],
    )
    return { code, expiresAt }
  }

  /**
   * Trade a valid, unused, unexpired code for a new device token. The code is burned by the same
   * conditional UPDATE that checks it, so two requests racing on one code (or two processes)
   * can't both win. The scope comes from the code, never from the request.
   */
  redeem(code: string, deviceName?: string): RedeemResult {
    const now = this.now()
    const codeHash = sha256(normalizeCode(code))
    const issue = this.db.transaction((): RedeemResult => {
      const row = this.db
        .query(
          'SELECT name, scope FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?',
        )
        .get(codeHash, now) as { name: string | null; scope: string } | null
      if (!row || !isDeviceScope(row.scope)) return { ok: false }
      const burned = this.db.run(
        'UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL',
        [now, codeHash],
      )
      if (burned.changes !== 1) return { ok: false }
      const tokenId = randomBytes(6).toString('hex')
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
      // The name given at `egirl pair` wins: it is the owner's label, the request's is the device's.
      const name = row.name ?? cleanDeviceName(deviceName) ?? 'unnamed device'
      this.db.run(
        'INSERT INTO device_tokens (id, token_hash, name, scope, created_at) VALUES (?, ?, ?, ?, ?)',
        [tokenId, sha256(token), name, row.scope, now],
      )
      return { ok: true, token, tokenId, scope: row.scope }
    })
    return issue()
  }

  /** The scope a presented token carries, or undefined for an unknown or revoked one. */
  verify(token: string): { id: string; scope: DeviceScope } | undefined {
    if (!token.startsWith(TOKEN_PREFIX)) return undefined
    const hash = sha256(token)
    const row = this.db
      .query('SELECT * FROM device_tokens WHERE token_hash = ?')
      .get(hash) as TokenRow | null
    if (!row || row.revoked_at !== null || !isDeviceScope(row.scope)) return undefined
    // The lookup was by hash already; compare again in constant time so the decision itself
    // never depends on how many leading characters happened to match.
    if (!timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(hash))) return undefined
    const now = this.now()
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_THROTTLE_MS) {
      this.db.run('UPDATE device_tokens SET last_used_at = ? WHERE id = ?', [now, row.id])
    }
    return { id: row.id, scope: row.scope }
  }

  /**
   * Whether any device was ever paired -- revoked ones included. This is what switches an
   * instance with no EGIRL_API_TOKEN from open to authenticated, and it must not switch back
   * when the last device is revoked: a revoked token would then be let in by the open API.
   */
  hasDevices(): boolean {
    return this.db.query('SELECT 1 FROM device_tokens LIMIT 1').get() !== null
  }

  list(): DeviceToken[] {
    const rows = this.db
      .query('SELECT * FROM device_tokens ORDER BY created_at, id')
      .all() as TokenRow[]
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scope: isDeviceScope(r.scope) ? r.scope : 'chat',
      createdAt: r.created_at,
      ...(r.last_used_at !== null && { lastUsedAt: r.last_used_at }),
      ...(r.revoked_at !== null && { revokedAt: r.revoked_at }),
    }))
  }

  /** Revoke a token; false when there is no such token or it was already revoked. */
  revoke(id: string): boolean {
    const r = this.db.run(
      'UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      [this.now(), id],
    )
    return r.changes === 1
  }
}
