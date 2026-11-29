import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Value } from '@sinclair/typebox/value'
import { parse } from 'smol-toml'
import { loadConfig, type RuntimeConfig } from '../config'
import { ConfigFragmentSchema } from '../config/schema'
import { errorMessage } from '../util/errors'
import type { Destination } from './plan'

export type ValidationResult = { ok: true; config: RuntimeConfig } | { ok: false; error: string }

/**
 * Load the config the way egirl will: through the real loader, with EGIRL_CONFIG pointed at it
 * (for a fragment, at the checkout's egirl.toml it merges over). The schema check on top catches
 * a misspelt key, which the loader alone would carry along unread.
 */
export function validateConfig(dest: Destination, content: string): ValidationResult {
  try {
    const parsed = parse(content)
    if (!Value.Check(ConfigFragmentSchema, parsed)) {
      const [first] = [...Value.Errors(ConfigFragmentSchema, parsed)]
      return {
        ok: false,
        error: first ? `${first.path || '/'} ${first.message}` : 'invalid config',
      }
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }

  const previous = process.env.EGIRL_CONFIG
  process.env.EGIRL_CONFIG = dest.loadPath
  try {
    return { ok: true, config: loadConfig() }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  } finally {
    if (previous === undefined) delete process.env.EGIRL_CONFIG
    else process.env.EGIRL_CONFIG = previous
  }
}

/**
 * Write the config, then load it. If it doesn't load, put things back as they were -- the old
 * file under --force, nothing otherwise -- so a failed setup leaves no half-config behind.
 */
export function writeAndValidate(dest: Destination, content: string): ValidationResult {
  const previous = existsSync(dest.path) ? readFileSync(dest.path, 'utf-8') : undefined
  mkdirSync(dirname(dest.path), { recursive: true })
  writeFileSync(dest.path, content)

  const result = validateConfig(dest, content)
  if (!result.ok) {
    if (previous === undefined) rmSync(dest.path, { force: true })
    else writeFileSync(dest.path, previous)
  }
  return result
}

/**
 * Put the endpoint's key in `.env` (mode 600), keeping whatever else is there. Returns the path.
 * An existing EGIRL_LOCAL_API_KEY line is replaced only with --force.
 */
export function writeApiKey(
  envDir: string,
  key: string,
  isForce: boolean,
): { path: string; isWritten: boolean } {
  const path = join(envDir, '.env')
  const existing = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const lines = existing ? existing.replace(/\n$/, '').split('\n') : []
  const at = lines.findIndex((line) => /^\s*(export\s+)?EGIRL_LOCAL_API_KEY\s*=/.test(line))
  if (at !== -1 && !isForce) return { path, isWritten: false }

  const entry = `EGIRL_LOCAL_API_KEY=${key}`
  if (at === -1) lines.push(entry)
  else lines[at] = entry
  mkdirSync(envDir, { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  return { path, isWritten: true }
}
