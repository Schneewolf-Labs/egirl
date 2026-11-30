import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OutboundChannel } from '../../src/channels/types'
import type { RuntimeConfig } from '../../src/config'
import { resolveEscalationTo } from '../../src/config/escalation'
import {
  channelApprover,
  escalationChannelApprover,
  parsePermissionReply,
} from '../../src/permissions/channel-approver'
import { consoleApprover } from '../../src/permissions/console-approver'
import { firstAnswer } from '../../src/permissions/first-answer'
import type { PermissionApprover, PermissionRequest } from '../../src/permissions/supervisor'
import { type TerminalPrompt, terminalApprover } from '../../src/permissions/terminal-approver'
import { ReplyBroker } from '../../src/report/broker'
import { ConsoleInbox } from '../../src/report/console-channel'

const request: PermissionRequest = {
  backend: 'claude',
  kind: 'permission',
  originalTask: 'ship it',
  workingDir: '/repo',
  promptText: 'Bash',
  toolName: 'Bash',
  toolInput: { command: 'git push --force' },
}

/** A chat channel that records sends and can answer through the broker as the human would. */
function fakeChannel(onSend?: (text: string) => void): OutboundChannel & { sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    async send(_target, text) {
      sent.push(text)
      onSend?.(text)
    },
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5))

function approverOn(
  channel: OutboundChannel,
  broker: ReplyBroker,
  timeoutMs = 5000,
): PermissionApprover {
  return channelApprover({
    selfName: 'kira',
    channelName: 'discord',
    target: 'dm-1',
    channel,
    broker,
    timeoutMs,
  })
}

describe('parsePermissionReply', () => {
  test('yes words allow, no words deny, case and whitespace aside', () => {
    for (const word of ['yes', 'Y', ' allow ', 'APPROVE', 'ok', 'yes.']) {
      expect(parsePermissionReply(word)).toBe('allow')
    }
    for (const word of ['no', 'N', 'deny', ' Reject ']) {
      expect(parsePermissionReply(word)).toBe('deny')
    }
  })

  test('anything else is unclear', () => {
    for (const word of ['', 'sure why not', 'yes but not on main', 'maybe']) {
      expect(parsePermissionReply(word)).toBe('unclear')
    }
  })
})

describe('channelApprover', () => {
  test('asks with the command and directory, allows on yes and acks', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel()
    const answer = approverOn(channel, broker)(request, 'matched policy.ask_user: git push')
    await tick()
    expect(channel.sent[0]).toContain('kira: claude code agent wants to run `git push --force`')
    expect(channel.sent[0]).toContain('/repo')
    expect(channel.sent[0]).toContain('Reason: matched policy.ask_user: git push')
    expect(channel.sent[0]).toContain('Reply yes to allow or no to deny (expires in 5s)')
    expect(broker.tryDeliver('discord', 'dm-1', 'Yes')).toBe(true)
    expect(await answer).toBe('allow')
    expect(channel.sent.at(-1)).toBe('Allowed.')
  })

  test('no denies', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel()
    const answer = approverOn(channel, broker)(request, 'gated')
    await tick()
    broker.tryDeliver('discord', 'dm-1', 'no')
    expect(await answer).toBe('deny')
    expect(channel.sent.at(-1)).toBe('Denied.')
  })

  test('garbage fails closed and says so', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel()
    const answer = approverOn(channel, broker)(request, 'gated')
    await tick()
    broker.tryDeliver('discord', 'dm-1', 'hmm let me think')
    expect(await answer).toBe('deny')
    expect(channel.sent.at(-1)).toContain('taken as no')
  })

  test('timeout is no answer, with a note', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel()
    expect(await approverOn(channel, broker, 20)(request, 'gated')).toBeUndefined()
    expect(channel.sent.at(-1)).toBe('Expired, treated as no answer.')
    expect(broker.hasPending('discord', 'dm-1')).toBe(false)
  })

  test('parks before sending: a reply that lands during the send is not lost', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel(() => {
      if (channel.sent.length === 1) broker.tryDeliver('discord', 'dm-1', 'y')
    })
    expect(await approverOn(channel, broker)(request, 'gated')).toBe('allow')
  })

  test('a failed send withdraws the parked ask', async () => {
    const broker = new ReplyBroker()
    const channel: OutboundChannel = {
      send: async () => {
        throw new Error('offline')
      },
    }
    expect(await approverOn(channel, broker)(request, 'gated')).toBeUndefined()
    expect(broker.hasPending('discord', 'dm-1')).toBe(false)
  })

  test('works across processes through the shared asks.db', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'egirl-perm-')), 'asks.db')
    const api = new ReplyBroker({ dbPath, pollMs: 10 })
    const serve = new ReplyBroker({ dbPath, pollMs: 10 })
    const channel = fakeChannel()
    const answer = approverOn(channel, api)(request, 'gated')
    await tick()
    expect(serve.tryDeliver('discord', 'dm-1', 'approve')).toBe(true)
    expect(await answer).toBe('allow')
  })
})

describe('firstAnswer', () => {
  test('first answer wins and the others are withdrawn', async () => {
    const broker = new ReplyBroker()
    const channel = fakeChannel()
    const inbox = new ConsoleInbox('kira')
    const answer = firstAnswer(consoleApprover(inbox, 5000), approverOn(channel, broker))(
      request,
      'gated',
    )
    await tick()
    const ask = inbox.list().find((a) => a.kind === 'permission')
    expect(ask).toBeDefined()
    expect(broker.hasPending('discord', 'dm-1')).toBe(true)
    inbox.answerPermission(ask?.id ?? '', 'deny')
    expect(await answer).toBe('deny')
    await tick()
    expect(broker.hasPending('discord', 'dm-1')).toBe(false)
    expect(channel.sent.at(-1)).toBe('Answered elsewhere.')
  })

  test('a chat answer takes the console ask out of /asks', async () => {
    const broker = new ReplyBroker()
    const inbox = new ConsoleInbox('kira')
    const answer = firstAnswer(consoleApprover(inbox, 5000), approverOn(fakeChannel(), broker))(
      request,
      'gated',
    )
    await tick()
    broker.tryDeliver('discord', 'dm-1', 'yes')
    expect(await answer).toBe('allow')
    expect(inbox.list().some((a) => a.kind === 'permission')).toBe(false)
  })

  test('one approver with nothing to say does not stop another answering', async () => {
    const silent: PermissionApprover = async () => undefined
    const later: PermissionApprover = () => new Promise((r) => setTimeout(() => r('allow'), 10))
    expect(await firstAnswer(silent, later)(request, 'gated')).toBe('allow')
  })

  test('undefined when every approver comes back empty, or one throws', async () => {
    const silent: PermissionApprover = async () => undefined
    const broken: PermissionApprover = () => {
      throw new Error('boom')
    }
    expect(await firstAnswer(silent, broken)(request, 'gated')).toBeUndefined()
    expect(await firstAnswer()(request, 'gated')).toBeUndefined()
  })
})

describe('terminalApprover', () => {
  function fakeTerminal(reply: (signal: AbortSignal) => Promise<string | undefined>) {
    const notices: string[] = []
    const terminal: TerminalPrompt = {
      prompt: (_context, _question, signal) => reply(signal),
      notice: (text) => notices.push(text),
    }
    return { terminal, notices }
  }

  test('y allows, Enter alone denies', async () => {
    const yes = fakeTerminal(async () => 'y')
    expect(await terminalApprover(yes.terminal, 5000)(request, 'gated')).toBe('allow')
    expect(yes.notices).toEqual(['Allowed.'])
    const enter = fakeTerminal(async () => '')
    expect(await terminalApprover(enter.terminal, 5000)(request, 'gated')).toBe('deny')
  })

  test('times out to undefined and is withdrawn when chat answers first', async () => {
    const waitForAbort = (signal: AbortSignal): Promise<string | undefined> =>
      new Promise((r) => signal.addEventListener('abort', () => r(undefined)))
    const idle = fakeTerminal(waitForAbort)
    expect(await terminalApprover(idle.terminal, 20)(request, 'gated')).toBeUndefined()
    expect(idle.notices).toEqual(['Expired, treated as no answer.'])

    const raced = fakeTerminal(waitForAbort)
    const chat: PermissionApprover = async () => 'deny'
    expect(await firstAnswer(terminalApprover(raced.terminal, 5000), chat)(request, 'g')).toBe(
      'deny',
    )
    expect(raced.notices).toEqual(['Answered elsewhere.'])
  })
})

describe('escalation target', () => {
  test('explicit chat target wins; default is a chat report.to', () => {
    expect(resolveEscalationTo('xmpp:me@example.com', 'discord:1')).toBe('xmpp:me@example.com')
    expect(resolveEscalationTo(undefined, 'discord:123')).toBe('discord:123')
    expect(resolveEscalationTo(undefined, undefined)).toBeUndefined()
  })

  test('a peer is never the target, explicit or by default', () => {
    expect(resolveEscalationTo('peer:hermes', undefined)).toBeUndefined()
    expect(resolveEscalationTo(undefined, 'peer:hermes')).toBeUndefined()
    expect(resolveEscalationTo('peer:hermes', 'peer:hermes')).toBeUndefined()
    expect(resolveEscalationTo('nonsense', undefined)).toBeUndefined()
  })

  test('the console report.to is no default: the api asks the console anyway', () => {
    expect(resolveEscalationTo(undefined, 'console:inbox')).toBeUndefined()
  })
})

describe('escalationChannelApprover (serve wiring)', () => {
  const config = (to?: string) =>
    ({
      source: { instance: 'kira' },
      permissionSupervisor: { escalation: { timeoutMs: 1000, onUnanswered: 'continue', to } },
    }) as unknown as Pick<RuntimeConfig, 'permissionSupervisor' | 'source'>

  test('an approver when the target channel is connected', () => {
    const outbound = new Map<string, OutboundChannel>([['discord', fakeChannel()]])
    expect(
      escalationChannelApprover(config('discord:dm-1'), outbound, new ReplyBroker()),
    ).toBeFunction()
  })

  test('none without a target, for the console, or for a channel not connected here', () => {
    const outbound = new Map<string, OutboundChannel>([['discord', fakeChannel()]])
    const broker = new ReplyBroker()
    expect(escalationChannelApprover(config(), outbound, broker)).toBeUndefined()
    expect(escalationChannelApprover(config('console:x'), outbound, broker)).toBeUndefined()
    expect(escalationChannelApprover(config('telegram:1'), outbound, broker)).toBeUndefined()
  })
})
