import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, type World } from "./world";
import { STATUSES, TRANSITIONS, canTransition, assertTransition } from "../src/order/state-machine";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

const paidOrder = async (qty = 1, stock = 10) => {
  const v = await w.seedVariant(stock); const u = await w.signup();
  const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty }]);
  await w.pay(co.body); await w.settle();
  return { v, u, orderId: co.body.orderId as string, co };
};

describe("STATE MACHINE (pure)", () => {
  it("ORD-P3 every valid transition is allowed and every other pair is rejected", () => {
    for (const from of STATUSES) for (const to of STATUSES) {
      const valid = (TRANSITIONS[from] as readonly string[]).includes(to);
      expect(canTransition(from, to)).toBe(valid);
      if (valid) expect(() => assertTransition(from, to)).not.toThrow();
      else expect(() => assertTransition(from, to)).toThrowError(/not allowed/);
    }
  });
  it("ORD-N3a spot checks: PENDING->SHIPPED, PAID->PENDING, DELIVERED->PAID, CANCELLED->anything", () => {
    expect(canTransition("PENDING", "SHIPPED")).toBe(false);
    expect(canTransition("PAID", "PENDING")).toBe(false);
    expect(canTransition("DELIVERED", "PAID")).toBe(false);
    for (const s of STATUSES) expect(canTransition("CANCELLED", s)).toBe(false);
  });
});

describe("CART / ORDER", () => {
  it("ORD-P1 create order from cart with server-side prices", async () => {
    const v = await w.seedVariant(10, 2500); const u = await w.signup();
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 3 }]);
    expect(co.status).toBe(200);
    const o = await w.req("GET", `/orders/${co.body.orderId}`, { token: u.token });
    expect(o.body).toMatchObject({ status: "PENDING", subtotalCents: 7500, discountCents: 0, totalCents: 7500 });
    expect(o.body.items[0]).toMatchObject({ qty: 3, unitPriceCents: 2500 });
    expect((await w.req("GET", "/cart", { token: u.token })).body).toEqual([]); // cart cleared
  });
  it("ORD-P2 totals correct with coupon (20% off) and coupon use is counted", async () => {
    const a = await w.admin(); const v = await w.seedVariant(10, 5000); const u = await w.signup();
    expect((await w.req("POST", "/admin/coupons", { token: a.token, body: { code: "SAVE20", percentOff: 20, maxUses: 5 } })).status).toBe(200);
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 2 }], { couponCode: "SAVE20" });
    expect(co.body.totalCents).toBe(8000);
    expect((await w.pools.orders.query("SELECT used FROM coupons WHERE code = 'SAVE20'")).rows[0].used).toBe(1);
    expect((await w.pools.identity.query("SELECT action FROM audit_log WHERE action = 'coupon.create'")).rowCount).toBe(1); // admin action audited
  });
  it("ORD-P3 valid transitions end to end: PENDING->PAID->PROCESSING->SHIPPED->DELIVERED, each in order_events", async () => {
    const { orderId, u } = await paidOrder(); const a = await w.admin();
    for (const to of ["PROCESSING", "SHIPPED", "DELIVERED"]) expect((await w.req("POST", `/admin/orders/${orderId}/advance`, { token: a.token, body: { to } })).status).toBe(200);
    const o = await w.req("GET", `/orders/${orderId}`, { token: u.token });
    expect(o.body.events.map((e: any) => e.to)).toEqual(["PENDING", "PAID", "PROCESSING", "SHIPPED", "DELIVERED"]);
  });
  it("ORD-P4 user lists only own orders", async () => {
    const v = await w.seedVariant(10); const a = await w.signup(), b = await w.signup();
    const oa = await w.checkoutAs(a, [{ variantId: v.variantId, qty: 1 }]); await w.checkoutAs(b, [{ variantId: v.variantId, qty: 1 }]);
    const list = await w.req("GET", "/orders", { token: a.token });
    expect(list.body.map((o: any) => o.id)).toEqual([oa.body.orderId]);
  });
  it("ORD-N1 client-sent price/total/discount ignored (rejected) and no order is created", async () => {
    const v = await w.seedVariant(10, 5000); const u = await w.signup();
    const before = (await w.pools.orders.query("SELECT count(*) FROM orders")).rows[0].count;
    for (const extra of [{ totalCents: 1 }, { price: 1 }, { discount: 99 }, { discountCents: 5000 }]) expect((await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], extra)).status).toBe(400);
    expect((await w.req("PUT", "/cart", { token: u.token, body: { items: [{ variantId: v.variantId, qty: 1, priceCents: 1 }] } })).status).toBe(400);
    expect((await w.pools.orders.query("SELECT count(*) FROM orders")).rows[0].count).toBe(before);
    expect(await w.api.catalog.available(v.variantId)).toBe(10);
  });
  it("ORD-N2 another user's order returns 404 (IDOR) for read, cancel, return and event stream", async () => {
    const v = await w.seedVariant(10); const a = await w.signup(), b = await w.signup();
    const co = await w.checkoutAs(a, [{ variantId: v.variantId, qty: 1 }]); const id = co.body.orderId;
    for (const [m, p] of [["GET", `/orders/${id}`], ["POST", `/orders/${id}/cancel`], ["POST", `/orders/${id}/return`], ["GET", `/orders/${id}/events`]] as const)
      expect((await w.req(m, p, { token: b.token })).status).toBe(404);
    expect(await w.orderStatus(id)).toBe("PENDING");
  });
  it("ORD-N3 invalid transitions rejected via API (PENDING->SHIPPED, SHIPPED->cancel) with no state change", async () => {
    const v = await w.seedVariant(10); const u = await w.signup(); const a = await w.admin();
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]); const id = co.body.orderId;
    expect((await w.req("POST", `/admin/orders/${id}/advance`, { token: a.token, body: { to: "SHIPPED" } })).status).toBe(409);
    expect(await w.orderStatus(id)).toBe("PENDING");
    const p = await paidOrder();
    for (const to of ["PROCESSING", "SHIPPED"]) await w.req("POST", `/admin/orders/${p.orderId}/advance`, { token: a.token, body: { to } });
    expect((await w.req("POST", `/orders/${p.orderId}/cancel`, { token: p.u.token })).status).toBe(409); // SHIPPED cannot be cancelled
    expect(await w.orderStatus(p.orderId)).toBe("SHIPPED");
  });
  it("ORD-N4 mass assignment status=PAID ignored", async () => {
    const v = await w.seedVariant(10); const u = await w.signup();
    expect((await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], { status: "PAID" })).status).toBe(400);
    const ok = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]);
    expect(await w.orderStatus(ok.body.orderId)).toBe("PENDING");
    expect((await w.req("PUT", "/cart", { token: u.token, body: { items: [], status: "PAID" } })).status).toBe(400);
  });
  it("ORD-N5 expired coupon rejected", async () => {
    const a = await w.admin(); const v = await w.seedVariant(10); const u = await w.signup();
    await w.req("POST", "/admin/coupons", { token: a.token, body: { code: "OLD", percentOff: 10, maxUses: 5, expiresAt: new Date(w.state.now + 60_000).toISOString() } });
    w.state.now += 120_000; const u2 = await w.signup();
    const r = await w.checkoutAs(u2, [{ variantId: v.variantId, qty: 1 }], { couponCode: "OLD" });
    expect(r.status).toBe(422); expect(r.body.error).toBe("coupon_unavailable");
    void u;
  });
  it("ORD-N6 coupon over usage limit rejected under concurrency", async () => {
    const a = await w.admin(); const v = await w.seedVariant(50);
    await w.req("POST", "/admin/coupons", { token: a.token, body: { code: "LIMIT3", percentOff: 10, maxUses: 3 } });
    const users = await Promise.all(Array.from({ length: 10 }, () => w.signup()));
    const res = await Promise.all(users.map((u) => w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], { couponCode: "LIMIT3" })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(3);
    expect(res.filter((r) => r.status === 422)).toHaveLength(7);
    expect((await w.pools.orders.query("SELECT used FROM coupons WHERE code = 'LIMIT3'")).rows[0].used).toBe(3);
  });
  it("ORD-N7 empty cart checkout rejected", async () => {
    const u = await w.signup();
    const r = await w.checkoutAs(u, []);
    expect(r.status).toBe(400); expect(r.body.error).toBe("empty_cart");
  });
  it("ORD-N8 out-of-stock item rejected; order cancelled; coupon use returned; nothing reserved", async () => {
    const a = await w.admin(); const v = await w.seedVariant(1); const u = await w.signup();
    await w.req("POST", "/admin/coupons", { token: a.token, body: { code: "OOS", percentOff: 10, maxUses: 1 } });
    const r = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 2 }], { couponCode: "OOS" });
    expect(r.status).toBe(409); expect(r.body.error).toBe("out_of_stock");
    await w.settle();
    expect((await w.pools.orders.query("SELECT status FROM orders WHERE user_id = $1", [u.userId])).rows.map((x) => x.status)).toEqual(["CANCELLED"]);
    expect((await w.pools.orders.query("SELECT used FROM coupons WHERE code = 'OOS'")).rows[0].used).toBe(0);
    expect(await w.api.catalog.available(v.variantId)).toBe(1);
  });
  it("ORD-N9 quantity overflow rejected (per line and after merging duplicate lines)", async () => {
    const v = await w.seedVariant(100); const u = await w.signup();
    expect((await w.req("PUT", "/cart", { token: u.token, body: { items: [{ variantId: v.variantId, qty: 11 }] } })).status).toBe(400);
    expect((await w.req("PUT", "/cart", { token: u.token, body: { items: [{ variantId: v.variantId, qty: 2147483648 }] } })).status).toBe(400);
    const r = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 6 }, { variantId: v.variantId, qty: 6 }]);
    expect(r.status).toBe(400); expect(await w.api.catalog.available(v.variantId)).toBe(100);
  });
  it("ORD-N10 no route anywhere sets PAID without a verified payment event", async () => {
    const v = await w.seedVariant(10); const u = await w.signup(); const a = await w.admin();
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]); const id = co.body.orderId;
    expect((await w.req("POST", `/admin/orders/${id}/advance`, { token: a.token, body: { to: "PAID" } })).status).toBe(400);
    expect((await w.req("POST", `/admin/orders/${id}/advance`, { token: u.token, body: { to: "PAID" } })).status).toBe(403);
    expect((await w.req("POST", `/orders/${id}/cancel`, { token: u.token, body: { status: "PAID" } })).status).toBe(200);
    expect((await w.req("POST", "/webhooks/payment", { raw: JSON.stringify({ type: "payment_intent.succeeded" }), headers: { "content-type": "application/json" } })).status).toBe(400);
    const forged = w.provider.webhook("succeeded", "pi_x"); // validly signed event for a different (unknown) intent: no effect
    await w.req("POST", "/webhooks/payment", { raw: forged.raw, headers: { "stripe-signature": forged.signature, "content-type": "application/json" } });
    await w.settle();
    expect(await w.orderStatus(id)).toBe("CANCELLED"); // only the cancel above acted; never PAID
    expect((await w.pools.orders.query("SELECT count(*) FROM order_events WHERE order_id = $1 AND to_status = 'PAID'", [id])).rows[0].count).toBe("0");
  });
  it("ORD-N11 idempotent checkout: same key+body returns same order; different body is 409", async () => {
    const v = await w.seedVariant(10); const u = await w.signup();
    const a = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], {}, "same-key");
    const b = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], {}, "same-key");
    expect(b.status).toBe(200); expect(b.body.orderId).toBe(a.body.orderId);
    const c = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }], { email: "other@example.com" }, "same-key");
    expect(c.status).toBe(409);
    expect((await w.req("POST", "/checkout", { token: u.token, body: {} })).status).toBe(400); // key required
  });
});
