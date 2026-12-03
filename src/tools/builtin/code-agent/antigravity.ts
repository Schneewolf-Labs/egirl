import type * as acp from '@agentclientprotocol/sdk'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { sanitizedEnv } from '../../../util/env'
import { type AcpAgentSpec, runAcpSession } from './acp'
import { spawnAcpAgent } from './acp-process'
import type { CodeAgentBackend, CodeAgentConfig } from './types'

/**
 * The `antigravity` provider: Google's official Antigravity ACP server (`agy_acp_server`, from the
 * ACP registry) run as a code agent. It speaks ACP, with these differences from a plain `acp`
 * agent, which is why it is its own provider rather than an `acp_command`:
 *
 * - it needs `authenticate { methodId: "oauth-personal" }` after `initialize`;
 * - it finds its sign-in through `GEMINI_HOME/antigravity-acp/settings.json`, keeps its Google
 *   tokens under `GEMINI_HOME`, and wants `AGY_ACP_FORCE_FILE_STORAGE=1` and `--uid=` on Linux;
 * - signed out, `authenticate` prints a Google sign-in link (stderr, or stdout on some builds)
 *   and blocks until a browser finishes it, so a headless run watches for that link and stops;
 * - the model is a session config option (`model`), not a flag;
 * - a `request_permission` whose tool call id starts with `interaction_` is a question for the
 *   user, not a permission. It is refused rather than answered with a guess.
 *
 * egirl never sees the Google tokens: the binary owns them. `egirl antigravity login` drives the
 * sign-in once, interactively.
 */

export const ANTIGRAVITY_AUTH_METHOD = 'oauth-personal'

/** What the binary prints before its sign-in link (verified against 1.4.x). */
const SIGN_IN_PREFIX = 'Open the following link to authenticate the ACP server:'

/**
 * Ambient Google settings that would change which account, project or key the binary uses: the
 * profile's settings.json is the only thing that chooses. sanitizedEnv already drops the
 * key-shaped ones; these are the rest.
 */
const SCRUBBED = [
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'ANTIGRAVITY_HARNESS_PATH',
]

/** The Go binary ignores the system store on some distros; point it at the bundle. */
const LINUX_CA_BUNDLES = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt']

/** Where the binary keeps its sign-in (its GEMINI_HOME). */
export function antigravityHome(config: Pick<CodeAgentConfig, 'antigravityHome'>): string {
  return config.antigravityHome ?? join(homedir(), '.egirl', 'antigravity')
}

export function antigravityCommand(binary: string, platform = process.platform): string[] {
  return platform === 'linux' ? [binary, '--uid='] : [binary]
}

/** Pin the profile to the personal Google sign-in. Leaves an existing settings.json alone. */
export function ensureAntigravityProfile(home: string): void {
  const dir = join(home, 'antigravity-acp')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const settings = join(dir, 'settings.json')
  if (existsSync(settings)) return
  const body = { auth: { type: ANTIGRAVITY_AUTH_METHOD } }
  writeFileSync(settings, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
}

/**
 * The binary's environment. `isHeadless` keeps a signed-out run from opening a browser on the
 * machine egirl runs on; `egirl antigravity login` leaves BROWSER alone so the link opens.
 */
export function antigravityEnv(
  binary: string,
  home: string,
  isHeadless: boolean,
): Record<string, string | undefined> {
  const env = sanitizedEnv()
  for (const key of SCRUBBED) delete env[key]
  env.GEMINI_HOME = home
  env.AGY_ACP_FORCE_FILE_STORAGE = '1'
  const harness = join(
    dirname(binary),
    process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external',
  )
  if (existsSync(harness)) env.ANTIGRAVITY_HARNESS_PATH = harness
  if (process.platform === 'linux' && !env.SSL_CERT_FILE) {
    const bundle = LINUX_CA_BUNDLES.find((path) => existsSync(path))
    if (bundle) env.SSL_CERT_FILE = bundle
  }
  if (isHeadless && process.platform !== 'win32') env.BROWSER = 'true'
  return env
}

/** The Google sign-in link in the binary's output, if it printed one. */
export function signInUrl(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const at = line.indexOf(SIGN_IN_PREFIX)
    const candidates =
      at >= 0
        ? [
            line
              .slice(at + SIGN_IN_PREFIX.length)
              .trim()
              .split(/\s+/)[0] ?? '',
          ]
        : (line.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/g) ?? [])
    for (const candidate of candidates) {
      try {
        if (new URL(candidate).hostname === 'accounts.google.com') return candidate
      } catch {
        // not a URL; keep looking
      }
    }
  }
  return undefined
}

function selectValues(option: acp.SessionConfigOption): string[] {
  if (option.type !== 'select') return []
  return option.options.flatMap((entry) =>
    'group' in entry ? entry.options.map((o) => o.value) : [entry.value],
  )
}

/** Choose `model` through the session's `model` option. */
export async function selectModel(
  cx: acp.ClientContext,
  session: acp.NewSessionResponse,
  model: string,
): Promise<void> {
  const option = session.configOptions?.find((o) => o.id === 'model' && o.type === 'select')
  if (!option) throw new Error(`Antigravity offers no model choice; remove model = "${model}"`)
  const offered = selectValues(option)
  if (!offered.includes(model)) {
    throw new Error(
      `Antigravity does not offer model "${model}" for this account (offered: ${offered.join(', ')})`,
    )
  }
  if (option.currentValue === model) return
  await cx.request('session/set_config_option', {
    sessionId: session.sessionId,
    configId: 'model',
    value: model,
  })
}

export function antigravitySpec(config: CodeAgentConfig, binary: string): AcpAgentSpec {
  const home = antigravityHome(config)
  const model = config.model
  return {
    name: 'antigravity',
    command: antigravityCommand(binary),
    env: antigravityEnv(binary, home, true),
    authMethodId: ANTIGRAVITY_AUTH_METHOD,
    afterSession: model ? (cx, session) => selectModel(cx, session, model) : undefined,
    // Signed out, authenticate waits on a browser nobody will open: stop at the link instead.
    fatalText: (text) =>
      signInUrl(text)
        ? 'Antigravity is not signed in (not authenticated, or its Google session expired). ' +
          'Run `egirl antigravity login` on this machine, then retry.'
        : undefined,
    isQuestion: (request) => request.toolCall.toolCallId.startsWith('interaction_'),
    posixPipes: true,
  }
}

export const runAntigravityCodeAgent: CodeAgentBackend = async (
  config,
  task,
  workingDir,
  images,
  options,
) => {
  const binary = config.antigravityPath
  if (!binary || !existsSync(binary)) {
    return {
      success: false,
      output: binary
        ? `Code agent error: Antigravity failed to start: ${binary} does not exist`
        : 'Code agent error: Antigravity failed to start: set antigravity_path in [channels.code_agent]',
    }
  }
  ensureAntigravityProfile(antigravityHome(config))
  return runAcpSession(
    config,
    task,
    workingDir,
    images,
    spawnAcpAgent,
    options,
    antigravitySpec(config, binary),
  )
}
