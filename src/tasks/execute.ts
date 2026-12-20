import { readFileSync } from 'node:fs'
import { AgentLoop } from '../agent/loop'
import type { SessionMutex } from '../agent/session-mutex'
import { isNoReply } from '../agent/turn-limit'
import type { AgentLoopDeps } from '../agent/types'
import type { RuntimeConfig } from '../config'
import type { ConversationStore } from '../conversation'
import type { MemoryManager } from '../memory'
import { extractLessonsFromTask, extractMemories } from '../memory/extractor'
import { retrieveForContext } from '../memory/retrieval'
import type { Operator, OperatorBuilder } from '../operator'
import type { LLMProvider } from '../providers/types'
import { gatherStandup } from '../standup'
import type { ToolExecutor } from '../tools'
import { log } from '../util/logger'
import { resolveUserPath } from '../util/paths'
import { checkDeliverables, deliverableNotice, deliverableNudge } from './deliverables'
import { HEARTBEAT_TASK_NAME, heartbeatPreCheck } from './heartbeat'
import { MAILBOX_TASK_NAME } from './mailbox-task'
import { createRunToolTally, noopRunReason } from './noop-run'
import { runSelfReview } from './self-review'
import type { TaskControls } from './task-controls'
import type { Task, TasksConfig } from './types'

const TASK_SYSTEM_PROMPT = `You are executing a background task. Be concise and focused.`

/** Only where the memory tools exist: with memory off, naming them sends the model after nothing. */
const TASK_MEMORY_PROMPT = `Use memory tools to store any findings worth remembering across runs.
Use memory_recall for temporal context (e.g. "what happened last run").
If you need context from previous runs, use memory_search.`

/** Upper bound on the pinned state brief (~4k tokens). The DONE ledger belongs here; deep
 * history stays in the agent's own notes, read on demand. Truncated head keeps the ledger,
 * which by convention sits at the top of the file. */
const MAX_STATE_BRIEF_CHARS = 16000

/** Turn cap for a task that sets none. Same reasoning as the run cap, with fewer samples. */
const DEFAULT_TASK_MAX_TURNS = 30

/** Turn budget for the one corrective turn after a deliverable check fails. */
const DELIVERABLE_FIX_TURNS = 8

/** How one execution is run: its abort signal, moving deadline, and per-run tools. */
export interface ExecutionPlan {
  signal: AbortSignal
  /** Current hard deadline (ms epoch); read each turn because an extension moves it. */
  deadline: () => number
  wrapupMarginMs: number
  /** request_extension / end_task, for bounded runs. */
  extraTools?: TaskControls['tools']
  /**
   * Set when this run continues a bounded run stopped at its time or turn limit: the message
   * that opens it, after the stopped run's transcript.
   */
  resume?: string
  /** Set when a one-shot set for a time starts late: put before the prompt, so the agent knows. */
  lateNote?: string
  /** Whether the agent declared its own outcome with end_task (then nothing is second-guessed). */
  ended?: () => boolean
}

/** What one execution produced, as the runner needs it to book the run. */
export interface ExecutionOutcome {
  content: string
  awaitingInput: boolean
  /** The agent run ended because its signal was aborted, not because it finished. */
  aborted?: boolean
  tokensUsed?: number
  /** The run's turn cap stopped it. */
  turnLimitReached?: boolean
  /** It stopped there before writing a reply: `content` is only the stand-in. */
  noReply?: boolean
  turns?: number
}

export interface TaskExecuteDeps {
  config: RuntimeConfig
  tasksConfig: TasksConfig
  toolExecutor: ToolExecutor
  localProvider: LLMProvider
  auxProvider?: LLMProvider
  memory: MemoryManager | undefined
  conversationStore?: ConversationStore
  sessionMutex?: SessionMutex
  pollMailbox?: () => Promise<string>
  buildOperator?: OperatorBuilder
}

/**
 * Frame a state-file's content as a pinned, settled-ground-truth block for the system prompt.
 * Empty content yields undefined (nothing to pin). Over-long content is truncated head-first so
 * the DONE ledger — by convention at the top of the file — is what survives. Pure for testing.
 */
export function formatStateBrief(content: string, sourcePath: string): string | undefined {
  const trimmed = content.trim()
  if (!trimmed) return undefined
  const body =
    trimmed.length > MAX_STATE_BRIEF_CHARS
      ? `${trimmed.slice(0, MAX_STATE_BRIEF_CHARS)}\n\n[state brief truncated — full file at ${sourcePath}]`
      : trimmed
  return [
    '[Pinned task state — settled ground truth, reloaded every run so it survives context',
    'compaction. Treat everything below as already PROVEN unless you find direct evidence',
    'otherwise; do NOT re-derive or re-verify work recorded here as done. Build forward from',
    'it. Deep history lives in your notes, not here.]',
    '',
    body,
  ].join('\n')
}

export async function executeTaskBody(
  deps: TaskExecuteDeps,
  task: Task,
  plan: ExecutionPlan,
): Promise<ExecutionOutcome> {
  if (task.name === MAILBOX_TASK_NAME) {
    const content = deps.pollMailbox
      ? await deps.pollMailbox()
      : 'Mailbox is not configured in this process'
    return { content, awaitingInput: false }
  }

  if (task.name === HEARTBEAT_TASK_NAME) {
    const prompt = await heartbeatPreCheck(deps.config.workspace.path)
    if (!prompt) {
      return { content: 'No unchecked items in HEARTBEAT.md', awaitingInput: false }
    }
    return executePrompt(deps, { ...task, prompt }, plan)
  }

  return executePrompt(deps, task, plan)
}

function loadStateBrief(task: Task, cwd: string): string | undefined {
  if (!task.stateFile) return undefined
  const path = resolveUserPath(task.stateFile, cwd)
  let content: string
  try {
    content = readFileSync(path, 'utf8').trim()
  } catch (err) {
    log.warn('tasks', `state_file ${task.stateFile} not readable, running without pin: ${err}`)
    return undefined
  }
  return formatStateBrief(content, task.stateFile)
}

/**
 * Where a task run's conversation is kept. A bounded run always persists when a store exists,
 * so a run that hits its time limit can be continued instead of redone; without
 * persist_conversation, a fresh run first clears the previous run's transcript so it still
 * starts clean. Unbounded runs keep their own setting.
 */
function taskConversationStore(
  store: ConversationStore | undefined,
  task: Task,
  sessionId: string,
  plan: ExecutionPlan,
): ConversationStore | undefined {
  if (!store) return undefined
  if (task.persistConversation) return store
  if (task.unbounded) return undefined
  if (plan.resume === undefined) store.deleteSession(sessionId)
  return store
}

async function executePrompt(
  deps: TaskExecuteDeps,
  task: Task,
  plan: ExecutionPlan,
): Promise<ExecutionOutcome> {
  const cwd = deps.config.workspace.path
  const startedAt = Date.now()
  const standup = await gatherStandup(cwd)

  const contextParts: string[] = []
  if (standup) contextParts.push(standup)

  const pinnedState = loadStateBrief(task, cwd)
  if (pinnedState) contextParts.push(pinnedState)

  if (task.unbounded && deps.toolExecutor.getDefinitions().some((d) => d.name === 'report')) {
    contextParts.push(
      '[This is an unbounded run. If you become blocked on a decision you cannot make yourself, use report (mode=ask) instead of guessing. If your goal is exhausted, report what you accomplished (mode=ask for direction, or mode=notify then end the run). Being blocked is a signal to report, not a failure.]',
    )
  }

  if (deps.memory && task.memoryContext) {
    for (const key of task.memoryContext) {
      const entry = deps.memory.get(key)
      if (entry) {
        contextParts.push(`[Memory: ${key}] ${entry.value}`)
      }
    }
  }

  if (deps.memory) {
    const retrievalConfig = {
      scoreThreshold: deps.config.memory?.scoreThreshold ?? 0.35,
      minMatchQuality: deps.config.memory?.minMatchQuality ?? 0.25,
      maxResults: deps.config.memory?.maxResults ?? 5,
      maxTokensBudget: deps.config.memory?.maxTokensBudget ?? 2000,
    }
    const recalled = await retrieveForContext(task.prompt, deps.memory, retrievalConfig)
    if (recalled) contextParts.push(recalled)
  }

  const sessionId = `task:${task.id}`
  const loopDeps: AgentLoopDeps = {
    config: deps.config,
    toolExecutor: deps.toolExecutor,
    localProvider: deps.localProvider,
    auxProvider: deps.auxProvider,
    sessionId,
    memory: deps.memory,
    conversationStore: taskConversationStore(deps.conversationStore, task, sessionId, plan),
    additionalContext: `${TASK_SYSTEM_PROMPT}${deps.config.memory?.enabled === false ? '' : `\n${TASK_MEMORY_PROMPT}`}\n\nTask: ${task.description}\n\n${contextParts.join('\n\n')}`,
    sessionMutex: deps.sessionMutex,
  }

  const isFresh = !task.persistConversation && (task.unbounded || plan.resume === undefined)
  const agent = deps.buildOperator?.({ ...loopDeps, isFresh }) ?? new AgentLoop(loopDeps)
  const message =
    plan.resume ?? (plan.lateNote ? `${plan.lateNote}\n\n${task.prompt}` : task.prompt)
  if (plan.resume !== undefined) {
    log.info('tasks', `Task ${task.name}: resuming the run that stopped at its limit`)
  }
  const toolTally = createRunToolTally()
  const response = await agent.run(message, {
    maxTurns: task.maxTurns ?? DEFAULT_TASK_MAX_TURNS,
    events: toolTally.events,
    unbounded: task.unbounded,
    ...(task.unbounded && { contextRollover: true }),
    signal: plan.signal,
    deadline: plan.deadline,
    ...(plan.resume !== undefined && { isHarnessTurn: true }),
    wrapupMarginMs: plan.wrapupMarginMs,
    ...(plan.extraTools && { extraTools: plan.extraTools }),
  })

  const skipReason = deps.tasksConfig.skipNoopExtraction
    ? noopRunReason(response, toolTally.tally)
    : undefined
  if (deps.memory && skipReason) {
    log.debug('tasks', `Task ${task.name}: skipping memory and lesson extraction (${skipReason})`)
  } else if (deps.memory) {
    const storeMemory = deps.memory
    const taskId = task.id
    const taskName = task.name

    extractMemories(
      [
        { role: 'user', content: task.prompt },
        { role: 'assistant', content: response.content },
      ],
      deps.localProvider,
      { minMessages: 1, maxExtractions: 3 },
    )
      .then(async (extractions) => {
        for (const ext of extractions) {
          await storeMemory.set(`auto/task/${taskName}/${ext.key}`, ext.value, {
            category: ext.category,
            source: 'auto',
            sessionId: `task:${taskId}`,
          })
        }
      })
      .catch((err) => log.warn('tasks', `Auto-extraction failed for task ${taskId}: ${err}`))

    extractLessonsFromTask(taskName, task.prompt, response.content, false, deps.localProvider)
      .then(async (lessons) => {
        for (const lesson of lessons) {
          await storeMemory.set(`lesson/task/${taskName}/${lesson.key}`, lesson.value, {
            category: 'lesson',
            source: 'auto',
            sessionId: `task:${taskId}`,
          })
        }
        if (lessons.length > 0) {
          log.info('tasks', `Stored ${lessons.length} lesson(s) from task ${taskName}`)
        }
      })
      .catch((err) => log.warn('tasks', `Lesson extraction failed for task ${taskId}: ${err}`))
  }

  if (task.unbounded && deps.tasksConfig.selfReview) {
    runSelfReview(task.id, task.name, agent.getContext().messages, {
      config: deps.config,
      provider: deps.localProvider,
      memory: deps.memory,
      ...(deps.buildOperator && { buildOperator: deps.buildOperator }),
    }).catch((err) => log.warn('tasks', `Self-review failed for ${task.name}: ${err}`))
  }

  const outcome: ExecutionOutcome = {
    content: response.content,
    awaitingInput: response.awaitingInput === true,
    aborted: response.aborted === true,
    tokensUsed: response.usage.input_tokens + response.usage.output_tokens,
    turns: response.turns,
    ...(response.turnLimitReached && {
      turnLimitReached: true,
      noReply: isNoReply(response.content),
    }),
  }
  // A run stopped at its turn cap is checked like any other: a truncated run is the likeliest
  // to have left a deliverable unwritten.
  if (task.deliverables?.length && !outcome.aborted && !outcome.awaitingInput && !plan.ended?.()) {
    await enforceDeliverables(deps.config.workspace.path, task, agent, plan, outcome, startedAt)
  }
  return outcome
}

/**
 * Check the task's declared deliverables on disk; on a miss, give the agent one corrective
 * turn on the same conversation and check again. Mutates `outcome`.
 */
async function enforceDeliverables(
  cwd: string,
  task: Task,
  agent: Operator,
  plan: ExecutionPlan,
  outcome: ExecutionOutcome,
  startedAt: number,
): Promise<void> {
  const paths = task.deliverables ?? []
  const since = plan.resume !== undefined ? task.createdAt : startedAt
  let issues = checkDeliverables(paths, cwd, since)
  if (issues.length === 0) return

  log.warn(
    'tasks',
    `Task ${task.name}: deliverable check failed (${issues.map((i) => `${i.path}: ${i.problem}`).join(', ')}); corrective turn`,
  )
  const fix = await agent.run(deliverableNudge(issues), {
    maxTurns: DELIVERABLE_FIX_TURNS,
    isHarnessTurn: true,
    signal: plan.signal,
    deadline: plan.deadline,
    wrapupMarginMs: plan.wrapupMarginMs,
    ...(plan.extraTools && { extraTools: plan.extraTools }),
  })
  outcome.tokensUsed = (outcome.tokensUsed ?? 0) + fix.usage.input_tokens + fix.usage.output_tokens
  if (fix.aborted) outcome.aborted = true
  if (fix.awaitingInput) outcome.awaitingInput = true
  // The corrective turn's own reply is the run's reply when the run itself stopped before one.
  if (outcome.noReply && !isNoReply(fix.content)) outcome.noReply = false

  const missingBefore = issues.map((i) => i.path).join(', ')
  issues = checkDeliverables(paths, cwd, since)
  if (issues.length === 0) {
    log.info('tasks', `Task ${task.name}: deliverables written on the corrective turn`)
    outcome.content = `${outcome.content}\n\n[Deliverable check: ${missingBefore} missing after the run; written on a corrective turn]\n${fix.content}`
    return
  }
  log.warn('tasks', `Task ${task.name}: deliverables still missing after the corrective turn`)
  outcome.content = `${deliverableNotice(issues)}\n\n${outcome.content}\n\n[Corrective turn reply]\n${fix.content}`
}
