/**
 * What a push says about a new ask. The payload travels through the browser vendor's push
 * service (encrypted, but it still leaves the instance), so by default it names only the kind
 * of wait, its ids and the instance. `[push] include_text = true` adds the question itself.
 */

import type { ConsoleAsk, ConsoleInbox } from '../report/console-channel'
import type { Task } from '../tasks/types'
import type { PushNotifier, PushPayload } from './index'

/** Long enough to decide from a lock screen, short enough for every platform's limit. */
const BODY_MAX = 180

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > BODY_MAX ? `${flat.slice(0, BODY_MAX - 1)}…` : flat
}

export function askPushPayload(
  ask: ConsoleAsk,
  instance: string,
  includeText: boolean,
): PushPayload {
  const base = { ask_id: ask.id, session_id: ask.sessionId ?? null, instance }
  if (ask.kind === 'permission') {
    const p = ask.permission
    const what = p ? (p.command ?? p.tool ?? p.backend) : undefined
    return {
      ...base,
      kind: 'permission',
      title: `${instance}: approval needed`,
      body:
        includeText && p
          ? clip(`${what}: ${p.reason}`)
          : 'A code agent is waiting for you to allow or deny.',
    }
  }
  return {
    ...base,
    kind: ask.kind,
    title: `${instance} is asking you`,
    body: includeText ? clip(ask.question) : 'An agent is blocked on your answer.',
  }
}

export function taskPushPayload(task: Task, instance: string, includeText: boolean): PushPayload {
  return {
    kind: 'task_input',
    ask_id: `task:${task.id}`,
    session_id: `task:${task.id}`,
    instance,
    title: `${instance}: a task is waiting`,
    body: includeText
      ? clip(`Task "${task.name}" is awaiting input.`)
      : 'A task is parked until you reply.',
  }
}

/** One push per new ask or permission request in the inbox; notices are one-way and stay quiet. */
export function pushNewAsks(
  inbox: ConsoleInbox,
  push: PushNotifier,
  instance: string,
  includeText: boolean,
): void {
  inbox.onAsk((ask) => {
    void push.notify(`${ask.kind} ${ask.id}`, askPushPayload(ask, instance, includeText))
  })
}
