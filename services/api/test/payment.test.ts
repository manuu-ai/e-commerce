import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signEvent } from "@platform/kit";
import { createEvent } from "@platform/contracts";
import { createWorld, type World } from "./world";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

const pending = async (price = 5000, qty = 2) => {
  const v = await w.seedVariant(20, price); const u = await w.signup();
  const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty }]);
  return { v, u, co: co.body, orderId: co.body.orderId as string };
};
const published = (topic: string) => w.broker.read(topic).length;
const paid = async () => { const p = await pending(); await w.pay(p.co); await w.settle(); return p; };

describe("PAYMENT / WEBHOOK", () => {
  it("PAY-P1 valid signed webhook publishes payment.success exactly once", async () => {
    const p = await pending(); const before = published("payment.success");
    const r = await w.pay(p.co); expect(r.status).toBe(200);
    await w.settle();
    expect(published("payment.success")).toBe(before + 1);
    expect(await w.orderStatus(p.orderId)).toBe("PAID");
    expect((await w.pools.payments.query("SELECT status, captured_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0]).toEqual({ status: "captured", captured_cents: 10000 });
  });
  it("PAY-P2 refund within captured amount (partial then remainder)", async () => {
    const p = await paid(); const a = await w.admin();
    const r1 = await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "r-1" }, body: { amountCents: 3000 } });
    expect(r1.status).toBe(200); expect(r1.body.status).toBe("succeeded");
    const r2 = await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "r-2" }, body: { amountCents: 7000 } });
    expect(r2.status).toBe(200);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(10000);
    expect((await w.pools.identity.query("SELECT 1 FROM audit_log WHERE action = 'payment.refund'")).rowCount).toBeGreaterThanOrEqual(2);
  });
  it("PAY-P3 same Idempotency-Key returns the same intent (no second charge object)", async () => {
    const v = await w.seedVariant(20); const u = await w.signup();
    const a = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], {}, "dup");
    const b = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], {}, "dup");
    expect(b.body.paymentId).toBe(a.body.paymentId); expect(b.body.clientSecret).toBe(a.body.clientSecret);
    expect((await w.pools.payments.query("SELECT count(*) FROM payments WHERE order_id = $1", [a.body.orderId])).rows[0].count).toBe("1");
  });
  it("PAY-N1 invalid signature 400, no event published, no state change", async () => {
    const p = await pending(); const before = published("payment.success");
    const wh = w.provider.webhook("succeeded", (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref);
    const bad = wh.signature.replace(/v1=.{6}/, "v1=000000");
    const r = await w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": bad, "content-type": "application/json" } });
    expect(r.status).toBe(400); await w.settle();
    expect(published("payment.success")).toBe(before); expect(await w.orderStatus(p.orderId)).toBe("PENDING");
    expect((await w.pools.payments.query("SELECT count(*) FROM webhook_events")).rows[0].count).not.toBe(undefined);
    expect(w.alerts.some((a) => a.kind === "webhook_signature_failure")).toBe(true);
  });
  it("PAY-N1b tampered body with a valid-looking signature header is rejected (signature is over the RAW body)", async () => {
    const p = await pending(); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref;
    const wh = w.provider.webhook("succeeded", ref);
    const tampered = Buffer.from(wh.raw.toString().replace(/"amount":\d+/, '"amount":1'));
    expect((await w.req("POST", "/webhooks/payment", { raw: tampered, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } })).status).toBe(400);
    expect(await w.orderStatus(p.orderId)).toBe("PENDING");
  });
  it("PAY-N2 missing signature rejected", async () => {
    const p = await pending(); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref;
    const wh = w.provider.webhook("succeeded", ref);
    expect((await w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "content-type": "application/json" } })).status).toBe(400);
    await w.settle(); expect(await w.orderStatus(p.orderId)).toBe("PENDING");
  });
  it("PAY-N3 stale timestamp (replay) rejected", async () => {
    const p = await pending(); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref;
    const wh = w.provider.webhook("succeeded", ref, { at: new Date(w.state.now - 6 * 60_000) });
    const r = await w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } });
    expect(r.status).toBe(400); expect(r.body.error).toBe("stale_timestamp");
    await w.settle(); expect(await w.orderStatus(p.orderId)).toBe("PENDING");
  });
  it("PAY-N4 the same webhook sent 5 times causes exactly one effect (one event, one charge record, one email, one transition)", async () => {
    const p = await pending(); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref;
    const wh = w.provider.webhook("succeeded", ref, { id: "evt_replay" }); const emailsBefore = w.emailProvider.count; const ev = published("payment.success");
    const rs = []; for (let i = 0; i < 5; i++) rs.push(await w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } }));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    await w.settle();
    expect(published("payment.success")).toBe(ev + 1);
    expect(w.emailProvider.count).toBe(emailsBefore + 1);
    expect((await w.pools.orders.query("SELECT count(*) FROM order_events WHERE order_id = $1 AND to_status = 'PAID'", [p.orderId])).rows[0].count).toBe("1");
    expect((await w.pools.payments.query("SELECT captured_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].captured_cents).toBe(10000);
    expect((await w.pools.payments.query("SELECT count(*) FROM webhook_events WHERE provider_event_id = 'evt_replay'")).rows[0].count).toBe("1");
  });
  it("PAY-N4b 5 concurrent identical webhooks also yield one effect", async () => {
    const p = await pending(); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].provider_ref;
    const wh = w.provider.webhook("succeeded", ref, { id: "evt_conc" }); const ev = published("payment.success");
    await Promise.all(Array.from({ length: 5 }, () => w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } })));
    await w.settle(); expect(published("payment.success")).toBe(ev + 1); expect(await w.orderStatus(p.orderId)).toBe("PAID");
  });
  it("PAY-N5a webhook amount differs from our record -> quarantined (payment 'mismatch'), no payment.success, alert", async () => {
    const p = await pending(); const ev = published("payment.success"); const alerts = w.alerts.length;
    const r = await w.pay(p.co, "succeeded", { amountCents: 100 }); expect(r.status).toBe(200);
    await w.settle();
    expect(published("payment.success")).toBe(ev); expect(await w.orderStatus(p.orderId)).toBe("PENDING");
    expect((await w.pools.payments.query("SELECT status FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].status).toBe("mismatch");
    expect(w.alerts.length).toBeGreaterThan(alerts);
  });
  it("PAY-N5b forged payment.success with wrong amount (even correctly signed) is quarantined to DLQ + alert; order stays PENDING", async () => {
    const p = await pending(); const alerts = w.alerts.length;
    const forged = signEvent(createEvent("payment.success", { orderId: p.orderId, correlationId: "x", payload: { paymentId: p.co.paymentId, provider: "fake", providerEventId: "evt_f", total: { amount: 1, currency: "USD" } } }), w.eventKeys.payment);
    await w.broker.publish("payment", "payment.success", p.orderId, JSON.stringify(forged));
    await w.settle();
    expect(await w.orderStatus(p.orderId)).toBe("PENDING");
    expect(w.broker.read("payment.success.dlq").some((m) => m.value.includes(forged.eventId))).toBe(true);
    expect((await w.pools.orders.query("SELECT reason FROM quarantine WHERE order_id = $1", [p.orderId])).rows[0].reason).toBe("amount_or_payment_mismatch");
    expect(w.alerts.slice(alerts).some((a) => a.kind === "quarantined_event")).toBe(true);
  });
  it("PAY-N5c payment.success referencing a payment that does not exist is quarantined", async () => {
    const p = await pending();
    const forged = signEvent(createEvent("payment.success", { orderId: p.orderId, correlationId: "x", payload: { paymentId: "11111111-1111-4111-8111-111111111111", provider: "fake", providerEventId: "evt_g", total: { amount: 10000, currency: "USD" } } }), w.eventKeys.payment);
    await w.broker.publish("payment", "payment.success", p.orderId, JSON.stringify(forged)); await w.settle();
    expect(await w.orderStatus(p.orderId)).toBe("PENDING");
    expect((await w.pools.orders.query("SELECT reason FROM quarantine WHERE order_id = $1", [p.orderId])).rows[0].reason).toBe("payment_not_found");
  });
  it("PAY-N6 webhook for an unknown payment is stored and acknowledged with no effect", async () => {
    const ev = published("payment.success"); const wh = w.provider.webhook("succeeded", "pi_does_not_exist", { id: "evt_unknown", amountCents: 100 });
    const r = await w.req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } });
    expect(r.status).toBe(200); expect(r.body.outcome).toBe("unknown_payment"); await w.settle();
    expect(published("payment.success")).toBe(ev);
  });
  it("PAY-N7 direct call to the Payment module / internal endpoint without a service token -> 401", async () => {
    await expect(w.api.payment.createIntent("", { orderId: "x", idempotencyKey: "k" })).rejects.toMatchObject({ status: 401 });
    await expect(w.api.payment.refund("garbage.token.value", {}, "k")).rejects.toMatchObject({ status: 401 });
    await expect(w.api.payment.getPayment("", "x")).rejects.toMatchObject({ status: 401 });
  });
  it("PAY-N8 service token with the wrong audience is rejected", async () => {
    const t = await w.token("order", "catalog", "payment:read", { userId: "u" }); // aud=catalog, presented to payment
    await expect(w.api.payment.getPayment(t, "x")).rejects.toMatchObject({ status: 401 });
  });
  it("PAY-N9 expired service token is rejected", async () => {
    const t = await w.token("order", "payment", "payment:read", { userId: "u" }, new Date(w.state.now - 120_000));
    await expect(w.api.payment.getPayment(t, "x")).rejects.toMatchObject({ status: 401 });
  });
  it("PAY-N10 replayed jti is rejected", async () => {
    const t = await w.token("order", "payment", "payment:read", { userId: "u" });
    await w.api.payment.getPayment(t, "11111111-1111-4111-8111-111111111111");
    await expect(w.api.payment.getPayment(t, "11111111-1111-4111-8111-111111111111")).rejects.toMatchObject({ status: 401, code: "token_replayed" });
  });
  it("PAY-N10b token with insufficient scope is 403; token signed by an unknown issuer is 401", async () => {
    await expect(w.api.payment.getPayment(await w.token("order", "payment", "catalog:price", { userId: "u" }), "x")).rejects.toMatchObject({ status: 403 });
    const { SignJWT, generateKeyPair } = await import("jose"); const k = await generateKeyPair("ES256");
    const evil = await new SignJWT({ scope: "payment:read", role: "system", correlationId: "c" }).setProtectedHeader({ alg: "ES256" }).setIssuer("order").setAudience("payment").setJti("j1").setIssuedAt().setExpirationTime("30s").sign(k.privateKey);
    await expect(w.api.payment.getPayment(evil, "x")).rejects.toMatchObject({ status: 401 });
  });
  it("PAY-N11 refund greater than captured rejected, nothing published", async () => {
    const p = await paid(); const a = await w.admin(); const ev = published("refund.succeeded");
    const r = await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "big" }, body: { amountCents: 10001 } });
    expect(r.status).toBe(422); await w.settle(); expect(published("refund.succeeded")).toBe(ev);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(0);
  });
  it("PAY-N12 double refund rejected (full refund twice with different keys)", async () => {
    const p = await paid(); const a = await w.admin();
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "f1" }, body: { amountCents: 10000 } })).status).toBe(200);
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "f2" }, body: { amountCents: 10000 } })).status).toBe(422);
    expect([...w.provider.intents.values()].reduce((s, i) => s + i.refunded, 0)).toBeGreaterThanOrEqual(10000);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(10000);
  });
  it("PAY-N12b concurrent refunds cannot exceed captured (atomic SQL guard)", async () => {
    const p = await paid(); const a = await w.admin();
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": `c${i}` }, body: { amountCents: 4000 } })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(2);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(8000);
  });
  it("PAY-N13 refund by a non-owner is rejected; refund without Idempotency-Key is rejected", async () => {
    const p = await paid(); const mallory = await w.signup(); const ev = published("refund.succeeded");
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: mallory.token, headers: { "idempotency-key": "m1" }, body: { amountCents: 100 } })).status).toBe(404);
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: p.u.token, body: { amountCents: 100 } })).status).toBe(400);
    await w.settle(); expect(published("refund.succeeded")).toBe(ev);
  });
  it("PAY-N14 same Idempotency-Key with a different body returns 409", async () => {
    const p = await paid(); const a = await w.admin();
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "same" }, body: { amountCents: 1000 } })).status).toBe(200);
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "same" }, body: { amountCents: 2000 } })).status).toBe(409);
    const again = await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "same" }, body: { amountCents: 1000 } });
    expect(again.status).toBe(200); // same key + same body = same result, no second refund
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(1000);
  });
  it("PAY-N15 provider outage during refund compensates the reservation and can be retried with the same key", async () => {
    const p = await paid(); const a = await w.admin(); w.provider.failRefunds = true;
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "retry" }, body: { amountCents: 5000 } })).status).toBe(502);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(0);
    w.provider.failRefunds = false;
    expect((await w.req("POST", `/payments/${p.co.paymentId}/refunds`, { token: a.token, headers: { "idempotency-key": "retry" }, body: { amountCents: 5000 } })).status).toBe(200);
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE id = $1", [p.co.paymentId])).rows[0].refunded_cents).toBe(5000);
  });
});
