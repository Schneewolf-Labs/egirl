/**
 * A mailbox request's answer goes back on its Wald thread as the result text alone: the asker is
 * an agent reading a reply, not a chat window, so no card title or "background task" footer.
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OutboundChannel } from '../../src/channels/types'
import { createConversationStore } from '../../src/conversation/store'
import { MAIL_CHANNEL, mailTarget } from '../../src/peers/mailbox-poll'
import { createMailbox } from '../../src/peers/mailbox-setup'
import type { ChatResponse, LLMProvider } from '../../src/providers/types'
import { createTaskRunner } from '../../src/tasks/runner'
import { createTaskStore } from '../../src/tasks/store'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, stubResponse } from '../agent/helpers'

const ANSWER = 'Fixed: working memory updated and the stale entry removed.'

describe('mailbox reply', () => {
  test('sends the task result text only', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-mailbox-reply-'))
    const config = {
      ...makeConfig(workspace),
      peerDiscovery: { enabled: false, selfName: 'kira' },
      mailbox: { enabled: true, registry: 'wald', schedule: '*/2 * * * *' },
    }
    const sent: Array<Record<string, unknown>> = []
    const toolExecutor = createToolExecutor()
    toolExecutor.register({
      definition: { name: 'wald_send_agent_message', description: '', parameters: {} },
      async execute(params) {
        sent.push(params)
        return { success: true, output: JSON.stringify({ message_id: 'm1', thread_id: 't1' }) }
      },
    })
    const provider: LLMProvider = {
      name: 'stub',
      async chat(): Promise<ChatResponse> {
        return stubResponse({ content: ANSWER })
      },
    }
    const store = createTaskStore(join(workspace, 'tasks.db'))
    const outbound = new Map<string, OutboundChannel>()
    const conversations = createConversationStore(join(workspace, 'conversations.db'))
    const runner = createTaskRunner({
      config,
      tasksConfig: config.tasks,
      store,
      toolExecutor,
      localProvider: provider,
      memory: undefined,
      outbound,
      conversationStore: conversations,
    })
    const mailbox = createMailbox({
      config,
      toolExecutor,
      tasks: store,
      runner,
      conversations,
      outbound,
      channel: 'api',
      channelTarget: 'x',
    })
    if (!mailbox) throw new Error('mailbox not created')
    outbound.set(MAIL_CHANNEL, mailbox.outbound)

    // As pollMailbox records a trusted request.
    const task = store.create({
      name: 'mail from juno',
      description: 'fix working memory',
      kind: 'oneshot',
      prompt: 'fix working memory',
      notify: 'always',
      channel: MAIL_CHANNEL,
      channelTarget: mailTarget('juno', 't-42'),
      createdBy: 'wald:juno',
    })
    runner.activateTask(task.id)
    const run = await runner.runNow(task.id)

    expect(run?.result).toBe(ANSWER)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.content).toBe(ANSWER)
    expect(sent[0]?.to_agent).toBe('juno')
    expect(sent[0]?.thread_id).toBe('t-42')
    expect(sent[0]?.role).toBe('response')
  })
})
