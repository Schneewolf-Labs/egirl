import type { Client as XMPPClient } from '@xmpp/client'
import type { Element } from '@xmpp/xml'
import type { ConfigDrift } from '../config/drift'
import type { HaltSwitch } from '../halt/state'
import type { Operator } from '../operator/types'
import type { ReplyBroker } from '../report/broker'
import { log } from '../util/logger'
import { loadOptionalDep } from '../util/optional-dep'
import { describeAllowList, isAllowedByList } from './allowlist'
import { deliver, resolveTarget, runTurn } from './spine'
import type { ChatChannel } from './types'

export interface XMPPConfig {
  service: string // e.g. "xmpp://chat.example.com:5222" or "xmpps://..." for TLS
  domain: string // XMPP domain (e.g. "example.com")
  username: string
  password: string
  resource?: string // XMPP resource (default: "egirl")
  allowedJids: string[] // Bare JIDs allowed to message (empty = allow all)
}

function bareJid(fullJid: string): string {
  return fullJid.split('/')[0] ?? fullJid
}

// XEP-0085 chat states: lets the client show "is typing…" while the agent thinks, so a long
// turn reads as activity instead of dead air.
const CHAT_STATES_NS = 'http://jabber.org/protocol/chatstates'
// XMPP has no fixed cap, but servers commonly reject stanzas past a few tens of KB.
const MAX_MESSAGE_LENGTH = 8000

export class XMPPChannel implements ChatChannel {
  readonly name = 'xmpp'
  private xmpp: XMPPClient | undefined
  private xmlFn: typeof import('@xmpp/client').xml | undefined
  private agent: Operator
  private config: XMPPConfig
  private broker: ReplyBroker | undefined

  private configDrift: ConfigDrift | undefined
  private halt: HaltSwitch | undefined

  constructor(agent: Operator, config: XMPPConfig, broker?: ReplyBroker) {
    this.agent = agent
    this.config = config
    this.broker = broker
  }

  /** The config files as read at startup, so /settings can say when they changed since. */
  useConfigDrift(drift: ConfigDrift): void {
    this.configDrift = drift
  }

  /** The instance's halt switch: /halt and /resume work here, and turns stop while halted. */
  useHalt(halt: HaltSwitch): void {
    this.halt = halt
  }

  async start(): Promise<void> {
    const { client, xml } = await loadOptionalDep<typeof import('@xmpp/client')>(
      '@xmpp/client',
      'the XMPP channel',
    )
    this.xmlFn = xml
    const xmpp = client({
      service: this.config.service,
      domain: this.config.domain,
      username: this.config.username,
      password: this.config.password,
      resource: this.config.resource ?? 'egirl',
    })
    this.xmpp = xmpp

    xmpp.on('error', (err: unknown) => {
      log.error('xmpp', 'Connection error:', err)
    })

    xmpp.on('offline', () => {
      log.info('xmpp', 'Offline')
    })

    xmpp.on('stanza', async (stanza: Element) => {
      if (stanza.is('message') && stanza.attrs.type === 'chat') {
        await this.handleMessage(stanza)
      }
    })

    xmpp.on('online', async (address: { toString(): string }) => {
      log.info('xmpp', `Connected as ${address.toString()}`)
      log.info('xmpp', `JIDs allowed: ${describeAllowList(this.config.allowedJids)}`)
      if (this.config.allowedJids.length === 0) {
        log.warn(
          'xmpp',
          'Empty allow-list: refusing every sender. Set [channels.xmpp].allowed_jids (or "*" to allow anyone).',
        )
      }
      // Send initial presence to indicate availability
      await xmpp.send(xml('presence'))
    })

    log.info('xmpp', `Connecting to ${this.config.service}...`)
    await xmpp.start()
  }

  async stop(): Promise<void> {
    if (!this.xmpp) return
    log.info('xmpp', 'Stopping XMPP client...')
    // Only announce departure if we ever arrived. Sending presence on a client that never came
    // online rejects, and that rejection used to skip the stop() below entirely -- leaving the
    // client's reconnect loop running and logging a connection error every second forever, for
    // a failure (a self-signed certificate, say) that will never resolve on its own.
    try {
      if (this.xmpp.status === 'online') {
        const xml =
          this.xmlFn ??
          (await loadOptionalDep<typeof import('@xmpp/client')>('@xmpp/client', 'the XMPP channel'))
            .xml
        await this.xmpp.send(xml('presence', { type: 'unavailable' }))
      }
    } catch {
      // A best-effort goodbye is not worth failing a shutdown over.
    }
    await this.xmpp.stop()
  }

  /** Outbound: send a message to a JID (used by the task runner and the report tool). */
  async send(to: string, body: string): Promise<void> {
    const jid = resolveTarget('xmpp', to, this.config.allowedJids[0], 'no allowed_jids configured')
    if (jid) await deliver(this.surface(jid), body)
  }

  private surface(jid: string) {
    return {
      maxLength: MAX_MESSAGE_LENGTH,
      send: (chunk: string) => this.sendMessage(jid, chunk),
    }
  }

  private async handleMessage(stanza: Element): Promise<void> {
    const from = stanza.attrs.from as string | undefined
    const body = stanza.getChildText('body')

    if (!from || !body?.trim()) return

    if (!this.isAllowed(from)) {
      log.debug('xmpp', `Ignoring message from non-allowed JID: ${from}`)
      return
    }

    log.info('xmpp', `Message from ${bareJid(from)}: ${body.slice(0, 100)}...`)

    // Reply to the full JID (the resource that spoke); the conversation is keyed by bare JID.
    await runTurn(
      this.agent,
      {
        channel: 'xmpp',
        target: bareJid(from),
        format: 'plain',
        ...this.surface(from),
        typing: {
          refreshMs: 15_000,
          set: (on) => this.sendChatState(from, on ? 'composing' : 'active'),
        },
      },
      body,
      this.broker,
      { configDrift: this.configDrift, halt: this.halt },
    )
  }

  /** XEP-0085 chat state (composing/active/paused). */
  private async sendChatState(to: string, state: 'composing' | 'active' | 'paused'): Promise<void> {
    if (!this.xmpp || !this.xmlFn || this.xmpp.status !== 'online') return
    const xml = this.xmlFn
    await this.xmpp.send(
      xml('message', { type: 'chat', to }, xml(state, { xmlns: CHAT_STATES_NS })),
    )
  }

  private async sendMessage(to: string, body: string): Promise<void> {
    if (!this.xmpp || !this.xmlFn) return
    const xml = this.xmlFn
    const message = xml('message', { type: 'chat', to }, xml('body', {}, body))
    await this.xmpp.send(message)
  }

  private isAllowed(fullJid: string): boolean {
    const bare = bareJid(fullJid)
    return isAllowedByList(this.config.allowedJids, (entry) => entry === bare)
  }
}

export function createXMPPChannel(
  agent: Operator,
  config: XMPPConfig,
  broker?: ReplyBroker,
): XMPPChannel {
  return new XMPPChannel(agent, config, broker)
}
