import { readFileSync } from 'fs'
import { publicKeyFromPrivate } from '../push/vapid'
import { errorMessage } from '../util/errors'
import type { EgirlConfig, RuntimeConfig } from './schema'

/**
 * `[push]`: a VAPID pair shared by several instances.
 *
 * A browser binds a push subscription to one VAPID public key. With a pair per instance, one
 * PWA would need a subscription per instance; with the same pair pasted into each (from
 * `egirl push keygen`), one subscription reaches all of them.
 *
 * The private key is read from `EGIRL_VAPID_PRIVATE_KEY` first, then `vapid_private_key_file`,
 * then `vapid_private_key`. Every error names the setting, never the value: a config error is
 * logged, and the value is the one secret here.
 */
export function resolvePushConfig(
  push: EgirlConfig['push'],
  env: Record<string, string | undefined>,
  expandPath: (path: string) => string,
): RuntimeConfig['push'] {
  const envKey = env.EGIRL_VAPID_PRIVATE_KEY?.trim()
  const privateKey = envKey || readKeyFile(push?.vapid_private_key_file, expandPath)
  const resolved = privateKey ?? push?.vapid_private_key?.trim()
  const publicKey = push?.vapid_public_key?.trim()
  const subject = push?.subject?.trim()

  if (subject !== undefined && !/^(mailto:.+|https:\/\/.+)$/.test(subject)) {
    throw new Error('[push] subject must be a mailto: address or an https:// URL')
  }
  if (!publicKey && !resolved) return subject ? { subject } : undefined
  if (!publicKey) {
    const from = envKey ? 'EGIRL_VAPID_PRIVATE_KEY is set' : 'a [push] private key is set'
    throw new Error(`${from} but [push] vapid_public_key is not: set both, or neither`)
  }
  if (!resolved) {
    throw new Error(
      '[push] vapid_public_key is set but no private key: set EGIRL_VAPID_PRIVATE_KEY in .env, or vapid_private_key_file',
    )
  }

  let derived: string
  try {
    derived = publicKeyFromPrivate(resolved)
  } catch (e) {
    throw new Error(`[push] VAPID private key is invalid: ${errorMessage(e)}`)
  }
  if (derived !== publicKey) {
    throw new Error(
      '[push] vapid_public_key does not belong to the configured private key; copy both from the same `egirl push keygen` run',
    )
  }
  return { vapid: { publicKey, privateKey: resolved }, ...(subject && { subject }) }
}

function readKeyFile(
  path: string | undefined,
  expandPath: (path: string) => string,
): string | undefined {
  if (!path) return undefined
  const full = expandPath(path)
  try {
    return readFileSync(full, 'utf-8').trim() || undefined
  } catch (e) {
    throw new Error(`[push] vapid_private_key_file ${full} could not be read: ${errorMessage(e)}`)
  }
}
