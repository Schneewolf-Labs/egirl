import { runningLoop, runningSessions, subscribeAll } from '../agent/session-events'
import { log } from '../util/logger'
import type { HaltSwitch } from './state'

/**
 * Make a halt stop this process's agent runs. Every run, whoever started it (a chat turn, an API
 * session, a background task, a peer message), announces itself on the session bus, so:
 *
 * - when the switch flips to halted (here, or in another process on the workspace), every run in
 *   flight is interrupted. Its abort signal reaches its tools, so a code agent it launched is
 *   killed with it (src/tools/builtin/code-agent/deadline.ts);
 * - while halted, a run that starts anyway (a request queued before the halt, an entry point no
 *   gate covers) is interrupted as it starts.
 *
 * The task runner aborts its own runs on the same switch (src/tasks/runner.ts) so they are booked
 * as interrupted rather than finished. The gates that keep new work from starting live where the
 * work comes in: the chat spine, the API routes, the task runner's tick, the mailbox poll.
 *
 * Returns a function that stops enforcing.
 */
export function enforceHalt(halt: HaltSwitch): () => void {
  const offChange = halt.onChange((state) => {
    if (!state.halted) return
    const sessions = runningSessions()
    for (const id of sessions) runningLoop(id)?.interrupt()
    if (sessions.length > 0) {
      log.warn('halt', `Interrupted ${sessions.length} running session(s): ${sessions.join(', ')}`)
    }
  })
  const offBus = subscribeAll((sessionId, event) => {
    if (event.t !== 'run_start' || !halt.isHalted()) return
    if (runningLoop(sessionId)?.interrupt()) {
      log.warn('halt', `Interrupted a run that started on ${sessionId} while halted`)
    }
  })
  halt.start()
  return () => {
    offChange()
    offBus()
    halt.stop()
  }
}
