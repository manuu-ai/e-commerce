import pg from "pg";
import type { AnyEvent } from "@platform/contracts";
export type Pool = pg.Pool;
export type Tx = pg.PoolClient;
export const makePool = (url: string, max = 20) => new pg.Pool({ connectionString: url, max });

export async function withTx<T>(pool: Pool, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; }
  finally { c.release(); }
}

/** Idempotency guard: true only the first time this event id is seen (same tx as the effect). */
export async function markProcessed(c: Tx, eventId: string): Promise<boolean> {
  const r = await c.query("INSERT INTO processed_events(event_id) VALUES ($1) ON CONFLICT DO NOTHING", [eventId]);
  return r.rowCount === 1;
}

/** Transactional outbox: call inside the same tx as the state change. Body must already be signed. */
export async function enqueue(c: Tx, event: AnyEvent & { signature?: string }) {
  await c.query("INSERT INTO outbox(event_id, topic, key, body) VALUES ($1,$2,$3,$4)", [event.eventId, event.topic, event.orderId, JSON.stringify(event)]);
}
