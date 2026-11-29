import { join } from 'node:path'
import type { RuntimeConfig } from '../config'
import { CODE_TTL_MS, type DeviceScope, DeviceStore, isDeviceScope } from '../pairing/store'
import { BOLD, colors, DIM, RESET } from '../ui/theme'

export interface PairArgs {
  name?: string
  scope: DeviceScope
}

export function parsePairArgs(args: string[]): PairArgs {
  let name: string | undefined
  let scope: DeviceScope = 'chat'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--name') {
      const value = args[++i]
      if (!value) throw new Error('--name requires a value')
      name = value
    } else if (arg === '--scope') {
      const value = args[++i]
      if (!isDeviceScope(value)) throw new Error('--scope must be "chat" or "admin"')
      scope = value
    } else if (arg && !['-v', '--verbose', '-d', '--debug', '-q', '--quiet'].includes(arg)) {
      throw new Error(
        `unknown argument "${arg}" (usage: egirl pair [--name <name>] [--scope chat|admin])`,
      )
    }
  }
  return { ...(name && { name }), scope }
}

/** The API address a device should be told to use. */
export function pairingApiUrl(config: RuntimeConfig): string | undefined {
  if (config.pairing?.url) return config.pairing.url
  const api = config.channels.api
  if (!api) return undefined
  const host = api.host.includes(':') ? `[${api.host}]` : api.host
  return `http://${host}:${api.port}`
}

/** `[pairing] link` with `{url}` and `{code}` filled in, URL-encoded; undefined without a template. */
export function pairingLink(
  template: string | undefined,
  url: string,
  code: string,
): string | undefined {
  if (!template) return undefined
  return template
    .replaceAll('{url}', encodeURIComponent(url))
    .replaceAll('{code}', encodeURIComponent(code))
}

/** A terminal QR code via `qrencode`, when it is on PATH. No dependency, so no QR without it. */
function terminalQr(text: string): string | undefined {
  const bin = Bun.which('qrencode')
  if (!bin) return undefined
  const r = Bun.spawnSync([bin, '-t', 'ANSIUTF8', '-m', '2', text], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return r.exitCode === 0 ? r.stdout.toString() : undefined
}

/**
 * `egirl pair [--name <name>] [--scope chat|admin]`: mint a single-use pairing code a device
 * trades on POST /pair for its own token. The code is printed once and stored only as a hash.
 */
export function runPair(config: RuntimeConfig, args: string[], out = console.log): void {
  const c = colors()
  const parsed = parsePairArgs(args)
  const url = pairingApiUrl(config)
  if (!url) {
    throw new Error(
      'no [channels.api] configured: pairing hands a device the API address, so it needs one',
    )
  }

  const store = new DeviceStore(join(config.workspace.path, 'devices.db'))
  let code: string
  try {
    code = store.createCode(parsed).code
  } finally {
    store.close()
  }

  const minutes = Math.round(CODE_TTL_MS / 60_000)
  out(
    `${c.secondary}${BOLD}pairing code${RESET} ${DIM}(${parsed.scope} scope, single use, valid ${minutes} minutes)${RESET}`,
  )
  if (parsed.name) out(`  ${c.primary}device${RESET} ${parsed.name}`)
  if (parsed.scope === 'chat') {
    out(
      `  ${DIM}a chat device can deny a code agent's action but not allow one; pair with --scope admin for that${RESET}`,
    )
  }
  const link = pairingLink(config.pairing?.link, url, code)
  if (link) {
    out(`  ${c.primary}link${RESET}   ${link}`)
  } else {
    out(`  ${c.primary}url${RESET}    ${url}`)
    out(`  ${c.primary}code${RESET}   ${BOLD}${code}${RESET}`)
    out(`  ${DIM}set [pairing] link to print a link a device can open instead${RESET}`)
  }
  const qr = link ? terminalQr(link) : undefined
  if (qr) out(qr)
  else if (link) out(`  ${DIM}(install qrencode to get a QR code here)${RESET}`)

  const host = config.channels.api?.host
  if (!config.pairing?.url && (host === '0.0.0.0' || host === '::')) {
    out(
      `  ${c.warning}warn${RESET} the API binds ${host}; set [pairing] url to the address devices reach it on`,
    )
  }
  if (!config.channels.api?.bearerToken) {
    out(
      `  ${c.warning}warn${RESET} EGIRL_API_TOKEN is unset. Once a device pairs, every API route needs a token, ` +
        'and without EGIRL_API_TOKEN only an admin-scope device has admin access. Set it in .env to keep admin access.',
    )
  }
}
