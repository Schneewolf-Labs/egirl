/**
 * GET /asks: every place this instance waits for a human, as one list.
 *
 * Three kinds of wait exist, and each lives where it already lived: a `report` ask and a
 * code agent's escalated permission request in the console inbox, an awaiting-input task in
 * the task store. This only reads them into one shape; answering goes back to the owner.
 */

import type { ChatMessage } from '../providers/types'
import type { Task } from '../tasks/types'
import type { ConsoleAsk, PermissionAnswer } from './console-channel'

type JSONValue = string | number | boolean | null | JSONValue[] | { [k: string]: JSONValue }

/** The id prefix of a task_input ask; the rest is the task id. */
export const TASK_ASK_PREFIX = 'task:'

export interface AskEntry {
  id: string
  askedAt: number
  json: { [k: string]: JSONValue }
}

function toJsonValue(value: unknown): JSONValue {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value)) as JSONValue
  } catch {
    return String(value)
  }
}

export function consoleAskEntry(ask: ConsoleAsk, instance: string): AskEntry {
  const p = ask.permission
  return {
    id: ask.id,
    askedAt: ask.askedAt,
    json: {
      // The original five, unchanged: Stage reads them.
      id: ask.id,
      from: ask.from,
      question: ask.question,
      asked_at: ask.askedAt,
      kind: ask.kind,
      instance,
      session_id: ask.sessionId ?? null,
      asker: p ? `code_agent:${p.backend}` : 'report',
      ...(p && {
        answers: ['allow', 'deny'],
        permission: {
          backend: p.backend,
          tool: p.tool ?? null,
          command: p.command ?? null,
          input: toJsonValue(p.input),
          reason: p.reason,
          supervisor_reason: p.supervisorReason,
          working_dir: p.workingDir,
        },
      }),
    },
  }
}

/** What a parked task last said: its question, as the console shows it. */
function lastQuestion(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'assistant' || typeof m.content !== 'string') continue
    const text = m.content.replace(/<tool_call>[\s\S]*/, '').trim()
    if (text) return text
  }
  return ''
}

export function taskAskEntry(
  task: Task,
  instance: string,
  messages: ChatMessage[] | undefined,
): AskEntry {
  const id = `${TASK_ASK_PREFIX}${task.id}`
  const question = (messages && lastQuestion(messages)) || `Task "${task.name}" is awaiting input.`
  return {
    id,
    askedAt: task.updatedAt,
    json: {
      id,
      from: instance,
      question,
      asked_at: task.updatedAt,
      kind: 'task_input',
      instance,
      session_id: id,
      asker: `task:${task.name}`,
      task: { id: task.id, name: task.name },
    },
  }
}

/** A permission reply: allow or deny, with the words a person types for them. */
export function parsePermissionReply(reply: string): PermissionAnswer | undefined {
  const word = reply.trim().toLowerCase()
  if (['allow', 'yes', 'approve'].includes(word)) return 'allow'
  if (['deny', 'no', 'reject'].includes(word)) return 'deny'
  return undefined
}
