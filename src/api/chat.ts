import { buildLearnPrompt } from '../agent/learn-prompt'
import { subscribe } from '../agent/session-events'
import { formatOperatorMessage } from '../peers/protocol'
import { sseResponse } from '../sse'
import { resumeParkedTask } from '../tasks/resume'
import { errorMessage } from '../util/errors'
import { type ApiContext, err, json, readJson } from './http'

/**
 * Ceiling on a /chat request's `max_turns`. A /chat run holds its session's queue and, on the
 * JSON path, an open HTTP request for its whole length; 100 turns of local inference is already
 * an hour or more. Work that needs longer belongs in a task (POST /tasks, `unbounded`), which
 * has a timeout, a wrap-up warning and checkpointing instead of a client waiting on a socket.
 */
export const CHAT_MAX_TURNS_LIMIT = 100

export async function handleChat(req: Request, ctx: ApiContext): Promise<Response> {
  const { deps, agentFor, enqueueRun } = ctx
  const body = await readJson(req)
  const message = body.message
  if (typeof message !== 'string' || !message.trim()) {
    return err('message required')
  }
  const sessionId = (body.session_id as string | undefined) ?? 'api:default'
  const agent = agentFor(sessionId)
  const skillsDir = deps.config?.tools.skillManage ? deps.config.skills.dirs[0] : undefined
  let toRun =
    skillsDir && (message === '/learn' || message.startsWith('/learn '))
      ? buildLearnPrompt(message.slice('/learn'.length), skillsDir)
      : message
  if (sessionId.startsWith('peer:') || sessionId.startsWith('task:')) {
    toRun = formatOperatorMessage(deps.config?.user?.name, toRun)
  }
  const images = Array.isArray(body.images)
    ? (body.images as unknown[])
        .filter((u): u is string => typeof u === 'string' && u.startsWith('data:image/'))
        .slice(0, 4)
    : undefined
  let maxTurns: number | undefined
  if (body.max_turns !== undefined) {
    if (!Number.isInteger(body.max_turns) || (body.max_turns as number) < 1) {
      return err('max_turns must be a positive integer')
    }
    maxTurns = Math.min(body.max_turns as number, CHAT_MAX_TURNS_LIMIT)
  }
  const runOptions = {
    ...(images?.length && { images }),
    ...(maxTurns !== undefined && { maxTurns }),
  }

  if (body.stream === true) {
    let unsubscribe: (() => void) | undefined
    let send: (frame: unknown) => void = () => {}
    let ended = false
    const { done, position } = enqueueRun(sessionId, () => {
      unsubscribe = subscribe(sessionId, (ev) => {
        if (ev.t === 'run_end' || ev.t === 'error') ended = true
        send(ev)
      })
      return agent.run(toRun, runOptions)
    })
    return sseResponse(async (emit) => {
      send = emit
      if (position > 0) send({ t: 'queued', v: position })
      try {
        const response = await done
        resumeParkedTask(sessionId, deps.taskStore, deps.taskRunner)
        if (!ended) {
          send({
            t: 'run_end',
            v: {
              content: response.content,
              input_tokens: response.usage.input_tokens,
              output_tokens: response.usage.output_tokens,
              turns: response.turns,
              duration_ms: 0,
              aborted: response.aborted ?? false,
              awaiting: response.awaitingInput ?? false,
              ...(response.turnLimitReached && { turn_limit_reached: true }),
            },
          })
        }
      } catch (e) {
        if (!ended) send({ t: 'error', v: errorMessage(e) })
      } finally {
        unsubscribe?.()
      }
    })
  }

  const { done, position } = enqueueRun(sessionId, () => agent.run(toRun, runOptions))
  const response = await done
  resumeParkedTask(sessionId, deps.taskStore, deps.taskRunner)
  return json({
    content: response.content,
    session_id: sessionId,
    provider: response.provider,
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
    turns: response.turns,
    queued_behind: position,
    ...(response.turnLimitReached && { turn_limit_reached: true }),
  })
}
