import { errorMessage } from '../util/errors'
/**
 * Web Push: how an agent reaches a phone that is not looking at the console.
 *
 * The console is a pull surface — it shows everything, but only once you open it. An agent that
 * parks waiting on an answer at 2am has no way to say so. This is the push half, and it is the
 * one channel that does not need the instance to be reachable from the internet: the *server*
 * connects outbound to the browser's push service, which delivers to the device wherever it is.
 * Nothing has to be exposed inbound for a notification to arrive.
 *
 * A notification carries a small encrypted payload naming what is waiting (`PushPayload`): its
 * kind and ids, a title, and a short body. The text of the question goes in only with
 * `[push] include_text = true` — see askPushPayload. A subscription without keys gets the old
 * contentless push, and the service worker shows a generic notification.
 */

import type { Database } from 'bun:sqlite'
import { openDatabase, type StoreSchema, stampSchemaVersion } from '../util/db'
import { log } from '../util/logger'
import { encryptPushPayload } from './encrypt'
import { subscriptionId, type VapidKeys, vapidAuthHeader } from './vapid'

const PUSH_SCHEMA: StoreSchema = { name: 'push', version: 1 }

export interface PushSubscription {
  endpoint: string
  /** The browser's keys: a payload is encrypted to them. Without them a push is contentless. */
  p256dh?: string
  auth?: string
  createdAt: number
}

export class PushStore {
  private db: Database

  close(): void {
    this.db.close()
  }

  constructor(path: string) {
    this.db = openDatabase(path, PUSH_SCHEMA)
    this.db.run(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT,
      auth TEXT,
      created_at INTEGER NOT NULL
    )`)
    this.db.run(`CREATE TABLE IF NOT EXISTS push_keys (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      public_key TEXT NOT NULL,
      private_key TEXT NOT NULL
    )`)
    stampSchemaVersion(this.db, PUSH_SCHEMA)
  }

  /**
   * The instance's VAPID pair, generated once and reused. Regenerating would silently break
   * every subscription already issued, since the browser bound each one to the old key.
   */
  keys(generate: () => VapidKeys): VapidKeys {
    const row = this.db.query('SELECT public_key, private_key FROM push_keys WHERE id = 1').get() as
      | { public_key: string; private_key: string }
      | undefined
    if (row) return { publicKey: row.public_key, privateKey: row.private_key }
    const fresh = generate()
    this.db.run('INSERT INTO push_keys (id, public_key, private_key) VALUES (1, ?, ?)', [
      fresh.publicKey,
      fresh.privateKey,
    ])
    return fresh
  }

  subscribe(sub: { endpoint: string; p256dh?: string; auth?: string }): void {
    this.db.run(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      [sub.endpoint, sub.p256dh ?? null, sub.auth ?? null, Date.now()],
    )
  }

  unsubscribe(endpoint: string): void {
    this.db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint])
  }

  list(): PushSubscription[] {
    const rows = this.db
      .query('SELECT endpoint, p256dh, auth, created_at FROM push_subscriptions')
      .all() as Array<{
      endpoint: string
      p256dh: string | null
      auth: string | null
      created_at: number
    }>
    return rows.map((r) => ({
      endpoint: r.endpoint,
      p256dh: r.p256dh ?? undefined,
      auth: r.auth ?? undefined,
      createdAt: r.created_at,
    }))
  }
}

/** What a push says, read by the service worker (and Rundel's). Keys are snake_case like the API. */
export interface PushPayload {
  kind: string
  ask_id: string
  session_id: string | null
  instance: string
  title: string
  body: string
}

/** How a push leaves the process; `fetch` outside tests. */
export type PushSender = (url: string, init: RequestInit) => Promise<Response>

export interface PushNotifier {
  /** Wake every subscribed device. Returns how many were reached. */
  notify(reason: string, payload?: PushPayload): Promise<number>
  /** VAPID public key, handed to the browser at subscribe time. */
  publicKey(): string
}

export function createPushNotifier(
  store: PushStore,
  keys: VapidKeys,
  subject: string,
  send: PushSender = fetch,
): PushNotifier {
  return {
    publicKey: () => keys.publicKey,
    async notify(reason: string, payload?: PushPayload): Promise<number> {
      const subs = store.list()
      if (!subs.length) return 0
      let delivered = 0
      await Promise.all(
        subs.map(async (sub) => {
          try {
            const audience = new URL(sub.endpoint).origin
            const headers: Record<string, string> = {
              Authorization: vapidAuthHeader(keys, audience, subject),
              // TTL keeps a notification from arriving hours stale if the device is off.
              TTL: '600',
            }
            let body: Uint8Array<ArrayBuffer> | undefined
            if (payload && sub.p256dh && sub.auth) {
              body = new Uint8Array(
                encryptPushPayload(
                  { p256dh: sub.p256dh, auth: sub.auth },
                  Buffer.from(JSON.stringify(payload)),
                ),
              )
              headers['Content-Encoding'] = 'aes128gcm'
              headers['Content-Type'] = 'application/octet-stream'
            } else {
              headers['Content-Length'] = '0'
            }
            const res = await send(sub.endpoint, {
              method: 'POST',
              headers,
              ...(body && { body }),
            })
            if (res.ok) {
              delivered++
              return
            }
            // 404/410 mean the browser dropped this subscription — it will never work again,
            // so prune it rather than retrying it forever on every future notification.
            if (res.status === 404 || res.status === 410) {
              store.unsubscribe(sub.endpoint)
              log.info('push', `Subscription ${subscriptionId(sub.endpoint)} expired — removed`)
            } else {
              log.warn('push', `Push to ${subscriptionId(sub.endpoint)} failed: HTTP ${res.status}`)
            }
          } catch (e) {
            const msg = errorMessage(e)
            log.warn('push', `Push to ${subscriptionId(sub.endpoint)} failed: ${msg}`)
          }
        }),
      )
      if (delivered) log.info('push', `Notified ${delivered} device(s): ${reason}`)
      return delivered
    },
  }
}

export { askPushPayload, pushNewAsks, taskPushPayload } from './payload'
export { generateVapidKeys } from './vapid'
