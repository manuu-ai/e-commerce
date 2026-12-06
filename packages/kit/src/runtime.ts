import { withSpan, captureError } from "./observability";
import { canConsume, dlqTopic, type AnyEvent, type ServiceName, type Topic } from "@platform/contracts";
import type { Logger } from "@platform/config";
import { runWithCorrelation } from "@platform/config";
import type { Broker, Message, Subscription } from "./broker";
import type { Pool } from "./db";
import { verifyEvent, type EventKeys } from "./signing";
import { counters } from "./metrics";

/** Thrown by handlers for money/security anomalies: skip retries, go straight to DLQ and raise an alert. */
export class QuarantineError extends Error {}

export interface SecurityAlert { kind: string; topic?: string; eventId?: string; detail: string }

export interface ConsumerOpts {
  broker: Broker; service: ServiceName; groupId?: string; topics: Topic[]; keys: EventKeys; logger: Logger;
  handler: (e: AnyEvent) => Promise<void>;
  maxAttempts?: number; backoffMs?: number; sleep?: (ms: number) => Promise<void>;
  onSecurityAlert?: (a: SecurityAlert) => void;
  /** called after the message has been dead-lettered (e.g. email.failed). */
  onDeadLetter?: (e: AnyEvent, err: Error) => Promise<void>;
}

/**
 * Consumer pipeline: parse -> schema -> signature -> handler (retry w/ exponential backoff) -> DLQ.
 * The offset is committed (promise resolves) only after success OR after the message was safely written to the DLQ,
 * so a poison message never blocks the partition and a crash never loses a message.
 */
export async function runConsumer(o: ConsumerOpts): Promise<Subscription> {
  const maxAttempts = o.maxAttempts ?? 5, backoff = o.backoffMs ?? 200;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const dead = async (m: Message, reason: string, attempts: number) => {
    await o.broker.publish(o.service, dlqTopic(m.topic), m.key, JSON.stringify({ topic: m.topic, key: m.key, value: m.value, error: reason, attempts, failedAt: new Date().toISOString() }));
    counters.dlq.inc({ topic: m.topic });
    o.logger.warn("event dead-lettered", { service: o.service, topic: m.topic, key: m.key, reason, attempts });
  };
  return o.broker.subscribe({
    principal: o.service, groupId: o.groupId ?? `${o.service}-group`, topics: o.topics,
    onMessage: async (m) => {
      let raw: unknown;
      try { raw = JSON.parse(m.value); } catch { await dead(m, "malformed_json", 0); return; }
      const v = verifyEvent(raw, o.keys);
      if (!v.ok) {
        await dead(m, `${v.reason}${v.error ? ": " + v.error.slice(0, 200) : ""}`, 0);
        if (v.reason === "bad_signature" || v.reason === "unsigned" || v.reason === "unknown_producer")
          o.onSecurityAlert?.({ kind: "invalid_event_signature", topic: m.topic, detail: v.reason });
        return;
      }
      const ev = v.event;
      if (!canConsume(o.service, ev.topic)) { await dead(m, "consumer_not_authorized_for_topic", 0); return; }
      await runWithCorrelation(ev.correlationId, async () => {
        for (let attempt = 1; ; attempt++) {
          try { await withSpan(`consume ${ev.topic}`, { "messaging.system": "platform", "messaging.destination.name": ev.topic, "messaging.consumer": o.service, "event.id": ev.eventId, "correlation.id": ev.correlationId, attempt }, () => o.handler(ev)); counters.consumed.inc({ topic: ev.topic, service: o.service }); o.logger.info("event consumed", { service: o.service, topic: ev.topic, eventId: ev.eventId, correlationId: ev.correlationId, attempt }); return; }
          catch (err) {
            const e = err as Error;
            if (e instanceof QuarantineError) {
              o.onSecurityAlert?.({ kind: "quarantined_event", topic: ev.topic, eventId: ev.eventId, detail: e.message });
              await dead(m, "quarantined: " + e.message, attempt); await o.onDeadLetter?.(ev, e); return;
            }
            captureError(e, { topic: ev.topic, service: o.service, attempt: String(attempt) }); o.logger.warn("handler failed", { topic: ev.topic, eventId: ev.eventId, attempt, error: e.message });
            if (attempt >= maxAttempts) { await dead(m, e.message, attempt); await o.onDeadLetter?.(ev, e); return; }
            await sleep(backoff * 2 ** (attempt - 1));
          }
        }
      });
    },
  });
}

/** Inspect and replay dead letters. Replays the ORIGINAL signed message; consumers are idempotent so repeats are safe. */
export class DlqTool {
  constructor(private broker: Broker & { read?(t: string): Message[] }, private readDlq: (topic: string) => Message[]) {}
  list(topic: string) { return this.readDlq(dlqTopic(topic)).map((m) => ({ offset: m.offset, ...(JSON.parse(m.value) as object) })); }
  async replay(topic: string, offsets?: number[]) {
    let n = 0;
    for (const m of this.readDlq(dlqTopic(topic))) {
      if (offsets && !offsets.includes(m.offset)) continue;
      const d = JSON.parse(m.value) as { topic: string; key: string; value: string };
      await this.broker.publish("ops", d.topic, d.key, d.value); n++;
    }
    return n;
  }
}

/** Transactional outbox relay: publishes unpublished rows (at-least-once; consumers dedupe by eventId). */
export class OutboxRelay {
  private timer?: NodeJS.Timeout; private running = false;
  constructor(private pool: Pool, private broker: Broker, private service: ServiceName, private logger: Logger, private batch = 100) {}
  async tick(): Promise<number> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const { rows } = await c.query("SELECT id, topic, key, body FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED", [this.batch]);
      for (const r of rows) {
        await withSpan(`publish ${r.topic}`, { "messaging.destination.name": r.topic, "messaging.producer": this.service }, () => this.broker.publish(this.service, r.topic, r.key, r.body));
        this.logger.info("event published", { service: this.service, topic: r.topic, outboxId: r.id, key: r.key });
        await c.query("UPDATE outbox SET published_at = now() WHERE id = $1", [r.id]);
      }
      await c.query("COMMIT");
      return rows.length;
    } catch (e) { await c.query("ROLLBACK").catch(() => undefined); this.logger.error("outbox relay failed", { error: (e as Error).message }); return 0; }
    finally { c.release(); }
  }
  start(ms = 200) { this.timer = setInterval(() => { if (this.running) return; this.running = true; this.tick().finally(() => (this.running = false)); }, ms); }
  async stop() { if (this.timer) clearInterval(this.timer); while (this.running) await new Promise((r) => setTimeout(r, 5)); }
  async pending() { return Number((await this.pool.query("SELECT count(*) FROM outbox WHERE published_at IS NULL")).rows[0].count); }
}
