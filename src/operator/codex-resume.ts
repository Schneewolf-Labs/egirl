import { setTimeout as delay } from 'timers/promises'
import type { CodexConnection, RpcObject } from '../tools/builtin/code-agent/codex-rpc'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { isActiveWriterConflict } from './codex-protocol'

/** Give a writer that is shutting down a brief chance to release the thread. */
const RESUME_DELAYS_MS = [250, 500]

/**
 * An idle app-server can hold a thread's writer indefinitely. If it stays locked, fork its
 * persisted history (including dynamic tools) so this conversation can continue independently.
 * Only resume is retried: no user turn has started, so no model or tool work is replayed.
 */
export async function resumeCodexThread(
  connection: CodexConnection,
  params: RpcObject,
  signal: AbortSignal,
): Promise<RpcObject> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      return await connection.request('thread/resume', params)
    } catch (error) {
      if (signal.aborted || !isActiveWriterConflict(errorMessage(error))) throw error
      const waitMs = RESUME_DELAYS_MS[attempt]
      if (waitMs === undefined) break
      await delay(waitMs, undefined, { signal })
    }
  }

  signal.throwIfAborted()
  log.warn(
    'operator',
    `Codex thread ${params.threadId} still has an active writer; continuing on a fork of its history`,
  )
  // Keep the same instructions, model and tool isolation; the new id is persisted by onThread
  // only after this succeeds. A failed fork leaves the original session mapping intact.
  return connection.request('thread/fork', { ...params, ephemeral: false })
}
