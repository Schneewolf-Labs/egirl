/**
 * The switchboard's own record of each agent's Discord channel and webhook.
 *
 * The webhook token is a credential: anyone holding it can post as that agent in that channel.
 * It lives here and nowhere else (not in config, not in Wald, not in a log line). Unlike
 * device tokens it can't be stored as a hash, because the switchboard has to present it, so
 * the file is created owner-only.
 */

import type { Database } from 'bun:sqlite'
import { chmodSync } from 'node:fs'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'
import { log } from '../util/logger'

const SWITCHBOARD_SCHEMA: StoreSchema = { name: 'switchboard', version: 1 }

export interface AgentRoute {
  agent: string
  channelId: string
  webhookId: string
  webhookToken: string
}

interface RouteRow {
  agent: string
  channel_id: string
  webhook_id: string
  webhook_token: string
}

export class SwitchboardStore {
  private db: Database

  constructor(path: string) {
    this.db = openDatabase(path, SWITCHBOARD_SCHEMA)
    if (path !== ':memory:') {
      try {
        chmodSync(path, 0o600)
      } catch (error) {
        log.warn('switchboard', `Could not make ${path} owner-only:`, error)
      }
    }
    this.db.run(`CREATE TABLE IF NOT EXISTS routes (
      agent TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      webhook_id TEXT NOT NULL,
      webhook_token TEXT NOT NULL
    )`)
    stampSchemaVersion(this.db, SWITCHBOARD_SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  get(agent: string): AgentRoute | undefined {
    const row = this.db.query<RouteRow, [string]>('SELECT * FROM routes WHERE agent = ?').get(agent)
    return row ? fromRow(row) : undefined
  }

  all(): AgentRoute[] {
    return this.db.query<RouteRow, []>('SELECT * FROM routes').all().map(fromRow)
  }

  put(route: AgentRoute): void {
    this.db.run(
      `INSERT INTO routes (agent, channel_id, webhook_id, webhook_token) VALUES (?, ?, ?, ?)
       ON CONFLICT(agent) DO UPDATE SET channel_id = excluded.channel_id,
         webhook_id = excluded.webhook_id, webhook_token = excluded.webhook_token`,
      [route.agent, route.channelId, route.webhookId, route.webhookToken],
    )
  }
}

function fromRow(row: RouteRow): AgentRoute {
  return {
    agent: row.agent,
    channelId: row.channel_id,
    webhookId: row.webhook_id,
    webhookToken: row.webhook_token,
  }
}
