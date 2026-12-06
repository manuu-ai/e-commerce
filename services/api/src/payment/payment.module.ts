import { createHash } from "node:crypto";
import { z } from "zod";
import type { AnyEvent } from "@platform/contracts";
import { HttpError, withTx, counters, AuthError, type Pool, type Tx } from "@platform/kit";
import { emit, type ModuleDeps, type UserCtx } from "../common";
import type { PaymentProvider } from "./providers";

export interface PayableOrder { orderId: string; userId: string; totalCents: number; currency: string; status: string }
/** Interface the Payment module needs from Order (module boundary: no table access). */
export interface OrderLookup { getPayable(token: string, orderId: string): Promise<PayableOrder> }

export const refundInput = z.object({ paymentId: z.string().uuid(), amountCents: z.number().int().positive().max(100_000_000) });
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export class PaymentModule {
  constructor(private pool: Pool, private d: ModuleDeps, private provider: PaymentProvider, private orders: OrderLookup) {}

  private async guard(token: string, scope: string): Promise<UserCtx> {
    const c = await this.d.auth.verify(token, { aud: "payment", scope });
    return { userId: c.userId, role: c.role, mfa: c.mfa, correlationId: c.correlationId };
  }

  /** Creates (or returns) the payment intent for an order. One idempotency key per checkout. */
  async createIntent(token: string, i: { orderId: string; idempotencyKey: string }) {
    const ctx = await this.guard(token, "payment:create_intent");
    if (!ctx.userId) throw new AuthError(403, "user_required");
    const order = await this.orders.getPayable(await this.d.issue("order", "order:read_payable", ctx), i.orderId);
    if (order.status !== "PENDING") throw new HttpError(409, "order_not_payable");
    const body = hash({ orderId: i.orderId });
    const row = await withTx(this.pool, async (c) => {
      const ins = await c.query(
        `INSERT INTO payments(order_id, user_id, provider, amount_cents, currency, status, idempotency_key, body_hash)
         VALUES ($1,$2,$3,$4,$5,'requires_payment',$6,$7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
        [order.orderId, order.userId, this.provider.name, order.totalCents, order.currency, i.idempotencyKey, body]);
      if (ins.rows[0]) {
        const other = await c.query("SELECT 1 FROM payments WHERE order_id = $1 AND id <> $2 AND status IN ('requires_payment','captured')", [order.orderId, ins.rows[0].id]);
        if (other.rowCount) throw new HttpError(409, "payment_exists"); // second intent for same order under another key
        return ins.rows[0];
      }
      const ex = (await c.query("SELECT * FROM payments WHERE idempotency_key = $1", [i.idempotencyKey])).rows[0];
      if (ex.body_hash !== body || ex.user_id !== ctx.userId) throw new HttpError(409, "idempotency_key_reused");
      return ex;
    });
    if (row.provider_ref) return { paymentId: row.id as string, clientSecret: row.client_secret as string, amountCents: row.amount_cents as number, currency: row.currency as string };
    const pi = await this.provider.createIntent({ amountCents: row.amount_cents, currency: row.currency, orderId: order.orderId, idempotencyKey: i.idempotencyKey });
    await this.pool.query("UPDATE payments SET provider_ref = $2, client_secret = $3 WHERE id = $1 AND provider_ref IS NULL", [row.id, pi.providerRef, pi.clientSecret]);
    return { paymentId: row.id as string, clientSecret: pi.clientSecret, amountCents: row.amount_cents as number, currency: row.currency as string };
  }

  /** Read for Order's money check (the payment must exist and match). */
  async getPayment(token: string, paymentId: string) {
    await this.guard(token, "payment:read");
    const r = (await this.pool.query("SELECT id, order_id, amount_cents, currency, status, captured_cents FROM payments WHERE id = $1", [paymentId.match(/^[0-9a-f-]{36}$/) ? paymentId : "00000000-0000-0000-0000-000000000000"])).rows[0];
    return r ? { id: r.id as string, orderId: r.order_id as string, amountCents: r.amount_cents as number, currency: (r.currency as string).trim(), status: r.status as string, capturedCents: r.captured_cents as number } : null;
  }

  /**
   * Webhook: verify signature on the RAW body + timestamp tolerance, dedupe by provider event id, persist BEFORE 2xx,
   * and write the resulting event to the outbox in the same transaction. Never trusts the browser redirect.
   */
  async handleWebhook(raw: Buffer, signature: string | undefined, correlationId: string) {
    let ev;
    try { ev = this.provider.parseWebhook(raw, signature, this.d.clock()); }
    catch (e) {
      if (e instanceof HttpError && e.status === 202) return { received: true, ignored: true };
      counters.sigFailures.inc(); this.d.alert({ kind: "webhook_signature_failure", detail: (e as Error).message });
      throw e instanceof HttpError ? e : new HttpError(400, "invalid_webhook");
    }
    const now = this.d.clock();
    return withTx(this.pool, async (c) => {
      const ins = await c.query("INSERT INTO webhook_events(provider_event_id, provider, type, raw) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [ev.id, this.provider.name, ev.type, raw.toString("utf8")]);
      if (ins.rowCount === 0) return { received: true, duplicate: true };
      const p = (await c.query("SELECT * FROM payments WHERE provider_ref = $1 FOR UPDATE", [ev.providerRef])).rows[0];
      const outcome = async (o: string) => { await c.query("UPDATE webhook_events SET outcome = $2 WHERE provider_event_id = $1", [ev.id, o]); return { received: true, outcome: o }; };
      if (!p) return outcome("unknown_payment"); // safe: stored, acknowledged, no effect
      if (ev.type === "succeeded") {
        if (p.status === "captured") return outcome("already_captured");
        if (ev.amountCents !== p.amount_cents || ev.currency !== String(p.currency).trim()) {
          await c.query("UPDATE payments SET status = 'mismatch' WHERE id = $1", [p.id]);
          this.d.alert({ kind: "amount_mismatch", eventId: ev.id, detail: `payment ${p.id}` }); counters.quarantined.inc();
          return outcome("amount_mismatch");
        }
        await c.query("UPDATE payments SET status = 'captured', captured_cents = $2 WHERE id = $1", [p.id, ev.amountCents]);
        await emit(c, "payment", this.d.eventKey, "payment.success", { orderId: p.order_id, correlationId, now, payload: { paymentId: p.id, provider: this.provider.name, providerEventId: ev.id, total: { amount: ev.amountCents, currency: ev.currency } } });
        counters.paymentSuccess.inc(); return outcome("captured");
      }
      if (p.status === "captured") return outcome("failed_after_capture_ignored");
      await c.query("UPDATE payments SET status = 'failed' WHERE id = $1", [p.id]);
      await emit(c, "payment", this.d.eventKey, "payment.failed", { orderId: p.order_id, correlationId, now, payload: { paymentId: p.id, provider: this.provider.name, providerEventId: ev.id, reason: "payment_failed" } });
      counters.paymentFailures.inc(); return outcome("failed");
    });
  }

  /** Public refund API (admin with MFA, or the payment owner). Refund <= captured - already refunded, enforced atomically in SQL. */
  async refund(token: string, input: unknown, idempotencyKey: string | undefined, o: { restock?: boolean } = {}) {
    const ctx = await this.guard(token, "payment:refund");
    if (!idempotencyKey) throw new HttpError(400, "idempotency_key_required");
    const i = refundInput.parse(input);
    const p = (await this.pool.query("SELECT user_id FROM payments WHERE id = $1", [i.paymentId])).rows[0];
    if (!p) throw new HttpError(404, "not_found");
    if (ctx.role === "customer" && p.user_id !== ctx.userId) throw new HttpError(404, "not_found"); // no IDOR hints
    if (ctx.role === "admin" && !ctx.mfa) throw new HttpError(403, "mfa_required");
    if (ctx.role === "anonymous") throw new HttpError(403, "forbidden");
    return this.refundInternal({ paymentId: i.paymentId, amountCents: i.amountCents, idempotencyKey, restock: o.restock ?? true, correlationId: ctx.correlationId });
  }

  private async refundInternal(i: { paymentId: string; amountCents: number; idempotencyKey: string; restock: boolean; correlationId: string }) {
    const body = hash({ p: i.paymentId, a: i.amountCents });
    const reserved = await withTx(this.pool, async (c) => {
      const ex = (await c.query("SELECT * FROM refunds WHERE idempotency_key = $1 FOR UPDATE", [i.idempotencyKey])).rows[0];
      if (ex) {
        if (ex.body_hash !== body) throw new HttpError(409, "idempotency_key_reused");
        if (ex.status !== "failed") return ex;
        await c.query("UPDATE refunds SET status = 'pending' WHERE id = $1", [ex.id]); // retry of a failed attempt: re-reserve below
      }
      const up = await c.query("UPDATE payments SET refunded_cents = refunded_cents + $2 WHERE id = $1 AND status = 'captured' AND captured_cents - refunded_cents >= $2", [i.paymentId, i.amountCents]);
      if (up.rowCount === 0) {
        if (ex) await c.query("UPDATE refunds SET status = 'failed' WHERE id = $1", [ex.id]);
        throw new HttpError(422, "refund_exceeds_captured");
      }
      if (ex) return { ...ex, status: "pending" };
      return (await c.query("INSERT INTO refunds(payment_id, amount_cents, status, idempotency_key, body_hash, restock) VALUES ($1,$2,'pending',$3,$4,$5) RETURNING *", [i.paymentId, i.amountCents, i.idempotencyKey, body, i.restock])).rows[0];
    });
    if (reserved.status === "succeeded") return { refundId: reserved.id as string, status: "succeeded" };
    const pay = (await this.pool.query("SELECT provider_ref, order_id, currency FROM payments WHERE id = $1", [i.paymentId])).rows[0];
    let refundRef: string;
    try { refundRef = (await this.provider.refund({ providerRef: pay.provider_ref, amountCents: i.amountCents, idempotencyKey: i.idempotencyKey })).refundRef; }
    catch (e) {
      await withTx(this.pool, async (c) => { // compensate the reservation
        await c.query("UPDATE refunds SET status = 'failed' WHERE id = $1", [reserved.id]);
        await c.query("UPDATE payments SET refunded_cents = refunded_cents - $2 WHERE id = $1", [i.paymentId, i.amountCents]);
      });
      throw new HttpError(502, "provider_unavailable", (e as Error).message);
    }
    await withTx(this.pool, async (c) => {
      await c.query("UPDATE refunds SET status = 'succeeded', provider_ref = $2 WHERE id = $1", [reserved.id, refundRef]);
      await emit(c, "payment", this.d.eventKey, "refund.succeeded", { orderId: pay.order_id, correlationId: i.correlationId, now: this.d.clock(), payload: { paymentId: i.paymentId, refundId: reserved.id, amount: i.amountCents, currency: String(pay.currency).trim(), restock: reserved.restock } });
    });
    counters.refunds.inc();
    return { refundId: reserved.id as string, status: "succeeded" };
  }

  /** Event consumers: refund.requested (from Order) and order.cancelled (cancel unpaid intents). */
  async handle(e: AnyEvent) {
    if (e.topic === "refund.requested") {
      // idempotent via the refund idempotency key (a replayed event hits the existing refund row)
      await this.refundInternal({ paymentId: e.payload.paymentId, amountCents: e.payload.amount, idempotencyKey: `rr-${e.payload.refundId}`, restock: e.payload.restock, correlationId: e.correlationId });
    } else if (e.topic === "order.cancelled") {
      const rows = (await this.pool.query("UPDATE payments SET status = 'canceled' WHERE order_id = $1 AND status = 'requires_payment' RETURNING provider_ref", [e.orderId])).rows;
      for (const r of rows) if (r.provider_ref) await this.provider.cancelIntent(r.provider_ref).catch((err) => this.d.logger.warn("cancel intent failed", { error: (err as Error).message }));
    }
  }

  /** Nightly reconcile: provider records vs our DB. Mismatches are stored and flagged (alert on non-empty). */
  async reconcile(since: Date) {
    const theirs = await this.provider.listPayments(since);
    const ours = (await this.pool.query("SELECT id, order_id, provider_ref, status, amount_cents, captured_cents, refunded_cents FROM payments WHERE provider_ref IS NOT NULL AND created_at >= $1", [since])).rows;
    const byRef = new Map(ours.map((r) => [r.provider_ref as string, r]));
    const mismatches: { type: string; providerRef: string; detail: string }[] = [];
    for (const t of theirs) {
      const o = byRef.get(t.providerRef);
      if (!o) { mismatches.push({ type: "missing_in_db", providerRef: t.providerRef, detail: `provider status ${t.status}` }); continue; }
      if (t.status === "succeeded" && o.status !== "captured") mismatches.push({ type: "paid_not_captured", providerRef: t.providerRef, detail: `db status ${o.status}` });
      else if (t.status !== "succeeded" && o.status === "captured") mismatches.push({ type: "captured_not_paid", providerRef: t.providerRef, detail: `provider status ${t.status}` });
      else if (t.amountCents !== o.amount_cents) mismatches.push({ type: "amount_mismatch", providerRef: t.providerRef, detail: `${t.amountCents} vs ${o.amount_cents}` });
      else if (t.refundedCents !== o.refunded_cents) mismatches.push({ type: "refund_mismatch", providerRef: t.providerRef, detail: `${t.refundedCents} vs ${o.refunded_cents}` });
      byRef.delete(t.providerRef);
    }
    for (const [ref, o] of byRef) if (o.status === "captured") mismatches.push({ type: "missing_at_provider", providerRef: ref, detail: "captured in DB, unknown to provider" });
    await this.pool.query("INSERT INTO reconcile_reports(checked, mismatches) VALUES ($1,$2)", [theirs.length, JSON.stringify(mismatches)]);
    if (mismatches.length) this.d.alert({ kind: "reconcile_mismatch", detail: `${mismatches.length} mismatches` });
    return { checked: theirs.length, mismatches };
  }

  /** Captured payments (for the cross-check job: "paid but order not PAID"). */
  async capturedOrderIds(since: Date): Promise<string[]> {
    return (await this.pool.query("SELECT order_id FROM payments WHERE status = 'captured' AND created_at >= $1", [since])).rows.map((r) => r.order_id as string);
  }
}
export type { Tx };
