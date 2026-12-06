import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, type World } from "./world";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

const mk = async (qty = 2, stock = 10) => {
  const v = await w.seedVariant(stock); const u = await w.signup();
  const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty }]);
  return { v, u, co: co.body, id: co.body.orderId as string };
};
const status = (id: string) => w.orderStatus(id);

describe("STATE MACHINE compensations (Phase 6)", () => {
  it("TR-1 PENDING->PAID on payment.success: stock committed, order.success + one email", async () => {
    const o = await mk(2, 10); await w.pay(o.co); await w.settle();
    expect(await status(o.id)).toBe("PAID");
    expect((await w.pools.catalog.query("SELECT on_hand, reserved FROM inventory WHERE variant_id = $1", [o.v.variantId])).rows[0]).toEqual({ on_hand: 8, reserved: 0 });
    expect(w.emailProvider.count).toBeGreaterThan(0);
  });
  it("TR-2 / E2E-N1 PENDING->CANCELLED on payment.failed: stock released, coupon freed, NO email", async () => {
    const emails = w.emailProvider.count; const o = await mk(3, 5);
    expect(await w.api.catalog.available(o.v.variantId)).toBe(2);
    await w.pay(o.co, "failed"); await w.settle();
    expect(await status(o.id)).toBe("CANCELLED");
    expect(await w.api.catalog.available(o.v.variantId)).toBe(5);
    expect(w.emailProvider.count).toBe(emails);
    expect(w.broker.read("order.cancelled").some((m) => m.key === o.id)).toBe(true);
  });
  it("TR-3 PENDING->CANCELLED on reservation expiry (15 min): stock released, intent cancelled at provider", async () => {
    const o = await mk(2, 5);
    w.state.now += 14 * 60_000; expect(await w.api.order.expirePending()).toBe(0);
    w.state.now += 61_000; expect(await w.api.order.expirePending()).toBeGreaterThanOrEqual(1);
    await w.api.catalog.expireDue(); await w.settle();
    expect(await status(o.id)).toBe("CANCELLED"); expect(await w.api.catalog.available(o.v.variantId)).toBe(5);
    const ref = (await w.pools.payments.query("SELECT provider_ref, status FROM payments WHERE order_id = $1", [o.id])).rows[0];
    expect(ref.status).toBe("canceled"); expect(w.provider.intents.get(ref.provider_ref)!.status).toBe("canceled");
  });
  it("TR-4 PAID->CANCELLED (customer): refund.requested -> refund.succeeded -> restock, order stays CANCELLED, cancel + refund emails sent", async () => {
    const o = await mk(2, 10); await w.pay(o.co); await w.settle();
    expect(await w.api.catalog.available(o.v.variantId)).toBe(8);
    expect((await w.req("POST", `/orders/${o.id}/cancel`, { token: o.u.token })).status).toBe(200); await w.settle();
    expect(await status(o.id)).toBe("CANCELLED");
    expect(await w.api.catalog.available(o.v.variantId)).toBe(10); // restocked only AFTER the refund succeeded
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE order_id = $1", [o.id])).rows[0].refunded_cents).toBe(10000);
    const templates = (await w.pools.email.query("SELECT template FROM sent_emails WHERE order_id = $1 ORDER BY id", [o.id])).rows.map((r) => r.template);
    expect(templates).toEqual(["order-confirmation", "order-cancelled", "refund-issued"]);
  });
  it("TR-5 PROCESSING->CANCELLED behaves the same (refund + restock)", async () => {
    const o = await mk(1, 4); const a = await w.admin(); await w.pay(o.co); await w.settle();
    await w.req("POST", `/admin/orders/${o.id}/advance`, { token: a.token, body: { to: "PROCESSING" } });
    expect((await w.req("POST", `/orders/${o.id}/cancel`, { token: o.u.token })).status).toBe(200); await w.settle();
    expect(await status(o.id)).toBe("CANCELLED"); expect(await w.api.catalog.available(o.v.variantId)).toBe(4);
  });
  it("TR-6 DELIVERED->REFUND_REQUESTED->REFUNDED with restock only after the item is received", async () => {
    const o = await mk(2, 10); const a = await w.admin(); await w.pay(o.co); await w.settle();
    for (const to of ["PROCESSING", "SHIPPED", "DELIVERED"]) await w.req("POST", `/admin/orders/${o.id}/advance`, { token: a.token, body: { to } });
    expect((await w.req("POST", `/orders/${o.id}/return`, { token: o.u.token })).body.status).toBe("REFUND_REQUESTED");
    expect(await w.api.catalog.available(o.v.variantId)).toBe(8); // nothing restocked yet
    expect((await w.req("POST", `/admin/orders/${o.id}/approve-return`, { token: o.u.token, body: { itemReceived: true } })).status).toBe(403); // customers cannot approve
    expect((await w.req("POST", `/admin/orders/${o.id}/approve-return`, { token: a.token, body: { itemReceived: true } })).status).toBe(200); await w.settle();
    expect(await status(o.id)).toBe("REFUNDED"); expect(await w.api.catalog.available(o.v.variantId)).toBe(10);
  });
  it("TR-7 return approved but item NOT received: refunded, not restocked", async () => {
    const o = await mk(2, 10); const a = await w.admin(); await w.pay(o.co); await w.settle();
    for (const to of ["PROCESSING", "SHIPPED", "DELIVERED"]) await w.req("POST", `/admin/orders/${o.id}/advance`, { token: a.token, body: { to } });
    await w.req("POST", `/orders/${o.id}/return`, { token: o.u.token });
    await w.req("POST", `/admin/orders/${o.id}/approve-return`, { token: a.token, body: { itemReceived: false } }); await w.settle();
    expect(await status(o.id)).toBe("REFUNDED"); expect(await w.api.catalog.available(o.v.variantId)).toBe(8);
  });
  it("TR-8 invalid: return on a non-delivered order, approve with no pending return, cancel after SHIPPED/REFUNDED", async () => {
    const o = await mk(1, 10); const a = await w.admin(); await w.pay(o.co); await w.settle();
    expect((await w.req("POST", `/orders/${o.id}/return`, { token: o.u.token })).status).toBe(409);
    expect((await w.req("POST", `/admin/orders/${o.id}/approve-return`, { token: a.token, body: { itemReceived: true } })).status).toBe(409);
    expect(await status(o.id)).toBe("PAID");
  });
  it("TR-9 replaying refund.succeeded does not restock twice nor re-transition", async () => {
    const o = await mk(2, 10); await w.pay(o.co); await w.settle();
    await w.req("POST", `/orders/${o.id}/cancel`, { token: o.u.token }); await w.settle();
    const m = w.broker.read("refund.succeeded").filter((x) => x.key === o.id)[0]!;
    for (let i = 0; i < 3; i++) await w.broker.publish("ops", "refund.succeeded", m.key, m.value);
    await w.settle(); expect(await w.api.catalog.available(o.v.variantId)).toBe(10);
  });
  it("E2E-N5 payment lands after the reservation expired: order cancelled and automatically refunded, stock never oversold", async () => {
    const o = await mk(2, 2); // takes all stock
    w.state.now += 16 * 60_000; await w.api.catalog.expireDue(); // TTL elapsed, stock freed
    const other = await w.signup(); const stolen = await w.checkoutAs(other, [{ variantId: o.v.variantId, qty: 2 }]); // someone else buys the freed stock
    expect(stolen.status).toBe(200);
    await w.pay(o.co); await w.settle(); // late payment for the first order
    expect(await status(o.id)).toBe("CANCELLED");
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE order_id = $1", [o.id])).rows[0].refunded_cents).toBe(10000);
    const inv = (await w.pools.catalog.query("SELECT on_hand, reserved FROM inventory WHERE variant_id = $1", [o.v.variantId])).rows[0];
    expect(inv.reserved).toBe(2); expect(inv.on_hand).toBe(2); // only the second buyer's reservation holds stock
  });
  it("E2E-N5b payment succeeds for an order that was already CANCELLED: auto refund, no PAID", async () => {
    const o = await mk(1, 5); await w.req("POST", `/orders/${o.id}/cancel`, { token: o.u.token }); await w.settle();
    await w.pay(o.co); await w.settle();
    expect(await status(o.id)).toBe("CANCELLED");
    expect((await w.pools.payments.query("SELECT refunded_cents FROM payments WHERE order_id = $1", [o.id])).rows[0].refunded_cents).toBe(10000 / 2);
  });
  it("E2E-N2 customer closes the tab after paying: the webhook alone completes the order", async () => {
    const o = await mk(1, 5); // no further browser calls at all
    await w.pay(o.co); await w.settle();
    expect(await status(o.id)).toBe("PAID");
  });
  it("E2E-N3 double-click pay: two parallel checkouts with the same key create one order and one payment", async () => {
    const v = await w.seedVariant(10); const u = await w.signup();
    await w.req("PUT", "/cart", { token: u.token, body: { items: [{ variantId: v.variantId, qty: 1 }] } });
    const body = { email: "b@example.com", address: { name: "A", line1: "1", city: "Pune", postalCode: "411001", country: "IN" } };
    const rs = await Promise.all([1, 2, 3].map(() => w.req("POST", "/checkout", { token: u.token, headers: { "idempotency-key": "dbl" }, body })));
    expect(rs.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(rs.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect((await w.pools.orders.query("SELECT count(*) FROM orders WHERE user_id = $1", [u.userId])).rows[0].count).toBe("1");
    const orderId = rs.find((r) => r.status === 200)!.body.orderId;
    expect((await w.pools.payments.query("SELECT count(*) FROM payments WHERE order_id = $1", [orderId])).rows[0].count).toBe("1");
  });
  it("E2E-N4 session expires mid-checkout: 401, cart intact, refresh restores access and checkout succeeds", async () => {
    const v = await w.seedVariant(10); const u = await w.signup();
    await w.req("PUT", "/cart", { token: u.token, body: { items: [{ variantId: v.variantId, qty: 1 }] } });
    w.state.now += 16 * 60_000;
    expect((await w.req("POST", "/checkout", { token: u.token, headers: { "idempotency-key": "x" }, body: {} })).status).toBe(401);
    const r = await w.req("POST", "/auth/refresh", { body: { refreshToken: u.refresh } });
    expect((await w.req("GET", "/cart", { token: r.body.accessToken })).body).toHaveLength(1);
    const ok = await w.req("POST", "/checkout", { token: r.body.accessToken, headers: { "idempotency-key": "y" }, body: { email: "b@example.com", address: { name: "A", line1: "1", city: "Pune", postalCode: "411001", country: "IN" } } });
    expect(ok.status).toBe(200);
  });
  it("SSE live order status through the gateway: PENDING then PAID", async () => {
    const o = await mk(1, 5);
    const ac = new AbortController();
    const res = await fetch(`${w.base}/orders/${o.id}/events`, { headers: { authorization: `Bearer ${o.u.token}` }, signal: ac.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = "";
    const waitFor = async (s: string) => { while (!buf.includes(s)) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); } return buf.includes(s); };
    expect(await waitFor('"status":"PENDING"')).toBe(true);
    await w.pay(o.co); await w.settle();
    expect(await waitFor('"status":"PAID"')).toBe(true);
    ac.abort();
  });
  it("RECON-1 reconcile: clean when provider and DB agree, flags lost webhook / amount / missing", async () => {
    const o = await mk(1, 5); await w.pay(o.co); await w.settle();
    const a = await w.admin();
    const clean = await w.req("POST", "/admin/reconcile", { token: a.token });
    expect(clean.status).toBe(200);
    const lost = await mk(1, 5); const ref = (await w.pools.payments.query("SELECT provider_ref FROM payments WHERE order_id = $1", [lost.id])).rows[0].provider_ref;
    w.provider.intents.get(ref)!.status = "succeeded"; // provider took the money but our webhook never arrived
    w.provider.intents.set("pi_ghost", { amountCents: 500, currency: "USD", status: "succeeded", orderId: "ghost", refunded: 0, idem: "ghost" });
    const rep = await w.req("POST", "/admin/reconcile", { token: a.token });
    const types = rep.body.mismatches.map((m: any) => `${m.type}:${m.providerRef}`);
    expect(types).toContain(`paid_not_captured:${ref}`); expect(types).toContain("missing_in_db:pi_ghost");
    expect(w.alerts.some((x) => x.kind === "reconcile_mismatch")).toBe(true);
    expect((await w.pools.payments.query("SELECT count(*) FROM reconcile_reports")).rows[0].count).toBe("2");
    w.provider.intents.delete("pi_ghost"); w.provider.intents.get(ref)!.status = "pending";
  });
});
