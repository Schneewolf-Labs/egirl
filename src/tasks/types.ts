import type { TaskErrorKind } from './error-classify'

export type TaskKind = 'scheduled' | 'oneshot'
/** 'awaiting' = parked on a supervisor reply (report ask went unanswered); resumes on reply. */
export type TaskStatus = 'proposed' | 'active' | 'paused' | 'awaiting' | 'done' | 'failed'
export type TaskNotify = 'always' | 'on_change' | 'on_failure' | 'never'
export type RunStatus = 'running' | 'success' | 'failure' | 'skipped'
export type ProposalStatus = 'pending' | 'approved' | 'rejected'

export interface Task {
  id: string
  name: string
  description: string
  kind: TaskKind
  status: TaskStatus
  prompt: string
  memoryContext: string[] | undefined
  memoryCategory: string | undefined
  intervalMs: number | undefined
  cronExpression: string | undefined
  businessHours: string | undefined
  dependsOn: string | undefined
  persistConversation: boolean
  /** Per-run turn budget. Undefined uses the runner default (10). */
  maxTurns: number | undefined
  /** Run unbounded (caps become a safety net; stops on failure/report/conclusion). */
  unbounded: boolean
  /**
   * Path to a curated state brief (relative to the workspace, or absolute). Its content is
   * pinned into the system prompt every run as settled ground truth — it survives compaction,
   * unlike notes the agent must re-read each run. For long autonomous tasks where re-deriving
   * proven work after a compaction is the failure mode.
   */
  stateFile: string | undefined
  /**
   * Files the run must leave behind (relative to the workspace, or absolute; `~/` allowed).
   * Checked after the run: each must exist, be non-empty and be written during the task. A
   * missing one gets the agent one corrective turn; still missing, the result is marked. A
   * reply saying "written to X" is not evidence that X exists.
   */
  deliverables: string[] | undefined
  nextRunAt: number | undefined
  /**
   * A one-shot's requested time (`at`), kept apart from nextRunAt, which a claim's lease and a
   * delayed retry move: a run or reminder compares the two to say how late it is.
   */
  dueAt: number | undefined
  /** Reminder mode: delivered verbatim to the principal at dueAt, with no model run. */
  remind: string | undefined
  /** Where the task was set, as the principal reads it ("session discord:…", "task \"x\""). */
  origin: string | undefined
  lastRunAt: number | undefined
  runCount: number
  maxRuns: number | undefined
  consecutiveFailures: number
  lastErrorKind: TaskErrorKind | undefined
  notify: TaskNotify
  lastResultHash: string | undefined
  channel: string
  channelTarget: string
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface NewTask {
  name: string
  description: string
  kind: TaskKind
  prompt: string
  memoryContext?: string[]
  memoryCategory?: string
  intervalMs?: number
  cronExpression?: string
  businessHours?: string
  dependsOn?: string
  persistConversation?: boolean
  maxTurns?: number
  unbounded?: boolean
  stateFile?: string
  deliverables?: string[]
  maxRuns?: number
  notify?: TaskNotify
  /** One-shot due time (epoch ms): runs then instead of immediately. */
  dueAt?: number
  remind?: string
  origin?: string
  channel: string
  channelTarget: string
  createdBy: string
}

export interface TaskRun {
  id: string
  taskId: string
  startedAt: number
  completedAt: number | undefined
  status: RunStatus
  result: string | undefined
  error: string | undefined
  errorKind: TaskErrorKind | undefined
  tokensUsed: number
  /** The run's turn cap stopped it (with or without a reply). */
  turnLimitReached?: boolean
}

export interface RunResult {
  status: 'success' | 'failure'
  result?: string
  error?: string
  errorKind?: TaskErrorKind
  tokensUsed?: number
  turnLimitReached?: boolean
}

export interface TaskProposal {
  id: string
  taskId: string
  messageId: string | undefined
  channel: string
  channelTarget: string
  status: ProposalStatus
  rejectedAt: number | undefined
  createdAt: number
}

export interface TaskFilter {
  status?: TaskStatus
  kind?: TaskKind
  channel?: string
}

export interface TaskTransition {
  id: string
  taskId: string
  fromStatus: TaskStatus | 'new'
  toStatus: TaskStatus
  reason: string | undefined
  timestamp: number
}

export interface TasksConfig {
  enabled: boolean
  tickIntervalMs: number
  maxActiveTasks: number
  /** Most one-shot `at` tasks (wake-ups and reminders) pending at once. */
  maxPendingAt: number
  maxConcurrentTasks: number
  taskTimeoutMs: number
  discoveryEnabled: boolean
  discoveryIntervalMs: number
  idleThresholdMs: number
  /** Post-run self-review pass for unbounded tasks (skill/memory updates via a restricted fork). */
  selfReview: boolean
  /** Skip memory and lesson extraction after a clean run that only used read-only tools. */
  skipNoopExtraction: boolean
  /** Offer request_extension to bounded task runs (granted on evidence of progress). */
  extensions: boolean
  /** Most extensions one run can be granted. */
  maxExtensions: number
  /** Total extension per run is capped at task_timeout_ms × this. */
  maxExtensionRatio: number
}
