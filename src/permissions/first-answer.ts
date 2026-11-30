/**
 * Ask several approvers at once (the console inbox, a chat DM, the terminal) and take the first
 * allow or deny. The moment one answers, the others are withdrawn through the shared signal: the
 * console ask leaves /asks, the chat target stops waiting and is told it was answered elsewhere,
 * the terminal prompt clears. Undefined only when every approver timed out or was unavailable,
 * so `escalation.on_unanswered` applies exactly as with a single approver.
 */

import { log } from '../util/logger'
import type { PermissionApprover } from './supervisor'

export function firstAnswer(...approvers: PermissionApprover[]): PermissionApprover {
  if (approvers.length === 1 && approvers[0]) return approvers[0]
  return (request, reason, outer) =>
    new Promise((resolve) => {
      const withdraw = new AbortController()
      let left = approvers.length
      let isSettled = false
      const finish = (answer: 'allow' | 'deny' | undefined): void => {
        if (isSettled) return
        isSettled = true
        withdraw.abort()
        resolve(answer)
      }
      if (outer?.aborted) return finish(undefined)
      outer?.addEventListener('abort', () => finish(undefined), { once: true })
      if (left === 0) return finish(undefined)
      for (const approver of approvers) {
        Promise.resolve()
          .then(() => approver(request, reason, withdraw.signal))
          .catch((error: unknown) => {
            log.warn('permissions', `A permission approver failed: ${error}`)
            return undefined
          })
          .then((answer) => {
            if (answer) return finish(answer)
            left--
            if (left === 0) finish(undefined)
          })
      }
    })
}
