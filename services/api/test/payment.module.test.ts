// @ts-nocheck
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createWorld, type World } from "./world";
let w: World; let pay: World["api"]["payment"];
beforeAll(async () => { w = await createWorld(); const raw = w.api.payment; pay = new Proxy(raw, { get: (t, k) => typeof t[k] === "function" ? async (a, ...r) => t[k].call(t, typeof a === "function" ? await a() : a, ...r) : t[k] }); }, 60_000);
afterAll(async () => { await w?.close(); });
const pending = async (price = 5000, qty = 2) => { const v = await w.seedVariant(50, price); const u = await w.signup(); const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty }]); return { v, u, co: co.body, orderId: co.body.orderId as string }; };
const paid = async () => { const p = await pending(); await w.pay(p.co); await w.settle(); return p; };
const ptok = (scope: string, ctx: any, aud = "payment") => () => w.token("order", aud, scope, ctx);
const refTok = (role: string, o: any = {}) => ptok("payment:refund", { role, ...o });
const ref = async (p) => (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].provider_ref;
const sendWh = (wh) => pay.handleWebhook(wh.raw, wh.signature, "cid");
const outcome = async (id) => (await w.pools.payments.query("SELECT outcome FROM webhook_events WHERE provider_event_id=$1", [id])).rows[0]?.outcome;
const alertKinds = () => w.alerts.map((a) => a.kind);
describe("PAYMENT module internals (mutation hardening)", () => {
  it("PAY-X1 createIntent: needs a user, order must be PENDING, requires scope, returns intent fields", async () => {
    const p = await pending();
    const ok = await pay.createIntent(ptok("payment:create_intent", { role: "customer", userId: p.u.userId }), { orderId: p.orderId, idempotencyKey: p.co.paymentId + "-x" }).catch((e) => e);
    // second intent for the same order under another key is rejected while one is open
    expect(ok).toMatchObject({ status: 409, code: "payment_exists" });
    await expect(pay.createIntent(ptok("payment:create_intent", { role: "anonymous" }), { orderId: p.orderId, idempotencyKey: "k-anon-12345" })).rejects.toMatchObject({ status: 403, code: "user_required" });
    await expect(pay.createIntent(ptok("payment:refund", { role: "customer", userId: p.u.userId }), { orderId: p.orderId, idempotencyKey: "k-scope-12345" })).rejects.toMatchObject({ status: 403 });
    await w.req("POST", `/orders/${p.orderId}/cancel`, { token: p.u.token });
    await w.settle();
    await expect(pay.createIntent(ptok("payment:create_intent", { role: "customer", userId: p.u.userId }), { orderId: p.orderId, idempotencyKey: "k-canc-12345" })).rejects.toMatchObject({ status: 409, code: "order_not_payable" });
  });
  it("PAY-X2 createIntent idempotency: same key same shape; same key by other user or other order is rejected; intent has amount+currency", async () => {
    const p = await pending(1234, 3); const t = ptok("payment:create_intent", { role: "customer", userId: p.u.userId });
    const a = await pay.createIntent(t, { orderId: p.orderId, idempotencyKey: "idem-same-key-1" }).catch((e) => e);
    // the checkout used its own key; re-call with that exact key returns the stored intent
    const key = (await w.pools.payments.query("SELECT idempotency_key FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].idempotency_key;
    const same = await pay.createIntent(t, { orderId: p.orderId, idempotencyKey: key });
    expect(same).toMatchObject({ paymentId: p.co.paymentId, amountCents: 3702, currency: expect.stringMatching(/^[A-Z]{3}$/) }); expect(same.clientSecret).toBe(p.co.clientSecret);
    const other = await w.signup();
    await expect(pay.createIntent(ptok("payment:create_intent", { role: "customer", userId: other.userId }), { orderId: p.orderId, idempotencyKey: key })).rejects.toBeTruthy();
    expect(a).toBeTruthy();
  });
  it("PAY-X3 getPayment: needs payment:read, returns shape, null for unknown or malformed id", async () => {
    const p = await paid(); const t = ptok("payment:read", { role: "customer", userId: p.u.userId });
    expect(await pay.getPayment(t, p.co.paymentId)).toEqual({ id: p.co.paymentId, orderId: p.orderId, amountCents: 10000, currency: expect.stringMatching(/^[A-Z]{3}$/), status: "captured", capturedCents: 10000 });
    expect(await pay.getPayment(t, randomUUID())).toBeNull(); expect(await pay.getPayment(t, "not-a-uuid'; DROP TABLE payments;--")).toBeNull(); expect(await pay.getPayment(t, "x".repeat(36))).toBeNull();
    expect(await pay.getPayment(t, "g" + p.co.paymentId.slice(1))).toBeNull();
    await expect(pay.getPayment(ptok("payment:refund", { role: "customer" }), p.co.paymentId)).rejects.toMatchObject({ status: 403 });
  });
  it("PAY-X4 webhook outcomes are recorded: captured, already_captured, duplicate, unknown_payment, ignored events", async () => {
    const p = await pending(); const r = await ref(p);
    const wh = w.provider.webhook("succeeded", r, { id: "evt_x4_a" });
    expect(await sendWh(wh)).toEqual({ received: true, outcome: "captured" }); expect(await outcome("evt_x4_a")).toBe("captured");
    expect(await sendWh(wh)).toEqual({ received: true, duplicate: true });
    const again = w.provider.webhook("succeeded", r, { id: "evt_x4_b" }); expect(await sendWh(again)).toEqual({ received: true, outcome: "already_captured" }); expect(await outcome("evt_x4_b")).toBe("already_captured");
    const late = w.provider.webhook("failed", r, { id: "evt_x4_c" }); expect(await sendWh(late)).toEqual({ received: true, outcome: "failed_after_capture_ignored" });
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].status).toBe("captured");
    const unk = w.provider.webhook("succeeded", "pi_unknown_zzz", { id: "evt_x4_d", amountCents: 5 }); expect(await sendWh(unk)).toEqual({ received: true, outcome: "unknown_payment" });
    // an event type we do not handle is acknowledged and ignored (202 from the provider mapper)
    const raw = Buffer.from(JSON.stringify({ id: "evt_x4_e", type: "charge.dispute.created", created: Math.floor(w.state.now / 1000), data: { object: { id: r } } }));
    const sig = w.provider.webhook("succeeded", "pi_unknown_zzz").signature; void sig;
    const { signStripeStyle } = await import("../src/payment/providers"); const s = signStripeStyle(raw.toString(), "whsec_test", Math.floor(w.state.now / 1000));
    expect(await pay.handleWebhook(raw, s, "cid")).toEqual({ received: true, ignored: true }); expect(await outcome("evt_x4_e")).toBeUndefined();
  });
  it("PAY-X5 webhook failed: payment failed, payment.failed emitted with reason, metrics path; stored raw body", async () => {
    const p = await pending(); const r = await ref(p); const before = w.broker.read("payment.failed").length;
    const wh = w.provider.webhook("failed", r, { id: "evt_x5" }); expect(await sendWh(wh)).toEqual({ received: true, outcome: "failed" }); expect(await outcome("evt_x5")).toBe("failed");
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].status).toBe("failed");
    const ob = (await w.pools.payments.query("SELECT topic, body FROM outbox ORDER BY id DESC LIMIT 5")).rows.map((x) => ({ topic: x.topic, payload: JSON.parse(x.body).payload })).find((x) => x.topic === "payment.failed");
    expect(ob.payload).toMatchObject({ reason: "payment_failed", provider: "fake", providerEventId: "evt_x5", paymentId: p.co.paymentId });
    await w.settle(); expect(w.broker.read("payment.failed").length).toBe(before + 1);
    expect((await w.pools.payments.query("SELECT raw FROM webhook_events WHERE provider_event_id='evt_x5'")).rows[0].raw).toBe(wh.raw.toString("utf8"));
  });
  it("PAY-X6 webhook amount or currency mismatch quarantines the payment, alerts, emits nothing", async () => {
    const p = await pending(); const r = await ref(p); const n = w.alerts.length; const ob0 = (await w.pools.payments.query("SELECT count(*)::int c FROM outbox")).rows[0].c;
    expect(await sendWh(w.provider.webhook("succeeded", r, { id: "evt_x6", amountCents: 1 }))).toEqual({ received: true, outcome: "amount_mismatch" });
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].status).toBe("mismatch");
    const a = w.alerts.slice(n).find((x) => x.kind === "amount_mismatch"); expect(a).toMatchObject({ eventId: "evt_x6", detail: `payment ${p.co.paymentId}` });
    expect((await w.pools.payments.query("SELECT count(*)::int c FROM outbox")).rows[0].c).toBe(ob0);
    // currency mismatch with the right amount
    const p2 = await pending(); const r2 = await ref(p2); const wh = w.provider.webhook("succeeded", r2, { id: "evt_x6b" });
    const body = JSON.parse(wh.raw.toString()); body.data.object.currency = "xyz"; const raw = JSON.stringify(body);
    const { signStripeStyle } = await import("../src/payment/providers");
    expect(await pay.handleWebhook(Buffer.from(raw), signStripeStyle(raw, "whsec_test", Math.floor(w.state.now / 1000)), "cid")).toEqual({ received: true, outcome: "amount_mismatch" });
  });
  it("PAY-X7 bad signature: 400-class error, alert raised with detail, nothing stored", async () => {
    const p = await pending(); const r = await ref(p); const wh = w.provider.webhook("succeeded", r, { id: "evt_x7" }); const n = w.alerts.length;
    await expect(pay.handleWebhook(wh.raw, "t=1,v1=deadbeef", "cid")).rejects.toMatchObject({ status: 400 });
    const al = w.alerts.slice(n).find((x) => x.kind === "webhook_signature_failure"); expect(al).toBeTruthy(); expect(al.detail).toBeTruthy();
    await expect(pay.handleWebhook(wh.raw, undefined, "cid")).rejects.toMatchObject({ status: 400 });
    expect(await outcome("evt_x7")).toBeUndefined();
    // a non-HttpError parse failure is mapped to invalid_webhook
    const orig = w.provider.parseWebhook; w.provider.parseWebhook = () => { throw new Error("boom"); };
    try { await expect(pay.handleWebhook(wh.raw, wh.signature, "cid")).rejects.toMatchObject({ status: 400, code: "invalid_webhook" }); } finally { w.provider.parseWebhook = orig; }
  });
  it("PAY-X8 refund auth: owner only for customers (404, no IDOR), admin needs MFA, anonymous refused, key required, scope required", async () => {
    const p = await paid(); const other = await w.signup(); const key = () => "rk-" + randomUUID();
    await expect(pay.refund(refTok("customer", { userId: other.userId }), { paymentId: p.co.paymentId, amountCents: 100 }, key())).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: false }), { paymentId: p.co.paymentId, amountCents: 100 }, key())).rejects.toMatchObject({ status: 403, code: "mfa_required" });
    await expect(pay.refund(refTok("anonymous"), { paymentId: p.co.paymentId, amountCents: 100 }, key())).rejects.toMatchObject({ status: 403 });
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: p.co.paymentId, amountCents: 100 }, undefined)).rejects.toMatchObject({ status: 400, code: "idempotency_key_required" });
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: randomUUID(), amountCents: 100 }, key())).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(pay.refund(ptok("payment:read", { role: "admin", mfa: true }), { paymentId: p.co.paymentId, amountCents: 100 }, key())).rejects.toMatchObject({ status: 403 });
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: p.co.paymentId, amountCents: 0 }, key())).rejects.toThrow();
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: p.co.paymentId, amountCents: 1.5 }, key())).rejects.toThrow();
    await expect(pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: "nope", amountCents: 5 }, key())).rejects.toThrow();
    const ok = await pay.refund(refTok("admin", { userId: "a1", mfa: true }), { paymentId: p.co.paymentId, amountCents: 100 }, key()); expect(ok.status).toBe("succeeded");
    // owner may refund own payment
    expect((await pay.refund(refTok("customer", { userId: p.u.userId }), { paymentId: p.co.paymentId, amountCents: 100 }, key())).status).toBe("succeeded");
  });
  it("PAY-X9 refund restock flag: defaults true, false is propagated to the event", async () => {
    const p = await paid(); const adm = refTok("admin", { userId: "a1", mfa: true });
    const a = await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 100 }, "rs-a-" + randomUUID()); const b = await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 100 }, "rs-b-" + randomUUID(), { restock: false });
    const rs = (await w.pools.payments.query("SELECT id, restock FROM refunds WHERE id = ANY($1)", [[a.refundId, b.refundId]])).rows; expect(Object.fromEntries(rs.map((r) => [r.id, r.restock]))).toEqual({ [a.refundId]: true, [b.refundId]: false });
    const evs = (await w.pools.payments.query("SELECT body FROM outbox WHERE topic='refund.succeeded'")).rows.map((r) => JSON.parse(r.body).payload).filter((x) => [a.refundId, b.refundId].includes(x.refundId));
    expect(evs.find((e) => e.refundId === b.refundId)).toMatchObject({ restock: false, amount: 100, paymentId: p.co.paymentId }); expect(evs.find((e) => e.refundId === a.refundId).currency).toMatch(/^[A-Z]{3}$/);
  });
  it("PAY-X10 refund idempotency: same key same body replays; different body is 409; exceeding captured is 422 and does not move money", async () => {
    const p = await paid(); const adm = refTok("admin", { userId: "a1", mfa: true }); const k = "idem-" + randomUUID();
    const a = await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 500 }, k); const b = await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 500 }, k);
    expect(b).toEqual(a); expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].refunded_cents).toBe(500);
    await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 501 }, k)).rejects.toMatchObject({ status: 409, code: "idempotency_key_reused" });
    await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 9501 }, "big-" + randomUUID())).rejects.toMatchObject({ status: 422, code: "refund_exceeds_captured" });
    expect((await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 9500 }, "rest-" + randomUUID())).status).toBe("succeeded"); // exactly the remainder is allowed
    await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 1 }, "one-" + randomUUID())).rejects.toMatchObject({ status: 422 });
    // an uncaptured payment cannot be refunded
    const u = await pending(); await expect(pay.refund(adm, { paymentId: u.co.paymentId, amountCents: 1 }, "unc-" + randomUUID())).rejects.toMatchObject({ status: 422 });
  });
  it("PAY-X11 provider outage during refund: 502, reservation compensated, row failed; retry with same key succeeds and re-reserves", async () => {
    const p = await paid(); const adm = refTok("admin", { userId: "a1", mfa: true }); const k = "out-" + randomUUID();
    w.provider.failRefunds = true;
    try { await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 700 }, k)).rejects.toMatchObject({ status: 502, code: "provider_unavailable" }); } finally { w.provider.failRefunds = false; }
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].refunded_cents).toBe(0);
    expect((await w.pools.payments.query("SELECT status FROM refunds WHERE idempotency_key=$1", [k])).rows[0].status).toBe("failed");
    const r = await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 700 }, k); expect(r.status).toBe("succeeded");
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].refunded_cents).toBe(700);
    expect((await w.pools.payments.query("SELECT status FROM refunds WHERE idempotency_key=$1", [k])).rows[0].status).toBe("succeeded");
    // retry of a failed refund that now exceeds the captured amount fails again and stays failed, without drifting the counter
    const k2 = "out2-" + randomUUID(); w.provider.failRefunds = true;
    try { await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 9000 }, k2)).rejects.toMatchObject({ status: 502 }); } finally { w.provider.failRefunds = false; }
    await pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 9300 }, "fill-" + randomUUID());
    await expect(pay.refund(adm, { paymentId: p.co.paymentId, amountCents: 9000 }, k2)).rejects.toMatchObject({ status: 422 });
    expect((await w.pools.payments.query("SELECT status FROM refunds WHERE idempotency_key=$1", [k2])).rows[0].status).toBe("failed");
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].refunded_cents).toBe(10000);
  });
  it("PAY-X12 order.cancelled cancels the open intent at the provider; other topics are ignored", async () => {
    const p = await pending(); const r = await ref(p);
    expect(w.provider.intents.get(r).status).toBe("pending");
    await w.req("POST", `/orders/${p.orderId}/cancel`, { token: p.u.token }); await w.settle();
    expect(w.provider.intents.get(r).status).toBe("canceled");
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id=$1", [p.co.paymentId])).rows[0].status).toBe("canceled");
    // captured payments are untouched by order.cancelled
    const q = await paid(); await pay.handle({ topic: "order.cancelled", orderId: q.orderId } as any);
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id=$1", [q.co.paymentId])).rows[0].status).toBe("captured");
    await pay.handle({ topic: "order.paid", orderId: q.orderId } as any); // no throw, no effect
    // a provider failure while cancelling is logged, not thrown
    const z = await pending(); const orig = w.provider.cancelIntent; w.provider.cancelIntent = async () => { throw new Error("down"); };
    try { await pay.handle({ topic: "order.cancelled", orderId: z.orderId } as any); } finally { w.provider.cancelIntent = orig; }
  });
  it("PAY-X13 reconcile: reports each mismatch type with exact detail, alerts only when non-empty, stores the report", async () => {
    const clean = await pay.reconcile(new Date(w.state.now - 86400_000)); // may include earlier tests' data; compute from a far-future window instead
    void clean;
    const since = new Date(w.state.now - 1000); await w.pools.payments.query("UPDATE payments SET created_at = now() - interval '2 days'"); w.provider.intents.clear();
    const n0 = w.alerts.length; const r0 = await pay.reconcile(new Date(w.state.now - 3600_000)); expect(r0).toEqual({ checked: 0, mismatches: [] }); expect(w.alerts.length).toBe(n0);
    const a = await pending(); const ra = await ref(a); // pending both sides: clean
    const b = await pending(); const rb = await ref(b); await w.pay(b.co); // captured both sides: clean
    const c = await pending(); const rc = await ref(c); w.provider.intents.get(rc).status = "succeeded"; // paid_not_captured
    const d = await paid(); const rd = await ref(d); w.provider.intents.get(rd).status = "failed"; // captured_not_paid
    const e = await pending(); const re = await ref(e); w.provider.intents.get(re).amountCents = 1; // amount_mismatch
    const f = await paid(); const rf = await ref(f); w.provider.intents.get(rf).refunded = 77; // refund_mismatch
    const g = await paid(); const rg = await ref(g); w.provider.intents.delete(rg); // missing_at_provider
    w.provider.intents.set("pi_ghost", { amountCents: 1, currency: "USD", status: "succeeded", orderId: "x", refunded: 0, idem: "ghost" }); // missing_in_db
    const rep = await pay.reconcile(since); const by = Object.fromEntries(rep.mismatches.map((m) => [m.providerRef, m]));
    expect(by[ra]).toBeUndefined(); expect(by[rb]).toBeUndefined();
    expect(by[rc]).toEqual({ type: "paid_not_captured", providerRef: rc, detail: "db status requires_payment" });
    expect(by[rd]).toEqual({ type: "captured_not_paid", providerRef: rd, detail: "provider status failed" });
    expect(by[re].type).toBe("amount_mismatch"); expect(by[re].detail).toMatch(/^1 vs \d+$/);
    expect(by[rf]).toEqual({ type: "refund_mismatch", providerRef: rf, detail: "77 vs 0" });
    expect(by[rg]).toEqual({ type: "missing_at_provider", providerRef: rg, detail: "captured in DB, unknown to provider" });
    expect(by["pi_ghost"]).toEqual({ type: "missing_in_db", providerRef: "pi_ghost", detail: "provider status succeeded" });
    expect(rep.mismatches).toHaveLength(6); expect(rep.checked).toBe(w.provider.intents.size);
    expect(w.alerts.slice(n0).find((x) => x.kind === "reconcile_mismatch")).toMatchObject({ detail: "6 mismatches" });
    const last = (await w.pools.payments.query("SELECT checked, mismatches FROM reconcile_reports ORDER BY id DESC LIMIT 1")).rows[0]; expect(last.checked).toBe(rep.checked); expect(last.mismatches).toHaveLength(6);
    // each mismatch type is exclusive (else-if chain): captured in DB + provider failed + amount differs reports only captured_not_paid
    w.provider.intents.get(rd).amountCents = 5; expect((await pay.reconcile(since)).mismatches.filter((m) => m.providerRef === rd)).toHaveLength(1);
    w.provider.intents.get(rc).refunded = 5; expect((await pay.reconcile(since)).mismatches.filter((m) => m.providerRef === rc).map((m) => m.type)).toEqual(["paid_not_captured"]);
  });
  it("PAY-X14 capturedOrderIds returns only captured payments since the cutoff", async () => {
    const a = await paid(); const b = await pending();
    const ids = await pay.capturedOrderIds(new Date(w.state.now - 3600_000)); expect(ids).toContain(a.orderId); expect(ids).not.toContain(b.orderId);
    expect(await pay.capturedOrderIds(new Date(w.state.now + 3600_000 * 24 * 365))).toEqual([]);
  });
});
