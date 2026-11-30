/**
 * Web Push payload encryption (RFC 8291, `aes128gcm` content coding, RFC 8188).
 *
 * A push with a body must be encrypted to the subscription's own keys, so the push service
 * carries ciphertext it cannot read. What goes inside is still kept small on purpose — see
 * `askPushPayload` and `[push] include_text`: the browser vendor learns when a push happened
 * either way, and the text of the question stays out unless the config says otherwise.
 */

import { createCipheriv, createECDH, createHmac, randomBytes } from 'node:crypto'

/** One record, so the record size only needs to exceed the payload. */
const RECORD_SIZE = 4096

function fromB64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** HKDF-Expand for one block (every output here is at most 32 bytes). */
function expand(prk: Buffer, info: Buffer, length: number): Buffer {
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length)
}

export interface PushKeys {
  /** Base64url P-256 public key of the browser (the subscription's `keys.p256dh`). */
  p256dh: string
  /** Base64url 16-byte auth secret (the subscription's `keys.auth`). */
  auth: string
}

/** The encrypted request body for one push, ready to POST with `Content-Encoding: aes128gcm`. */
export function encryptPushPayload(
  keys: PushKeys,
  plaintext: Buffer,
  salt: Buffer = randomBytes(16),
): Buffer {
  const uaPublic = fromB64url(keys.p256dh)
  const authSecret = fromB64url(keys.auth)
  const ecdh = createECDH('prime256v1')
  const asPublic = ecdh.generateKeys()
  const shared = ecdh.computeSecret(uaPublic)

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = expand(hmac(authSecret, shared), keyInfo, 32)
  const prk = hmac(salt, ikm)
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12)

  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // 0x02 marks the last (and only) record; no padding.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])

  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(asPublic.length, 20)
  return Buffer.concat([header, asPublic, body])
}
