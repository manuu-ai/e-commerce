import type { Logger } from "@platform/config";
import { TOPICS, type AnyEvent } from "@platform/contracts";
import { App, AuthError, markProcessed, runConsumer, withTx, type Broker, type EventKeys, type Pool, type SecurityAlert, type ServiceAuth, type Subscription, type Tx } from "@platform/kit";

export interface AnalyticsDeps { pool: Pool; broker: Broker; keys: EventKeys; logger: Logger; auth?: ServiceAuth; alert?: (a: SecurityAlert) => void; backoffMs?: number }

const ensured = new Set<string>();
/** Monthly range partitions are created on demand (before any row lands in the default partition). */
async function ensurePartition(c: Tx, at: Date) {
  const y = at.getUTCFullYear(), m = at.getUTCMonth() + 1; const name = `events_${y}_${String(m).padStart(2, "0")}`;
  if (ensured.has(name)) return;
  const from = new Date(Date.UTC(y, m - 1, 1)).toISOString(), to = new Date(Date.UTC(y, m, 1)).toISOString();
  await c.query("SELECT pg_advisory_xact_lock(4242)");
  const exists = await c.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'analytics' AND c.relname = $1", [name]);
  if (!exists.rowCount) await c.query(`CREATE TABLE analytics.${name} PARTITION OF analytics.events FOR VALUES FROM ('${from}') TO ('${to}')`);
  ensured.add(name);
}

const inc = (c: Tx, day: string, metric: string, dim: string, v: number) =>
  c.query("INSERT INTO daily_rollups(day, metric, dim, value) VALUES ($1,$2,$3,$4) ON CONFLICT (day, metric, dim) DO UPDATE SET value = daily_rollups.value + EXCLUDED.value", [day, metric, dim, v]);

export function createAnalyticsService(d: AnalyticsDeps) {
  let sub: Subscription | undefined;

  /** Stores the raw event (partitioned table) and updates rollups, exactly once per eventId. */
  async function handle(e: AnyEvent) {
    await withTx(d.pool, async (c) => {
      if (!(await markProcessed(c, e.eventId))) return;
      const at = new Date(e.occurredAt); const day = at.toISOString().slice(0, 10);
      await ensurePartition(c, at);
      await c.query("INSERT INTO events(event_id, topic, order_id, occurred_at, payload, correlation_id) VALUES ($1,$2,$3,$4,$5,$6)", [e.eventId, e.topic, e.orderId, at, JSON.stringify(e.payload), e.correlationId]);
      await inc(c, day, `count:${e.topic}`, "", 1);
      switch (e.topic) {
        case "order.created":
          await inc(c, day, "funnel:created", "", 1);
          for (const it of e.payload.items) await inc(c, day, "units_ordered", it.variantId, it.quantity);
          break;
        case "payment.success": await inc(c, day, "funnel:payment_success", "", 1); break;
        case "order.success": await inc(c, day, "funnel:paid", "", 1); await inc(c, day, "revenue_cents", e.payload.total.currency, e.payload.total.amount); break;
        case "order.cancelled": await inc(c, day, "funnel:cancelled", "", 1); break;
        case "refund.succeeded": await inc(c, day, "refunded_cents", e.payload.currency, e.payload.amount); break;
        default: break;
      }
    });
  }

  async function daily(from: string, to: string) {
    const { rows } = await d.pool.query("SELECT day::text, metric, dim, value::int FROM daily_rollups WHERE day BETWEEN $1 AND $2 ORDER BY day, metric", [from, to]);
    return rows as { day: string; metric: string; dim: string; value: number }[];
  }
  async function topProducts(from: string, to: string, limit = 10) {
    const { rows } = await d.pool.query("SELECT dim AS \"variantId\", sum(value)::int AS units FROM daily_rollups WHERE metric = 'units_ordered' AND day BETWEEN $1 AND $2 GROUP BY dim ORDER BY units DESC LIMIT $3", [from, to, limit]);
    return rows;
  }

  const app = new App({ logger: d.logger, service: "analytics", health: async () => ({ db: await d.pool.query("SELECT 1").then(() => "ok", () => "fail") }) });
  app.before = async (c, route) => {
    if (!d.auth) throw new AuthError(401, "missing_token");
    const h = c.headers.authorization;
    const claims = await d.auth.verify(h?.startsWith("Bearer ") ? h.slice(7) : undefined, { aud: "analytics", scope: "analytics:read", iss: ["gateway"] });
    if (claims.role !== "admin" || !claims.mfa) throw new AuthError(403, "forbidden");
    void route;
  };
  const range = (q: URLSearchParams) => [q.get("from") ?? "1970-01-01", q.get("to") ?? "2999-12-31"] as const;
  app.get("/stats/daily", (c) => daily(...range(c.query)));
  app.get("/stats/top-products", (c) => topProducts(...range(c.query)));

  return {
    app, handle, daily, topProducts,
    async start() { sub = await runConsumer({ broker: d.broker, service: "analytics", topics: [...TOPICS], keys: d.keys, logger: d.logger, handler: handle, onSecurityAlert: d.alert, backoffMs: d.backoffMs }); },
    async stop() { await sub?.stop(); },
  };
}
export type AnalyticsService = ReturnType<typeof createAnalyticsService>;
