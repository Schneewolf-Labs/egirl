/**
 * The context window as a runtime setting: `/context 64k` for this running instance.
 *
 * Every budget (fitting, rollover, nudges, the forced final answer, the readouts) reads
 * `config.local.contextLength`, and the config object is the one every session of the process
 * shares. So the override is written there, the configured value is kept beside it to go back
 * to, and nothing downstream needs to know a command was involved. A restart reads the config
 * again, which is the same "set by command, back to config on restart" contract as /think.
 */

import type { RuntimeConfig } from '../config'

type LocalConfig = RuntimeConfig['local']

/** The sizes `/context` offers by name. */
export const CONTEXT_PRESETS: readonly number[] = [16, 32, 48, 64, 96, 128].map((k) => k * 1024)

export interface ContextWindowInfo {
  /** What egirl budgets each prompt to now. */
  length: number
  source: 'config' | 'command'
  /** context_length as configured (after the startup clamp to the server's slot). */
  configured: number
  /** The server's per-slot n_ctx, when it reported one at startup. */
  serverSlot?: number
  /** A hosted OpenAI-compatible API (`[local] hosted = true`): its limit is not known. */
  isHosted: boolean
}

export type ContextChange =
  | { ok: true; before: ContextWindowInfo; after: ContextWindowInfo }
  | { ok: false; reason: 'floor'; minimum: number }
  | { ok: false; reason: 'ceiling'; maximum: number }

/** `64k` for whole multiples of 1024, `50,000` otherwise. */
export function formatTokens(n: number): string {
  return n > 0 && n % 1024 === 0 ? `${n / 1024}k` : n.toLocaleString('en-US')
}

/**
 * A `/context` argument: a preset or `Nk` (k = 1024), a plain token count, or `default` for
 * the config value. Undefined for anything else.
 */
export function parseContextSize(arg: string): number | 'default' | undefined {
  const word = arg.trim().toLowerCase().replaceAll(',', '').replaceAll('_', '')
  if (word === 'default' || word === 'config') return 'default'
  const m = /^(\d+)(k?)$/.exec(word)
  if (!m) return undefined
  const n = Number(m[1]) * (m[2] ? 1024 : 1)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function contextWindowInfo(local: LocalConfig): ContextWindowInfo {
  const configured = local.configuredContextLength ?? local.contextLength
  return {
    length: local.contextLength,
    source: local.configuredContextLength === undefined ? 'config' : 'command',
    configured,
    ...(local.serverContextLength !== undefined && { serverSlot: local.serverContextLength }),
    isHosted: local.isHosted === true,
  }
}

/**
 * Set the window, or go back to config with `undefined`. `minimum` is the smallest window that
 * holds the fixed part of the prompt (context-window.ts minimumContextLength); the server's
 * slot, when known, is the ceiling. A refused change leaves the config as it was.
 */
export function applyContextLength(
  local: LocalConfig,
  size: number | undefined,
  minimum: number,
): ContextChange {
  const before = contextWindowInfo(local)
  const target = size ?? before.configured
  if (size !== undefined && before.serverSlot !== undefined && size > before.serverSlot) {
    return { ok: false, reason: 'ceiling', maximum: before.serverSlot }
  }
  if (size !== undefined && size < minimum) return { ok: false, reason: 'floor', minimum }
  if (target === before.configured) {
    local.contextLength = before.configured
    delete local.configuredContextLength
  } else {
    local.configuredContextLength = before.configured
    local.contextLength = target
  }
  return { ok: true, before, after: contextWindowInfo(local) }
}

/** "64k · set by /context; config 128k", or "128k · config". */
export function describeContextSource(info: ContextWindowInfo): string {
  if (info.source === 'config') return `${formatTokens(info.length)} · config`
  return `${formatTokens(info.length)} · set by /context; config ${formatTokens(info.configured)}`
}
