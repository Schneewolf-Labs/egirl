import type { StoreSchema } from '../util/db'
import { HourlyLimit, type RateTake } from '../util/hourly-limit'

export type { RateTake } from '../util/hourly-limit'

const PRINCIPAL_SCHEMA: StoreSchema = { name: 'principal messages', version: 1 }

/**
 * How many messages the instance has sent its principal in the last hour, across processes:
 * one bucket of the workspace's principal.db (src/util/hourly-limit.ts), like asks.db and
 * halt.db shared by `serve` and `api`.
 */
export class PrincipalRateLimit {
  private limit: HourlyLimit

  constructor(
    dbPath: string,
    private maxPerHour: number,
    now: () => number = Date.now,
  ) {
    this.limit = new HourlyLimit(dbPath, PRINCIPAL_SCHEMA, 'principal_messages', now)
  }

  /** Take one slot in the rolling hour, or say how full it is and when the oldest one frees. */
  take(): RateTake {
    return this.limit.take('', this.maxPerHour)
  }

  close(): void {
    this.limit.close()
  }
}
