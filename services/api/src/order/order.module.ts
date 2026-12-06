import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import type { AnyEvent } from "@platform/contracts";
import { HttpError, QuarantineError, markProcessed, parseStrict, withTx, AuthError, type CartStore, type Pool, type Tx } from "@platform/kit";
import { emit, type ModuleDeps, type UserCtx } from "../common";
import { assertTransition, type OrderStatus } from "./state-machine";
import type { PayableOrder } from "../payment/payment.module";
import type { PricedVariant, ReserveInput } from "../catalog/catalog.module";

export interface CatalogApi {
  priceVariants(token: string, ids: string[]): Promise<PricedVariant[]>;
  reserve(token: string, i: ReserveInput): Promise<{ expiresAt: string }>;
  release(token: string, orderId: string): Promise<number>;
  commit(token: string, orderId: string): Promise<"ok" | "expired">;
}
export interface PaymentApi {
  createIntent(token: string, i: { orderId: string; idempotencyKey: string }): Promise<{ paymentId: string; clientSecret: string; amountCents: number; currency: string }>;
  getPayment(token: string, id: string): Promise<{ id: string; orderId: string; amountCents: number; currency: string; status: string; capturedCents: number } | null>;
}
export type AuditFn = (actor: string, action: string, target: string, meta: unknown, correlationId: string) => Promise<void>;

export const ORDER_TTL_MS = 15 * 60_000;
export const checkoutInput = z.object({
  email: z.string().email().max(254),
  address: z.object({ name: z.string().min(1).max(100), line1: z.string().min(1).max(200), city: z.string().min(1).max(100), postalCode: z.string().min(2).max(12), country: z.string().length(2) }).strict(),
  couponCode: z.string().min(1).max(40).optional(),
});
export const cartInput = z.object({ items: z.array(z.object({ variantId: z.string().uuid(), qty: z.number().int().min(1).max(10) }).strict()).max(50) });
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export class OrderModule {
  /** In-process pub/sub feeding SSE (use Redis pub/sub when running multiple instances). */
  readonly statusBus = new EventEmitter();
  constructor(private pool: Pool, private d: ModuleDeps, private catalog: CatalogApi, private payments: PaymentApi, private cart: CartStore, private audit: AuditFn) {}

  private async guard(token: string, scope: string): Promise<UserCtx> {
    const c = await this.d.auth.verify(token, { aud: "order", scope });
    return { userId: c.userId, role: c.role, mfa: c.mfa, correlationId: c.correlationId };
  }
  private tok = (aud: string, scope: string, ctx: UserCtx) => this.d.issue(aud, scope, ctx);
  private sysCtx = (userId: string | undefined, correlationId: string): UserCtx => ({ userId, role: "system", correlationId });
  private notify(orderId: string, status: string) { this.statusBus.emit(orderId, status); }

  /* ---------------- cart ---------------- */
  async getCart(ctx: UserCtx) { return this.cart.get(this.uid(ctx)); }
  async setCart(ctx: UserCtx, raw: unknown) { const i = parseStrict(cartInput, raw); await this.cart.set(this.uid(ctx), i.items); return i.items; }
  private uid(ctx: UserCtx) { if (!ctx.userId || ctx.role === "anonymous") throw new AuthError(403, "user_required"); return ctx.userId; }

  /* ---------------- checkout ---------------- */
  async checkout(ctx: UserCtx, idemKey: string | undefined, raw: unknown) {
    const userId = this.uid(ctx);
    if (!idemKey || idemKey.length > 128) throw new HttpError(400, "idempotency_key_required");
    const input = parseStrict(checkoutInput, raw); // unknown fields (price, total, status...) are rejected
    const body = hash(input);
    const claim = await this.pool.query("INSERT INTO idempotency_keys(key, user_id, scope, body_hash) VALUES ($1,$2,'checkout',$3) ON CONFLICT DO NOTHING", [idemKey, userId, body]);
    if (claim.rowCount === 0) {
      const ex = (await this.pool.query("SELECT body_hash, response FROM idempotency_keys WHERE key = $1 AND user_id = $2 AND scope = 'checkout'", [idemKey, userId])).rows[0];
      if (ex.body_hash !== body) throw new HttpError(409, "idempotency_key_reused");
      if (ex.response) return ex.response;
      throw new HttpError(409, "request_in_progress");
    }
    try {
      const res = await this.doCheckout(ctx, userId, idemKey, input);
      await this.pool.query("UPDATE idempotency_keys SET response = $4 WHERE key = $1 AND user_id = $2 AND scope = $3", [idemKey, userId, "checkout", JSON.stringify(res)]);
      return res;
    } catch (e) {
      await this.pool.query("DELETE FROM idempotency_keys WHERE key = $1 AND user_id = $2 AND scope = 'checkout'", [idemKey, userId]);
      throw e;
    }
  }

  private async doCheckout(ctx: UserCtx, userId: string, idemKey: string, input: z.infer<typeof checkoutInput>) {
    const items = await this.cart.get(userId);
    if (!items.length) throw new HttpError(400, "empty_cart");
    const merged = new Map<string, number>(); for (const i of items) merged.set(i.variantId, (merged.get(i.variantId) ?? 0) + i.qty);
    if ([...merged.values()].some((q) => q > 10)) throw new HttpError(400, "quantity_too_large");
    const priced = await this.catalog.priceVariants(await this.tok("catalog", "catalog:price", ctx), [...merged.keys()]);
    if (priced.length !== merged.size) throw new HttpError(404, "variant_not_found");
    const currency = priced[0]!.currency.trim();
    if (priced.some((p) => p.currency.trim() !== currency)) throw new HttpError(422, "mixed_currency");
    const subtotal = priced.reduce((s, p) => s + p.priceCents * merged.get(p.id)!, 0);
    const now = this.d.clock(); const orderId = randomUUID();

    let discount = 0;
    await withTx(this.pool, async (c) => {
      if (input.couponCode) {
        // atomic: the usage cap and expiry are checked in the same UPDATE that consumes a use
        const up = await c.query("UPDATE coupons SET used = used + 1 WHERE code = $1 AND used < max_uses AND (expires_at IS NULL OR expires_at > $2) RETURNING percent_off", [input.couponCode, now]);
        if (up.rowCount === 0) throw new HttpError(422, "coupon_unavailable");
        discount = Math.floor((subtotal * up.rows[0].percent_off) / 100);
      }
      const total = subtotal - discount;
      await c.query("INSERT INTO orders(id, user_id, email, status, subtotal_cents, discount_cents, total_cents, currency, coupon_code, address, created_at, updated_at) VALUES ($1,$2,$3,'PENDING',$4,$5,$6,$7,$8,$9,$10,$10)",
        [orderId, userId, input.email, subtotal, discount, total, currency, input.couponCode ?? null, JSON.stringify(input.address), now]);
      for (const p of priced) await c.query("INSERT INTO order_items(order_id, variant_id, product_name, sku, qty, unit_price_cents) VALUES ($1,$2,$3,$4,$5,$6)", [orderId, p.id, p.productName, p.sku, merged.get(p.id), p.priceCents]);
      if (input.couponCode) await c.query("INSERT INTO coupon_redemptions(code, order_id) VALUES ($1,$2)", [input.couponCode, orderId]);
      await c.query("INSERT INTO order_events(order_id, from_status, to_status, reason, actor) VALUES ($1,NULL,'PENDING','checkout',$2)", [orderId, userId]);
      await emit(c, "order", this.d.eventKey, "order.created", { orderId, correlationId: ctx.correlationId, now, payload: { userId, items: priced.map((p) => ({ variantId: p.id, quantity: merged.get(p.id)!, unitPrice: p.priceCents })), total: { amount: total, currency } } });
    });
    const total = subtotal - discount;

    try { await this.catalog.reserve(await this.tok("catalog", "catalog:reserve", ctx), { orderId, items: [...merged].map(([variantId, qty]) => ({ variantId, qty })) }); }
    catch (e) { await this.cancelPending(orderId, "out_of_stock", ctx.correlationId); throw e; }
    let intent;
    try { intent = await this.payments.createIntent(await this.tok("payment", "payment:create_intent", ctx), { orderId, idempotencyKey: `${userId}:${idemKey}` }); }
    catch (e) { await this.cancelPending(orderId, "payment_failed", ctx.correlationId); throw e; }
    await this.cart.clear(userId);
    return { orderId, paymentId: intent.paymentId, clientSecret: intent.clientSecret, totalCents: total, currency, expiresAt: new Date(now.getTime() + ORDER_TTL_MS).toISOString() };
  }

  /* ---------------- state changes ---------------- */
  private async transition(c: Tx, orderId: string, to: OrderStatus, o: { reason: string; actor: string; sourceEventId?: string; paymentId?: string }) {
    const cur = (await c.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [orderId])).rows[0];
    if (!cur) throw new HttpError(404, "not_found");
    assertTransition(cur.status, to);
    await c.query("UPDATE orders SET status = $2, updated_at = $3, payment_id = COALESCE($4, payment_id) WHERE id = $1", [orderId, to, this.d.clock(), o.paymentId ?? null]);
    await c.query("INSERT INTO order_events(order_id, from_status, to_status, reason, actor, source_event_id) VALUES ($1,$2,$3,$4,$5,$6)", [orderId, cur.status, to, o.reason, o.actor, o.sourceEventId ?? null]);
    return cur.status as OrderStatus;
  }
  private async releaseCoupon(c: Tx, orderId: string) {
    const r = await c.query("DELETE FROM coupon_redemptions WHERE order_id = $1 RETURNING code", [orderId]);
    if (r.rows[0]) await c.query("UPDATE coupons SET used = used - 1 WHERE code = $1 AND used > 0", [r.rows[0].code]);
  }

  /** PENDING -> CANCELLED, frees coupon, emits order.cancelled (Catalog releases stock). */
  async cancelPending(orderId: string, reason: "payment_failed" | "reservation_expired" | "customer_request" | "out_of_stock" | "admin", correlationId: string, o: { sourceEventId?: string; actor?: string } = {}) {
    const done = await withTx(this.pool, async (c) => {
      const cur = (await c.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [orderId])).rows[0];
      if (!cur || cur.status !== "PENDING") return false;
      await this.transition(c, orderId, "CANCELLED", { reason, actor: o.actor ?? "system", sourceEventId: o.sourceEventId });
      await this.releaseCoupon(c, orderId);
      await emit(c, "order", this.d.eventKey, "order.cancelled", { orderId, correlationId, now: this.d.clock(), payload: { reason, refundRequired: false } });
      return true;
    });
    if (done) this.notify(orderId, "CANCELLED");
    return done;
  }

  async expirePending(): Promise<number> {
    const cutoff = new Date(this.d.clock().getTime() - ORDER_TTL_MS);
    const { rows } = await this.pool.query("SELECT id FROM orders WHERE status = 'PENDING' AND created_at <= $1 LIMIT 500", [cutoff]);
    let n = 0; for (const r of rows) if (await this.cancelPending(r.id, "reservation_expired", randomUUID())) n++;
    return n;
  }

  /** Customer cancel: PENDING => cancelled; PAID/PROCESSING => cancelled + refund.requested (+ restock after refund). */
  async cancel(ctx: UserCtx, orderId: string) {
    const o = await this.ownedOrder(ctx, orderId);
    if (o.status === "PENDING") { await this.cancelPending(orderId, "customer_request", ctx.correlationId, { actor: ctx.userId }); return { status: "CANCELLED" }; }
    await withTx(this.pool, async (c) => {
      await this.transition(c, orderId, "CANCELLED", { reason: "customer_request", actor: ctx.userId ?? "?" }); // throws if SHIPPED etc.
      await emit(c, "order", this.d.eventKey, "order.cancelled", { orderId, correlationId: ctx.correlationId, now: this.d.clock(), payload: { reason: "customer_request", refundRequired: true } });
      await emit(c, "order", this.d.eventKey, "refund.requested", { orderId, correlationId: ctx.correlationId, now: this.d.clock(), payload: { paymentId: o.payment_id, refundId: `can-${orderId}`, amount: o.total_cents, currency: String(o.currency).trim(), restock: true } });
    });
    this.notify(orderId, "CANCELLED");
    return { status: "CANCELLED" };
  }

  private adminOnly(ctx: UserCtx) { if (ctx.role !== "admin") throw new HttpError(403, "forbidden"); if (!ctx.mfa) throw new HttpError(403, "mfa_required"); }

  /** Admin fulfilment: PAID->PROCESSING->SHIPPED->DELIVERED. PAID can never be set through here. */
  async adminAdvance(ctx: UserCtx, orderId: string, to: string) {
    this.adminOnly(ctx);
    const target = z.enum(["PROCESSING", "SHIPPED", "DELIVERED"]).parse(to);
    await withTx(this.pool, async (c) => { await this.transition(c, orderId, target, { reason: "admin_fulfilment", actor: ctx.userId ?? "admin" }); });
    await this.audit(ctx.userId ?? "admin", "order.advance", orderId, { to: target }, ctx.correlationId);
    this.notify(orderId, target);
    return { status: target };
  }

  async requestReturn(ctx: UserCtx, orderId: string) {
    await this.ownedOrder(ctx, orderId);
    await withTx(this.pool, async (c) => { await this.transition(c, orderId, "REFUND_REQUESTED", { reason: "return_requested", actor: ctx.userId ?? "?" }); });
    this.notify(orderId, "REFUND_REQUESTED"); return { status: "REFUND_REQUESTED" };
  }
  /** Admin approves the return; restock only when the item has been physically received. */
  async approveReturn(ctx: UserCtx, orderId: string, itemReceived: boolean) {
    this.adminOnly(ctx);
    const o = (await this.pool.query("SELECT status, payment_id, total_cents, currency FROM orders WHERE id = $1", [orderId])).rows[0];
    if (!o) throw new HttpError(404, "not_found");
    if (o.status !== "REFUND_REQUESTED") throw new HttpError(409, "invalid_transition", `${o.status} has no pending return`);
    await withTx(this.pool, async (c) => {
      await emit(c, "order", this.d.eventKey, "refund.requested", { orderId, correlationId: ctx.correlationId, now: this.d.clock(), payload: { paymentId: o.payment_id, refundId: `ret-${orderId}`, amount: o.total_cents, currency: String(o.currency).trim(), restock: itemReceived } });
    });
    await this.audit(ctx.userId ?? "admin", "order.approve_return", orderId, { itemReceived }, ctx.correlationId);
    return { status: "REFUND_REQUESTED", refund: "requested" };
  }

  /* ---------------- queries ---------------- */
  private async ownedOrder(ctx: UserCtx, orderId: string) {
    const id = /^[0-9a-f-]{36}$/.test(orderId) ? orderId : "00000000-0000-0000-0000-000000000000";
    const o = (await this.pool.query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
    if (!o || (ctx.role !== "admin" && o.user_id !== ctx.userId)) throw new HttpError(404, "not_found"); // 404, not 403: no enumeration
    return o;
  }
  async getOrder(ctx: UserCtx, orderId: string) {
    const o = await this.ownedOrder(ctx, orderId);
    const items = (await this.pool.query("SELECT variant_id AS \"variantId\", product_name AS name, sku, qty, unit_price_cents AS \"unitPriceCents\" FROM order_items WHERE order_id = $1", [o.id])).rows;
    const events = (await this.pool.query("SELECT from_status AS \"from\", to_status AS \"to\", reason, at FROM order_events WHERE order_id = $1 ORDER BY id", [o.id])).rows;
    return { id: o.id, status: o.status, subtotalCents: o.subtotal_cents, discountCents: o.discount_cents, totalCents: o.total_cents, currency: String(o.currency).trim(), createdAt: o.created_at, items, events };
  }
  async listOrders(ctx: UserCtx) {
    const rows = ctx.role === "admin" && ctx.mfa
      ? (await this.pool.query("SELECT id, user_id, status, total_cents, currency, created_at FROM orders ORDER BY created_at DESC LIMIT 200")).rows
      : (await this.pool.query("SELECT id, user_id, status, total_cents, currency, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [this.uid(ctx)])).rows;
    return rows.map((r) => ({ id: r.id, status: r.status, totalCents: r.total_cents, currency: String(r.currency).trim(), createdAt: r.created_at, userId: ctx.role === "admin" ? r.user_id : undefined }));
  }
  /** Used by Payment to size the intent. Server-side values only. */
  async getPayable(token: string, orderId: string): Promise<PayableOrder> {
    const ctx = await this.guard(token, "order:read_payable");
    const o = await this.ownedOrder(ctx.role === "system" ? { ...ctx, role: "admin" } : ctx, orderId);
    return { orderId: o.id, userId: o.user_id, totalCents: o.total_cents, currency: String(o.currency).trim(), status: o.status };
  }
  async createCoupon(ctx: UserCtx, i: { code: string; percentOff: number; maxUses: number; expiresAt?: string }) {
    this.adminOnly(ctx);
    await this.pool.query("INSERT INTO coupons(code, percent_off, max_uses, expires_at) VALUES ($1,$2,$3,$4)", [i.code, i.percentOff, i.maxUses, i.expiresAt ?? null]);
    await this.audit(ctx.userId ?? "admin", "coupon.create", i.code, i, ctx.correlationId);
  }
  /** SSE support: ownership-checked subscription. */
  async watch(ctx: UserCtx, orderId: string, cb: (status: string) => void) {
    const o = await this.ownedOrder(ctx, orderId);
    const l = (s: string) => cb(s); this.statusBus.on(orderId, l);
    return { initial: o.status as string, close: () => this.statusBus.off(orderId, l) };
  }
  /** "paid but order not PAID" cross-check (feeds an alert). */
  async countNotPaid(orderIds: string[]) {
    if (!orderIds.length) return 0;
    return Number((await this.pool.query("SELECT count(*) FROM orders WHERE id = ANY($1::uuid[]) AND status = 'PENDING'", [orderIds])).rows[0].count);
  }

  /* ---------------- event consumers ---------------- */
  private async quarantine(e: AnyEvent, reason: string): Promise<never> {
    await this.pool.query("INSERT INTO quarantine(event_id, order_id, reason, event) VALUES ($1,$2,$3,$4)", [e.eventId, e.orderId, reason, JSON.stringify(e)]);
    throw new QuarantineError(reason);
  }

  async handle(e: AnyEvent) {
    if (e.topic === "payment.success") return this.onPaymentSuccess(e);
    if (e.topic === "payment.failed") {
      const done = await withTx(this.pool, async (c) => {
        if (!(await markProcessed(c, e.eventId))) return false;
        const cur = (await c.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [e.orderId])).rows[0];
        if (!cur || cur.status !== "PENDING") return false;
        await this.transition(c, e.orderId, "CANCELLED", { reason: "payment_failed", actor: "payment", sourceEventId: e.eventId });
        await this.releaseCoupon(c, e.orderId);
        await emit(c, "order", this.d.eventKey, "order.cancelled", { orderId: e.orderId, correlationId: e.correlationId, now: this.d.clock(), payload: { reason: "payment_failed", refundRequired: false } });
        return true;
      });
      if (done) this.notify(e.orderId, "CANCELLED");
    } else if (e.topic === "refund.succeeded") {
      const done = await withTx(this.pool, async (c) => {
        if (!(await markProcessed(c, e.eventId))) return false;
        const cur = (await c.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [e.orderId])).rows[0];
        if (cur?.status !== "REFUND_REQUESTED") return false; // cancellation refunds leave the order CANCELLED
        await this.transition(c, e.orderId, "REFUNDED", { reason: "refund_succeeded", actor: "payment", sourceEventId: e.eventId });
        return true;
      });
      if (done) this.notify(e.orderId, "REFUNDED");
    }
  }

  /** PENDING -> PAID only with a verified payment: it must exist, belong to this order, be captured, and match amount + currency. */
  private async onPaymentSuccess(e: Extract<AnyEvent, { topic: "payment.success" }>) {
    const o = (await this.pool.query("SELECT * FROM orders WHERE id = $1", [/^[0-9a-f-]{36}$/.test(e.orderId) ? e.orderId : "00000000-0000-0000-0000-000000000000"])).rows[0];
    if (!o) throw new Error("order_not_found_yet"); // race: event can outrun the order tx; retry with backoff, then DLQ
    if (o.status === "PAID" && o.payment_id === e.payload.paymentId) return; // already applied
    const sys = this.sysCtx(o.user_id, e.correlationId);
    const pay = await this.payments.getPayment(await this.tok("payment", "payment:read", sys), e.payload.paymentId);
    if (!pay) return this.quarantine(e, "payment_not_found");
    const cur = String(o.currency).trim();
    if (pay.orderId !== o.id || pay.status !== "captured" || pay.amountCents !== o.total_cents || pay.currency !== cur || e.payload.total.amount !== o.total_cents || e.payload.total.currency !== cur)
      return this.quarantine(e, "amount_or_payment_mismatch");

    if (o.status === "CANCELLED") { // paid after cancellation/expiry: money must go back
      await withTx(this.pool, async (c) => {
        if (!(await markProcessed(c, e.eventId))) return;
        await c.query("INSERT INTO order_events(order_id, from_status, to_status, reason, actor, source_event_id) VALUES ($1,'CANCELLED','CANCELLED','late_payment_auto_refund','payment',$2)", [o.id, e.eventId]);
        await emit(c, "order", this.d.eventKey, "refund.requested", { orderId: o.id, correlationId: e.correlationId, now: this.d.clock(), payload: { paymentId: e.payload.paymentId, refundId: `late-${o.id}`, amount: o.total_cents, currency: cur, restock: false } });
      });
      return;
    }
    if (o.status !== "PENDING") return this.quarantine(e, `order_not_pending:${o.status}`);

    const committed = await this.catalog.commit(await this.tok("catalog", "catalog:commit", sys), o.id);
    if (committed === "expired") { // reservation lapsed before payment landed: cancel and auto-refund
      await withTx(this.pool, async (c) => {
        if (!(await markProcessed(c, e.eventId))) return;
        await this.transition(c, o.id, "CANCELLED", { reason: "reservation_expired_after_payment", actor: "system", sourceEventId: e.eventId });
        await this.releaseCoupon(c, o.id);
        await emit(c, "order", this.d.eventKey, "order.cancelled", { orderId: o.id, correlationId: e.correlationId, now: this.d.clock(), payload: { reason: "reservation_expired", refundRequired: true } });
        await emit(c, "order", this.d.eventKey, "refund.requested", { orderId: o.id, correlationId: e.correlationId, now: this.d.clock(), payload: { paymentId: e.payload.paymentId, refundId: `exp-${o.id}`, amount: o.total_cents, currency: cur, restock: false } });
      });
      this.notify(o.id, "CANCELLED"); return;
    }
    const done = await withTx(this.pool, async (c) => {
      if (!(await markProcessed(c, e.eventId))) return false;
      await this.transition(c, o.id, "PAID", { reason: "payment_success", actor: "payment", sourceEventId: e.eventId, paymentId: e.payload.paymentId });
      await emit(c, "order", this.d.eventKey, "order.success", { orderId: o.id, correlationId: e.correlationId, now: this.d.clock(), payload: { userId: o.user_id, email: o.email, paymentId: e.payload.paymentId, total: { amount: o.total_cents, currency: cur } } });
      return true;
    });
    if (done) this.notify(o.id, "PAID");
  }
}
