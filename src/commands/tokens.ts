import { join } from 'node:path'
import type { RuntimeConfig } from '../config'
import { DeviceStore, type DeviceToken } from '../pairing/store'
import { colors, DIM, RESET } from '../ui/theme'

function when(ms: number | undefined): string {
  if (ms === undefined) return '-'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The device token table, one row per token. Plain text: no colour carries meaning here. */
export function formatTokenTable(tokens: DeviceToken[]): string[] {
  const header = ['ID', 'NAME', 'SCOPE', 'CREATED', 'LAST USED', 'STATUS']
  const rows = tokens.map((t) => [
    t.id,
    t.name,
    t.scope,
    when(t.createdAt),
    when(t.lastUsedAt),
    t.revokedAt === undefined ? 'active' : `revoked ${when(t.revokedAt)}`,
  ])
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)))
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd()
  return [line(header), ...rows.map(line)]
}

/** `egirl tokens list` and `egirl tokens revoke <id>`: the device tokens `egirl pair` issued. */
export function runTokens(config: RuntimeConfig, args: string[], out = console.log): void {
  const c = colors()
  const [sub, id] = args
  if (sub !== 'list' && sub !== 'revoke') {
    throw new Error('usage: egirl tokens list | egirl tokens revoke <id>')
  }
  const store = new DeviceStore(join(config.workspace.path, 'devices.db'))
  try {
    if (sub === 'list') {
      const tokens = store.list()
      if (!tokens.length) {
        out(`${DIM}no paired devices (egirl pair makes one)${RESET}`)
        return
      }
      for (const l of formatTokenTable(tokens)) out(l)
      return
    }
    if (!id) throw new Error('usage: egirl tokens revoke <id>')
    if (!store.revoke(id)) throw new Error(`no active token "${id}" (egirl tokens list shows them)`)
    out(`${c.success}ok${RESET} revoked ${id}; it gets 401 from its next request`)
  } finally {
    store.close()
  }
}
