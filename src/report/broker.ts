import type { Database } from 'bun:sqlite'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'
import { log } from '../util/logger'

const REPORT_ASKS_SCHEMA: StoreSchema = { name: 'report asks', version: 1 }

/**
 * ReplyBroker — the piece that lets a human answer a blocking `report` ask over a normal
 * chat channel.
 *
 * The report tool parks a promise here keyed by (channel, target); when the channel's
 * inbound handler sees the next message from that target it delivers it to the parked ask
 * instead of starting a new agent run. This is what makes a human "just a slow peer": the
 * same send-block-reply contract peer_message gives an agent supervisor, implemented over
 * whatever chat surface the human is already on.
 *
 * Multiple asks on one target queue FIFO — each inbound message answers the oldest waiting
 * ask. A timed-out ask resolves undefined so the agent can decide to park or push on.
 *
 * Across processes: an instance often runs as `serve` (which owns the chat channels and hears
 * replies) and `api` (which runs tasks but only sends on chat). Kept in memory alone, an ask
 * parked by a task in `api` could never be answered: the reply reached `serve`'s broker, found
 * nothing waiting there, and started a fresh conversation instead. Given a `dbPath` shared by
 * the processes (the workspace's asks.db), every ask is also a row; the process that hears a
 * reply hands it to the oldest waiting row whichever process owns it, and each process polls
 * for replies left on its own rows.
 */

/**
 * A reply and, when the channel that heard it said so, who sent it (a display name). The name
 * travels only within one process: a reply handed across through asks.db arrives without it.
 */
export interface BrokerAnswer {
  text: string
  from?: string
}

interface PendingAsk {
  id: string
  resolve: (answer: BrokerAnswer | undefined) => void
  timer: ReturnType<typeof setTimeout>
}

export interface ReplyBrokerOptions {
  /** SQLite file shared by every egirl process on this workspace. Omit for an in-process broker. */
  dbPath?: string
  /** How often a process checks the shared file for replies to its asks. */
  pollMs?: number
}

export class ReplyBroker {
  private pending = new Map<string, PendingAsk[]>()
  private db?: Database
  private readonly owner = crypto.randomUUID()
  private readonly pollMs: number
  private poller?: ReturnType<typeof setInterval>

  constructor(options: ReplyBrokerOptions = {}) {
    this.pollMs = options.pollMs ?? 1000
    if (options.dbPath) {
      this.db = openDatabase(options.dbPath, REPORT_ASKS_SCHEMA)
      this.db.run(`CREATE TABLE IF NOT EXISTS report_asks (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        owner TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        reply TEXT
      )`)
      this.db.run('CREATE INDEX IF NOT EXISTS idx_report_asks_key ON report_asks(key, created_at)')
      stampSchemaVersion(this.db, REPORT_ASKS_SCHEMA)
      this.db.run('DELETE FROM report_asks WHERE expires_at < ?', [Date.now()])
    }
  }

  private key(channel: string, target: string): string {
    return `${channel}:${target.toLowerCase()}`
  }

  private take(key: string, id: string): PendingAsk | undefined {
    const queue = this.pending.get(key)
    if (!queue) return undefined
    const i = queue.findIndex((e) => e.id === id)
    if (i < 0) return undefined
    const [entry] = queue.splice(i, 1)
    if (queue.length === 0) this.pending.delete(key)
    if (this.pending.size === 0) this.stopPolling()
    return entry
  }

  /**
   * Park until the next inbound message from (channel, target), or undefined on timeout. An
   * aborted `signal` withdraws the ask (answered elsewhere): it resolves undefined at once and
   * stops consuming messages from that target.
   */
  awaitReply(
    channel: string,
    target: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    return this.awaitAnswer(channel, target, timeoutMs, signal).then((a) => a?.text)
  }

  /**
   * awaitReply, with who answered when known. `id` names the ask, so a button on the question
   * can answer exactly this one (deliverTo) rather than the oldest waiting on the target.
   */
  awaitAnswer(
    channel: string,
    target: string,
    timeoutMs: number,
    signal?: AbortSignal,
    id: string = crypto.randomUUID(),
  ): Promise<BrokerAnswer | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const key = this.key(channel, target)
      const entry: PendingAsk = {
        id,
        resolve,
        timer: setTimeout(() => {
          this.take(key, id)
          this.db?.run('DELETE FROM report_asks WHERE id = ?', [id])
          resolve(undefined)
        }, timeoutMs),
      }
      const queue = this.pending.get(key) ?? []
      queue.push(entry)
      this.pending.set(key, queue)
      if (this.db) {
        const now = Date.now()
        this.db.run(
          'INSERT INTO report_asks (id, key, owner, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
          [id, key, this.owner, now, now + timeoutMs],
        )
        this.startPolling()
      }
      signal?.addEventListener(
        'abort',
        () => {
          const withdrawn = this.take(key, id)
          if (!withdrawn) return
          clearTimeout(withdrawn.timer)
          this.db?.run('DELETE FROM report_asks WHERE id = ?', [id])
          resolve(undefined)
        },
        { once: true },
      )
    })
  }

  /**
   * Offer an inbound message to the oldest ask waiting on (channel, target).
   * Returns true when consumed — the channel should NOT dispatch it to the agent.
   */
  tryDeliver(channel: string, target: string, message: string, from?: string): boolean {
    const key = this.key(channel, target)
    if (!this.db) {
      const entry = this.pending.get(key)?.[0]
      if (!entry) return false
      return this.answer(key, entry.id, this.owner, { text: message, from })
    }

    const row = this.db
      .query(
        'SELECT id, owner FROM report_asks WHERE key = ? AND reply IS NULL AND expires_at >= ? ORDER BY created_at LIMIT 1',
      )
      .get(key, Date.now()) as { id: string; owner: string } | null
    if (!row) return false
    return this.answer(key, row.id, row.owner, { text: message, from })
  }

  /**
   * Answer one ask by id (a button on its question), whichever target it waits on. False when it
   * is no longer waiting: answered, expired or withdrawn.
   */
  deliverTo(id: string, message: string, from?: string): boolean {
    if (!this.db) {
      for (const [key, queue] of this.pending) {
        if (queue.some((e) => e.id === id))
          return this.answer(key, id, this.owner, { text: message, from })
      }
      return false
    }
    const row = this.db
      .query(
        'SELECT key, owner FROM report_asks WHERE id = ? AND reply IS NULL AND expires_at >= ?',
      )
      .get(id, Date.now()) as { key: string; owner: string } | null
    if (!row) return false
    return this.answer(row.key, id, row.owner, { text: message, from })
  }

  private answer(key: string, id: string, owner: string, answer: BrokerAnswer): boolean {
    if (owner === this.owner) {
      const entry = this.take(key, id)
      this.db?.run('DELETE FROM report_asks WHERE id = ?', [id])
      if (!entry) return false
      clearTimeout(entry.timer)
      entry.resolve(answer)
      log.info('report', `Inbound message from ${key} delivered to a pending ask`)
      return true
    }
    // Owned by another process: leave the reply on its row for that process to collect.
    const claimed = this.db?.run(
      'UPDATE report_asks SET reply = ? WHERE id = ? AND reply IS NULL',
      [answer.text, id],
    )
    if (claimed?.changes !== 1) return false
    log.info('report', `Inbound message from ${key} delivered to an ask pending in another process`)
    return true
  }

  hasPending(channel: string, target: string): boolean {
    const key = this.key(channel, target)
    if (!this.db) return (this.pending.get(key)?.length ?? 0) > 0
    const row = this.db
      .query(
        'SELECT 1 FROM report_asks WHERE key = ? AND reply IS NULL AND expires_at >= ? LIMIT 1',
      )
      .get(key, Date.now())
    return row !== null
  }

  /** Collect replies another process left on this process's asks. */
  private poll(): void {
    if (!this.db) return
    const rows = this.db
      .query('SELECT id, key, reply FROM report_asks WHERE owner = ? AND reply IS NOT NULL')
      .all(this.owner) as Array<{ id: string; key: string; reply: string }>
    for (const row of rows) {
      this.db.run('DELETE FROM report_asks WHERE id = ?', [row.id])
      const entry = this.take(row.key, row.id)
      if (!entry) continue
      clearTimeout(entry.timer)
      entry.resolve({ text: row.reply })
    }
  }

  private startPolling(): void {
    if (this.poller) return
    this.poller = setInterval(() => this.poll(), this.pollMs)
    // An idle broker must not keep a process alive.
    this.poller.unref?.()
  }

  /** Stop polling and release asks.db. Asks still parked here time out as before. */
  close(): void {
    this.stopPolling()
    this.db?.close()
    this.db = undefined
  }

  private stopPolling(): void {
    if (!this.poller) return
    clearInterval(this.poller)
    this.poller = undefined
  }
}

export function createReplyBroker(options: ReplyBrokerOptions = {}): ReplyBroker {
  return new ReplyBroker(options)
}
