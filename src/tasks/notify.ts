import { sendCardOrText } from '../channels/rich'
import type { OutboundChannel } from '../channels/types'
import { log } from '../util/logger'
import type { Task } from './types'

export function shouldNotifyTask(task: Task, resultHash: string): boolean {
  switch (task.notify) {
    case 'always':
      return true
    case 'never':
      return false
    case 'on_change':
      return task.lastResultHash !== resultHash
    case 'on_failure':
      return false
    default:
      return task.lastResultHash !== resultHash
  }
}

export async function notifyTask(
  outbound: Map<string, OutboundChannel>,
  task: Task,
  message: string,
): Promise<void> {
  const channel = outbound.get(task.channel)
  if (!channel) {
    log.warn('tasks', `No outbound channel "${task.channel}" for task ${task.name}`)
    return
  }
  try {
    await sendCardOrText(channel, task.channelTarget, {
      title: task.name,
      text: message,
      status: 'info',
      footer: 'background task',
    })
  } catch (err) {
    log.error('tasks', `Failed to send notification for ${task.name}: ${err}`)
  }
}

export async function hashTaskResult(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16)
}
