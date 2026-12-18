import type { Database } from 'bun:sqlite'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'
import { log } from '../util/logger'
import { DrainSwitch } from './drain'

const HALT_SCHEMA: StoreSchema = { name: 'halt', version: 1 }

/**
 * The halt ripcord: one switch that stops an instance from doing anything on its own.
 *
 * It is a state on disk, not a process exit. Lab instances run under launchd or systemd with
 * KeepAlive/Restart, so an exiting process is respawned within seconds and carries on; a halt
 * has to be something the respawned process reads at startup. The process stays up so the
 * principal can resume without SSH.
 *
 * Across processes: an instance often runs as `serve` (chat channels) and `api` (HTTP, tasks) on
 * one workspace, like the report asks in src/report/broker.ts. With a `dbPath` shared by them
 * (the workspace's halt.db), `isHalted()` reads the file on every call, so a gate anywhere sees a
 * halt from any process at once; each process also polls, so the listeners that abort its
 * in-flight runs hear a halt set elsewhere within `pollMs`.
 */

/**
 * Who set the halt. `local` is this instance's own principal (chat, API, terminal). A future
 * `wald` source will mirror a fleet-wide flag polled from Wald; nothing sets it yet.
 */
export type HaltSource = 'local' | 'wald'

export interface HaltState {
  halted: boolean
  /** When the switch last changed (epoch ms); 0 when it never has. */
  at: number
  /** Who changed it: `discord:<user id>`, `api`, `cli`, a Matrix user. Empty when it never has. */
  by: string
  reason?: string
  source: HaltSource
}

export interface HaltChange {
  by: string
  reason?: string
  source?: HaltSource
}

export type HaltListener = (state: HaltState) => void

export interface HaltSwitchOptions {
  /** SQLite file shared by every egirl process on this workspace. Omit for an in-process switch. */
  dbPath?: string
  /** How often a process checks the shared file for a change made by another process. */
  pollMs?: number
}

const NEVER: HaltState = { halted: false, at: 0, by: '', source: 'local' }

interface HaltRow {
  halted: number
  at: number
  by: string
  reason: string | null
  source: string
}

export class HaltSwitch {
  private db?: Database
  private memory: HaltState = NEVER
  /** What this process last acted on, to tell a change made elsewhere from one already heard. */
  private seen: HaltState
  private listeners = new Set<HaltListener>()
  private poller?: ReturnType<typeof setInterval>
  private readonly pollMs: number
  /** Restart-when-idle (src/halt/drain.ts), kept in the same file so every gate reaches it. */
  readonly drain: DrainSwitch

  constructor(options: HaltSwitchOptions = {}) {
    this.pollMs = options.pollMs ?? 1000
    if (options.dbPath) {
      this.db = openDatabase(options.dbPath, HALT_SCHEMA)
      this.db.run(`CREATE TABLE IF NOT EXISTS halt_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        halted INTEGER NOT NULL,
        at INTEGER NOT NULL,
        by TEXT NOT NULL,
        reason TEXT,
        source TEXT NOT NULL
      )`)
      stampSchemaVersion(this.db, HALT_SCHEMA)
    }
    this.drain = new DrainSwitch(this.db)
    this.seen = this.state()
  }

  /** The switch as it stands now, read from the shared file when there is one. */
  state(): HaltState {
    if (!this.db) return this.memory
    try {
      const row = this.db
        .query('SELECT halted, at, by, reason, source FROM halt_state WHERE id = 1')
        .get() as HaltRow | null
      if (!row) return NEVER
      return {
        halted: row.halted === 1,
        at: row.at,
        by: row.by,
        ...(row.reason ? { reason: row.reason } : {}),
        source: row.source === 'wald' ? 'wald' : 'local',
      }
    } catch (error) {
      // An unreadable switch must not read as "running": the last state this process saw stands.
      log.error('halt', `Could not read the halt state: ${error}`)
      return this.seen
    }
  }

  isHalted(): boolean {
    return this.state().halted
  }

  halt(change: HaltChange): HaltState {
    const reason = change.reason?.trim() || undefined
    log.warn('halt', `HALTED by ${change.by}${reason ? `: ${reason}` : ''}`)
    return this.write({
      halted: true,
      at: Date.now(),
      by: change.by,
      reason,
      source: change.source ?? 'local',
    })
  }

  resume(change: HaltChange): HaltState {
    const reason = change.reason?.trim() || undefined
    log.warn('halt', `RESUMED by ${change.by}${reason ? `: ${reason}` : ''}`)
    return this.write({
      halted: false,
      at: Date.now(),
      by: change.by,
      reason,
      source: change.source ?? 'local',
    })
  }

  /** Hear every change, made here or (within pollMs) by another process. Returns unsubscribe. */
  onChange(listener: HaltListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Start watching the shared file for changes made by other processes. */
  start(): void {
    if (!this.db || this.poller) return
    this.poller = setInterval(() => this.poll(), this.pollMs)
    // Watching must not keep a process alive.
    this.poller.unref?.()
  }

  stop(): void {
    if (this.poller) clearInterval(this.poller)
    this.poller = undefined
  }

  close(): void {
    this.stop()
    this.drain.close()
    this.db?.close()
    this.db = undefined
  }

  private write(state: HaltState): HaltState {
    if (this.db) {
      this.db.run(
        `INSERT INTO halt_state (id, halted, at, by, reason, source) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET halted = excluded.halted, at = excluded.at,
           by = excluded.by, reason = excluded.reason, source = excluded.source`,
        [state.halted ? 1 : 0, state.at, state.by, state.reason ?? null, state.source],
      )
    } else {
      this.memory = state
    }
    this.notify(state)
    return state
  }

  /** A change another process made since this one last looked. */
  private poll(): void {
    const now = this.state()
    if (now.halted === this.seen.halted && now.at === this.seen.at) return
    if (now.halted !== this.seen.halted) {
      log.warn(
        'halt',
        `${now.halted ? 'HALTED' : 'RESUMED'} by ${now.by} (from another process)${now.reason ? `: ${now.reason}` : ''}`,
      )
    }
    this.notify(now)
  }

  private notify(state: HaltState): void {
    const changed = state.halted !== this.seen.halted
    this.seen = state
    if (!changed) return
    for (const fn of this.listeners) {
      try {
        fn(state)
      } catch (error) {
        log.error('halt', 'A halt listener failed:', error)
      }
    }
  }
}

export function createHaltSwitch(options: HaltSwitchOptions = {}): HaltSwitch {
  return new HaltSwitch(options)
}

/** One line for a person: whether the instance is halted, since when, by whom and why. */
export function describeHalt(state: HaltState): string {
  if (!state.halted) return '▶️ running (not halted)'
  const since = new Date(state.at).toISOString().replace('T', ' ').slice(0, 16)
  return `🛑 halted since ${since} UTC by ${state.by}${state.reason ? `: ${state.reason}` : ''}`
}

/** What a principal is told when a message arrives while the instance is halted. */
export function haltedNotice(state: HaltState): string {
  return `🛑 halted${state.reason ? ` (${state.reason})` : ''}; not running anything. /resume to continue.`
}
