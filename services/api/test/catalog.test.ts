import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, type World } from "./world";
import { randomUUID } from "node:crypto";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

const call = async (scope: string, userId: string) => w.token("order", "catalog", scope, { userId });

describe("CATALOG / INVENTORY", () => {
  it("CAT-P1 reserve stock", async () => {
    const v = await w.seedVariant(5);
    const r = await w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 2 }] });
    expect(new Date(r.expiresAt).getTime() - w.clock().getTime()).toBe(15 * 60_000);
    expect(await w.api.catalog.available(v.variantId)).toBe(3);
  });
  it("CAT-P2 explicit release", async () => {
    const v = await w.seedVariant(5); const orderId = randomUUID();
    await w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId, items: [{ variantId: v.variantId, qty: 3 }] });
    await w.api.catalog.release(await call("catalog:release", "u1"), orderId);
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
  });
  it("CAT-P3 TTL expiry releases stock (15 min)", async () => {
    const v = await w.seedVariant(5); const orderId = randomUUID();
    await w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId, items: [{ variantId: v.variantId, qty: 4 }] });
    w.state.now += 14 * 60_000; expect(await w.api.catalog.expireDue()).toBe(0);
    expect(await w.api.catalog.available(v.variantId)).toBe(1);
    w.state.now += 61_000; expect(await w.api.catalog.expireDue()).toBeGreaterThanOrEqual(1);
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
    expect((await w.pools.catalog.query("SELECT status FROM reservations WHERE order_id = $1", [orderId])).rows[0].status).toBe("expired");
    expect(await w.api.catalog.expireDue()).toBe(0); // idempotent
  });
  it("CAT-P4 variant lookup by size/colour", async () => {
    const v = await w.seedVariant(1);
    const found = await w.api.catalog.findVariant(v.slug, "M", "Black");
    expect(found.id).toBe(v.variantId);
    const page = await w.req("GET", `/catalog/products/${v.slug}`);
    expect(page.body.variants[0]).toMatchObject({ size: "M", colour: "Black", available: 1 });
    await expect(w.api.catalog.findVariant(v.slug, "XL", "Black")).rejects.toMatchObject({ status: 404 });
  });
  it("CAT-N1 reserve more than available rejected, stock unchanged, nothing queued", async () => {
    const v = await w.seedVariant(2);
    await expect(w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 3 }] })).rejects.toMatchObject({ status: 409, code: "out_of_stock" });
    expect(await w.api.catalog.available(v.variantId)).toBe(2);
    expect((await w.pools.catalog.query("SELECT count(*) FROM reservations WHERE variant_id = $1", [v.variantId])).rows[0].count).toBe("0");
  });
  it("CAT-N1b multi-item reservation is all-or-nothing", async () => {
    const a = await w.seedVariant(5), b = await w.seedVariant(1);
    await expect(w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId: randomUUID(), items: [{ variantId: a.variantId, qty: 2 }, { variantId: b.variantId, qty: 2 }] })).rejects.toBeTruthy();
    expect(await w.api.catalog.available(a.variantId)).toBe(5);
  });
  it("CAT-N2 zero/negative quantity rejected", async () => {
    const v = await w.seedVariant(5);
    for (const qty of [0, -1, 1.5]) await expect(w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty }] })).rejects.toBeTruthy();
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
  });
  it("CAT-N3 nonexistent variant 404", async () => {
    await expect(w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId: randomUUID(), items: [{ variantId: randomUUID(), qty: 1 }] })).rejects.toMatchObject({ status: 404 });
    expect((await w.req("GET", "/catalog/products/nope")).status).toBe(404);
  });
  it("CAT-N4 100 parallel reservations on 10 units succeed exactly 10 times", async () => {
    const v = await w.seedVariant(10);
    const results = await Promise.allSettled(Array.from({ length: 100 }, async (_, i) => w.api.catalog.reserve(await call("catalog:reserve", `u${i}`), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(90);
    const inv = (await w.pools.catalog.query("SELECT on_hand, reserved FROM inventory WHERE variant_id = $1", [v.variantId])).rows[0];
    expect(inv).toEqual({ on_hand: 10, reserved: 10 });
  });
  it("CAT-N5 double release does not add stock twice", async () => {
    const v = await w.seedVariant(5); const orderId = randomUUID();
    await w.api.catalog.reserve(await call("catalog:reserve", "u1"), { orderId, items: [{ variantId: v.variantId, qty: 2 }] });
    await w.api.catalog.release(await call("catalog:release", "u1"), orderId);
    await w.api.catalog.release(await call("catalog:release", "u1"), orderId);
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
    expect((await w.pools.catalog.query("SELECT reserved FROM inventory WHERE variant_id = $1", [v.variantId])).rows[0].reserved).toBe(0);
  });
  it("CAT-N6 a user cannot extend, release or consume another user's reservation", async () => {
    const v = await w.seedVariant(5); const orderId = randomUUID();
    await w.api.catalog.reserve(await call("catalog:reserve", "owner"), { orderId, items: [{ variantId: v.variantId, qty: 1 }] });
    await expect(w.api.catalog.release(await call("catalog:release", "mallory"), orderId)).rejects.toMatchObject({ status: 403 });
    await expect(w.api.catalog.commit(await call("catalog:commit", "mallory"), orderId)).rejects.toMatchObject({ status: 403 });
    await expect(w.api.catalog.reserve(await call("catalog:reserve", "mallory"), { orderId, items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ code: "reservation_exists" }); // cannot re-reserve to extend the TTL
    const before = (await w.pools.catalog.query("SELECT expires_at, status FROM reservations WHERE order_id = $1", [orderId])).rows[0];
    expect(before.status).toBe("active");
    expect(await w.api.catalog.available(v.variantId)).toBe(4);
    w.state.now += 16 * 60_000; // after TTL even the owner's commit is refused
    expect(await w.api.catalog.commit(await call("catalog:commit", "owner"), orderId)).toBe("expired");
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
  });
  it("CAT-N7 reserve without a valid service token is refused", async () => {
    const v = await w.seedVariant(5);
    await expect(w.api.catalog.reserve("", { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ status: 401 });
    await expect(w.api.catalog.reserve(await w.token("order", "catalog", "wrong:scope", { userId: "u" }), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ status: 403 });
    expect(await w.api.catalog.available(v.variantId)).toBe(5);
  });
});
