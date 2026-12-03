import * as acp from '@agentclientprotocol/sdk'
import { existsSync } from 'fs'
import type { RuntimeConfig } from '../config'
import { spawnAcpAgent } from '../tools/builtin/code-agent/acp-process'
import {
  ANTIGRAVITY_AUTH_METHOD,
  antigravityCommand,
  antigravityEnv,
  antigravityHome,
  ensureAntigravityProfile,
  signInUrl,
} from '../tools/builtin/code-agent/antigravity'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { VERSION } from '../version'

const USAGE = 'usage: egirl antigravity login'

/**
 * `egirl antigravity login`: sign the Antigravity ACP server in to Google, once, interactively.
 * The binary runs the browser flow and keeps the tokens under its GEMINI_HOME; egirl only relays
 * the link. Already signed in, `authenticate` returns at once and this says so.
 */
export async function runAntigravity(config: RuntimeConfig, args: string[]): Promise<void> {
  if (args[0] !== 'login') throw new Error(USAGE)
  const cc = config.channels.codeAgent
  const op = config.operator
  const binary = op?.antigravityPath ?? cc?.antigravityPath
  if (!binary) {
    throw new Error('set antigravity_path in [operator] or [channels.code_agent] first')
  }
  if (!existsSync(binary)) throw new Error(`${binary} does not exist`)

  const c = colors()
  const home = antigravityHome({ antigravityHome: op?.antigravityHome ?? cc?.antigravityHome })
  ensureAntigravityProfile(home)

  let heard = ''
  let shown = false
  const transport = spawnAcpAgent(antigravityCommand(binary), process.cwd(), {
    // Always suppress the binary's own browser launch (which can block before printing the link
    // on Linux/SSH); egirl relays the Google sign-in URL directly to the terminal below.
    env: antigravityEnv(binary, home, true),
    posixPipes: true,
    onText: (text) => {
      heard = (heard + text).slice(-16_000)
      const url = shown ? undefined : signInUrl(heard)
      if (!url) return
      shown = true
      console.log(`Open this link to sign in to Google:\n\n  ${url}\n`)
      console.log(`${DIM}Waiting for the browser sign-in to finish...${RESET}`)
    },
  })

  try {
    await acp.client({ name: 'egirl' }).connectWith(transport.stream, async (cx) => {
      await cx.request('initialize', {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'egirl', version: VERSION },
      })
      await cx.request('authenticate', { methodId: ANTIGRAVITY_AUTH_METHOD })
    })
  } catch (error) {
    const stderr = transport.stderr()
    throw new Error(`sign-in failed: ${errorMessage(error)}${stderr ? `\n${stderr}` : ''}`)
  } finally {
    await transport.close(false)
  }
  console.log(
    `${c.success}ok${RESET} Antigravity ${shown ? 'signed in' : 'was already signed in'} ${DIM}(${home})${RESET}`,
  )
}
