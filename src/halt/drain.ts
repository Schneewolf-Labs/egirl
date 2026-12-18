import type { Database } from 'bun:sqlite'
import { log } from '../util/logger'

/**
 * Drain: "restart when idle", for updating an instance without guessing when it is idle.
 *
 * Draining starts nothing new (the halt's gates) but lets what is running finish, and each
 * supervised process (`serve`, `api`) exits 0 once it is idle, for its supervisor to restart it
 * on the new code (src/halt/drain-exit.ts). It lives beside the halt in the workspace's halt.db,
 * so a drain asked of one process reaches every process on the workspace.
 *
 * The respawned process must not drain again. A drain is a request at a point in time, so it
 * applies to a process only when the process started at or before `requested_at`: one started
 * after it, the respawn, ignores it with no coordination. The row itself is closed once every
 * process it applied to is gone: each supervised process registers (id, pid, started_at) in
 * `drain_processes`, and the first look that finds none of the drain's processes still alive
 * marks it `restarted`. A dead pid is pruned, so a crash cannot hold a drain open; the deadline
 * closes it regardless (`timed_out`), and every process it applied to resumes then. A new
 * request is a new `generation` with its own time and deadline.
 *
 * Only registered processes drain: the terminal (`egirl cli`) has nobody to restart it.
 */

export type DrainOutcome = 'restarted' | 'cancelled' | 'timed_out'

export interface DrainState {
  /** A drain is in force: requested, not ended, its deadline not passed. */
  active: boolean
  /** Counts requests on this workspace; 0 when none was ever made. */
  generation: number
  /** When it was requested (epoch ms); 0 when never. */
  requestedAt: number
  /** When it gives up if the processes never get idle (epoch ms). */
  deadline: number
  by: string
  reason?: string
  /** How it ended, once it has. */
  outcome?: DrainOutcome
  endedAt?: number
  /** This process is draining: a supervised process that started before the request. */
  here: boolean
  /** Pids of the supervised processes it still waits on: alive, started before the request. */
  waitingOn: number[]
}

export interface DrainRequest {
  by: string
  reason?: string
  timeoutMs?: number
}

export const DEFAULT_DRAIN_TIMEOUT_MS = 60 * 60 * 1000

interface DrainRow {
  generation: number
  requested_at: number
  deadline: number
  by: string
  reason: string | null
  outcome: DrainOutcome | null
  ended_at: number | null
}

interface ProcessRow {
  id: string
  pid: number
  started_at: number
}

/** Whether a pid on this machine is alive. EPERM is alive: someone else's process. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface DrainSwitchOptions {
  /** When this process started; a drain requested before it does not apply to it. */
  startedAt?: number
  pid?: number
  isAlive?: (pid: number) => boolean
}

export class DrainSwitch {
  private row?: DrainRow
  private processes = new Map<string, ProcessRow>()
  private readonly self: ProcessRow
  private registered = false
  /** This process is on its way out for a restart: it starts nothing, whatever the row says. */
  private leaving = false
  private readonly isAlive: (pid: number) => boolean

  constructor(
    private db: Database | undefined,
    options: DrainSwitchOptions = {},
  ) {
    this.self = {
      id: crypto.randomUUID(),
      pid: options.pid ?? process.pid,
      started_at: options.startedAt ?? Date.now(),
    }
    this.isAlive = options.isAlive ?? pidAlive
    db?.run(`CREATE TABLE IF NOT EXISTS drain_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL,
      requested_at INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      by TEXT NOT NULL,
      reason TEXT,
      outcome TEXT,
      ended_at INTEGER
    )`)
    db?.run(`CREATE TABLE IF NOT EXISTS drain_processes (
      id TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      started_at INTEGER NOT NULL
    )`)
  }

  /** This process is supervised and exits when a drain finds it idle (exitWhenDrained). */
  register(): void {
    if (this.registered) return
    this.registered = true
    const { id, pid, started_at } = this.self
    if (!this.db) this.processes.set(id, this.self)
    else
      this.db.run('INSERT OR REPLACE INTO drain_processes VALUES (?, ?, ?)', [id, pid, started_at])
  }

  unregister(): void {
    if (!this.registered) return
    this.registered = false
    if (!this.db) this.processes.delete(this.self.id)
    else this.db.run('DELETE FROM drain_processes WHERE id = ?', [this.self.id])
  }

  /**
   * This process is exiting for the restart: take it off the list the drain waits on, and keep
   * its gates shut through the shutdown, which is async and must not start anything.
   */
  leave(): void {
    this.leaving = true
    this.unregister()
  }

  /** Whether this process is draining now: the gates' check, cheap enough for every message. */
  isDraining(): boolean {
    return this.appliesHere(this.read())
  }

  state(): DrainState {
    const row = this.read()
    if (!row)
      return {
        active: false,
        generation: 0,
        requestedAt: 0,
        deadline: 0,
        by: '',
        here: false,
        waitingOn: [],
      }
    const active = isActive(row)
    return {
      active,
      generation: row.generation,
      requestedAt: row.requested_at,
      deadline: row.deadline,
      by: row.by,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.outcome ? { outcome: row.outcome } : {}),
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
      here: this.appliesHere(row),
      waitingOn: active ? this.oldProcesses(row).map((p) => p.pid) : [],
    }
  }

  request(change: DrainRequest): DrainState {
    const now = Date.now()
    const reason = change.reason?.trim() || undefined
    const row: DrainRow = {
      generation: (this.read()?.generation ?? 0) + 1,
      requested_at: now,
      deadline: now + (change.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS),
      by: change.by,
      reason: reason ?? null,
      outcome: null,
      ended_at: null,
    }
    log.warn(
      'drain',
      `DRAIN ${row.generation} requested by ${change.by}${reason ? `: ${reason}` : ''}`,
    )
    this.write(row)
    return this.state()
  }

  cancel(by: string): DrainState {
    const row = this.read()
    if (row && isActive(row)) {
      log.warn('drain', `DRAIN ${row.generation} cancelled by ${by}`)
      this.end(row, 'cancelled')
    }
    return this.state()
  }

  /**
   * Close an open drain that is over: past its deadline, or every process it applied to gone.
   * Returns how it ended when this call ended it.
   */
  settle(): DrainOutcome | undefined {
    const row = this.read()
    if (!row || row.outcome) return undefined
    this.pruneDead()
    if (Date.now() > row.deadline) return this.end(row, 'timed_out')
    if (this.oldProcesses(row).length > 0) return undefined
    log.info('drain', `DRAIN ${row.generation} done: every process it applied to has restarted`)
    return this.end(row, 'restarted')
  }

  close(): void {
    this.unregister()
    this.db = undefined
  }

  private appliesHere(row: DrainRow | undefined): boolean {
    if (this.leaving) return true
    return !!row && this.registered && isActive(row) && this.self.started_at <= row.requested_at
  }

  private oldProcesses(row: DrainRow): ProcessRow[] {
    return this.listProcesses().filter(
      (p) => p.started_at <= row.requested_at && (p.id === this.self.id || this.isAlive(p.pid)),
    )
  }

  private listProcesses(): ProcessRow[] {
    if (!this.db) return [...this.processes.values()]
    return this.db.query('SELECT id, pid, started_at FROM drain_processes').all() as ProcessRow[]
  }

  private pruneDead(): void {
    for (const p of this.listProcesses()) {
      if (p.id === this.self.id || this.isAlive(p.pid)) continue
      if (!this.db) this.processes.delete(p.id)
      else this.db.run('DELETE FROM drain_processes WHERE id = ?', [p.id])
    }
  }

  private read(): DrainRow | undefined {
    if (!this.db) return this.row
    try {
      return (
        (this.db.query('SELECT * FROM drain_state WHERE id = 1').get() as DrainRow | null) ??
        undefined
      )
    } catch (error) {
      // Unreadable: not draining. A drain is a convenience; failing open keeps the instance up.
      log.error('drain', `Could not read the drain state: ${error}`)
      return undefined
    }
  }

  private write(row: DrainRow): void {
    if (!this.db) {
      this.row = row
      return
    }
    this.db.run(
      `INSERT OR REPLACE INTO drain_state
         (id, generation, requested_at, deadline, by, reason, outcome, ended_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.generation,
        row.requested_at,
        row.deadline,
        row.by,
        row.reason,
        row.outcome,
        row.ended_at,
      ],
    )
  }

  /** End this generation, once: a concurrent end from another process leaves it as it was. */
  private end(row: DrainRow, outcome: DrainOutcome): DrainOutcome | undefined {
    const now = Date.now()
    if (!this.db) {
      if (this.row?.generation !== row.generation || this.row.outcome) return undefined
      this.row = { ...this.row, outcome, ended_at: now }
      return outcome
    }
    const changed = this.db.run(
      'UPDATE drain_state SET outcome = ?, ended_at = ? WHERE id = 1 AND generation = ? AND outcome IS NULL',
      [outcome, now, row.generation],
    ).changes
    return changed > 0 ? outcome : undefined
  }
}

function isActive(row: DrainRow): boolean {
  return !row.outcome && Date.now() <= row.deadline
}

/** One line for a person: whether a drain is on, here, and what it waits on. */
export function describeDrain(state: DrainState): string {
  if (!state.active) {
    if (!state.generation || !state.outcome) return '▶️ not draining'
    return `▶️ not draining (drain ${state.generation} ${state.outcome.replace('_', ' ')})`
  }
  const left = Math.max(0, Math.round((state.deadline - Date.now()) / 60_000))
  const waiting = state.waitingOn.length ? `, waiting on pid ${state.waitingOn.join(', ')}` : ''
  return `🔄 draining for a restart (drain ${state.generation} by ${state.by}${state.reason ? `: ${state.reason}` : ''}; gives up in ${left}m${waiting})`
}

/** What a principal is told when a message arrives while this process is draining. */
export const DRAINING_NOTICE =
  "🔄 restarting for an update, back in a moment. That message wasn't run: send it again once I'm back."
