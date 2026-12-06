import type { Logger } from "@platform/config";
import type { AnyEvent } from "@platform/contracts";
import { App, OutboxRelay, markProcessed, runConsumer, withTx, type Broker, type EventKeys, type Pool, type SecurityAlert, type Subscription } from "@platform/kit";
import { createEvent, type Topic } from "@platform/contracts";
import { enqueue, signEvent } from "@platform/kit";
import { renderTemplate, type TemplateName } from "./templates";

export interface EmailProvider { send(m: { to: string; subject: string; html: string; idempotencyKey: string }): Promise<void> }

/** Resend over REST. The Idempotency-Key header means a crash between send and commit cannot double-send. */
export class ResendProvider implements EmailProvider {
  constructor(private apiKey: string, private from: string, private fetchImpl: typeof fetch = fetch) {}
  async send(m: { to: string; subject: string; html: string; idempotencyKey: string }) {
    const r = await this.fetchImpl("https://api.resend.com/emails", { method: "POST", signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json", "idempotency-key": m.idempotencyKey },
      body: JSON.stringify({ from: this.from, to: [m.to], subject: m.subject, html: m.html }) });
    if (!r.ok) throw new Error(`resend ${r.status}`);
  }
}

/** Test double that honours idempotency keys exactly like a real provider. */
export class FakeEmailProvider implements EmailProvider {
  sent = new Map<string, { to: string; subject: string }>();
  down = false;
  afterSend?: () => void; // hook to simulate a crash right after the provider accepted the mail
  async send(m: { to: string; subject: string; html: string; idempotencyKey: string }) {
    if (this.down) throw new Error("provider down");
    if (!this.sent.has(m.idempotencyKey)) this.sent.set(m.idempotencyKey, { to: m.to, subject: m.subject });
    const h = this.afterSend; if (h) { this.afterSend = undefined; h(); }
  }
  get count() { return this.sent.size; }
}

export interface EmailDeps { pool: Pool; broker: Broker; provider: EmailProvider; keys: EventKeys; eventKey: string; logger: Logger; adminEmail: string; clock?: () => Date; alert?: (a: SecurityAlert) => void; backoffMs?: number; maxAttempts?: number }

export function createEmailService(d: EmailDeps) {
  const clock = d.clock ?? (() => new Date());
  const relay = new OutboxRelay(d.pool, d.broker, "email", d.logger);
  let sub: Subscription | undefined;

  async function emitTx(c: Parameters<typeof enqueue>[0], topic: "email.sent" | "email.failed", orderId: string, correlationId: string, payload: Record<string, unknown>) {
    const ev = signEvent(createEvent(topic as Topic, { orderId, correlationId, occurredAt: clock(), payload: payload as never }), d.eventKey);
    await enqueue(c, ev as unknown as AnyEvent);
  }

  async function deliver(e: AnyEvent, template: TemplateName, to: string, data: Record<string, unknown>) {
    const { subject, html } = await renderTemplate(template, data);
    await d.provider.send({ to, subject, html, idempotencyKey: `${e.eventId}:${template}` }); // 1. side effect (idempotent at provider)
    await withTx(d.pool, async (c) => { // 2. record + publish atomically
      if (!(await markProcessed(c, e.eventId))) return;
      await c.query("INSERT INTO sent_emails(order_id, template, to_email, source_event_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [e.orderId, template, to, e.eventId]);
      await emitTx(c, "email.sent", e.orderId, e.correlationId, { template, to, sourceEventId: e.eventId });
    });
  }
  const skip = (e: AnyEvent) => withTx(d.pool, (c) => markProcessed(c, e.eventId));
  const processed = async (e: AnyEvent) => (await d.pool.query("SELECT 1 FROM processed_events WHERE event_id = $1", [e.eventId])).rowCount === 1;

  async function handle(e: AnyEvent) {
    if (await processed(e)) return; // duplicate delivery: no second email
    if (e.topic === "order.success") {
      await d.pool.query("INSERT INTO order_contacts(order_id, email, user_id) VALUES ($1,$2,$3) ON CONFLICT (order_id) DO UPDATE SET email = EXCLUDED.email", [e.orderId, e.payload.email, e.payload.userId]);
      return deliver(e, "order-confirmation", e.payload.email, { orderId: e.orderId, amount: e.payload.total.amount, currency: e.payload.total.currency });
    }
    if (e.topic === "order.cancelled" || e.topic === "refund.succeeded") {
      const contact = (await d.pool.query("SELECT email FROM order_contacts WHERE order_id = $1", [e.orderId])).rows[0];
      if (!contact || (e.topic === "order.cancelled" && !e.payload.refundRequired)) return void (await skip(e)); // unpaid orders get no email
      return e.topic === "order.cancelled"
        ? deliver(e, "order-cancelled", contact.email, { orderId: e.orderId })
        : deliver(e, "refund-issued", contact.email, { orderId: e.orderId, amount: e.payload.amount, currency: e.payload.currency });
    }
    if (e.topic === "stock.low") return deliver(e, "stock-low", d.adminEmail, { ...e.payload });
  }

  async function onDeadLetter(e: AnyEvent, err: Error) {
    const to = e.topic === "stock.low" ? d.adminEmail : e.topic === "order.success" ? e.payload.email : (await d.pool.query("SELECT email FROM order_contacts WHERE order_id = $1", [e.orderId])).rows[0]?.email;
    if (!to) return;
    await withTx(d.pool, (c) => emitTx(c, "email.failed", e.orderId, e.correlationId, { template: e.topic, to, sourceEventId: e.eventId, error: err.message.slice(0, 300) }));
  }

  const app = new App({ logger: d.logger, service: "email", health: async () => ({ db: await d.pool.query("SELECT 1").then(() => "ok", () => "fail") }) });
  return {
    app, handle, relay,
    async start() {
      sub = await runConsumer({ broker: d.broker, service: "email", topics: ["order.success", "order.cancelled", "refund.succeeded", "stock.low"], keys: d.keys, logger: d.logger, handler: handle, onDeadLetter, onSecurityAlert: d.alert, backoffMs: d.backoffMs, maxAttempts: d.maxAttempts });
      relay.start(100);
    },
    /** Graceful shutdown: stop polling, let the in-flight message finish and commit, flush the outbox. */
    async stop() { await sub?.stop(); await relay.stop(); await relay.tick(); },
  };
}
export type EmailService = ReturnType<typeof createEmailService>;
