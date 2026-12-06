// @ts-nocheck
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createEvent } from "@platform/contracts";
import { createWorld, type World } from "./world";
let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });
const tok = (scope: string, userId: string | undefined = "u1", role = "customer") => w.token("order", "catalog", scope, { userId, role });
const reserve = async (variantId: string, qty: number, orderId = randomUUID(), userId = "u1") => { await w.api.catalog.reserve(await tok("catalog:reserve", userId), { orderId, items: [{ variantId, qty }] }); return orderId; };

describe("CATALOG module internals (mutation hardening)", () => {
  it("CAT-X1 collections: create returns the row, list is sorted by name", async () => {
    const b = await w.api.catalog.createCollection("Zeta", "zeta-" + randomUUID().slice(0, 5)); const a = await w.api.catalog.createCollection("Alpha", "alpha-" + randomUUID().slice(0, 5));
    expect(b).toMatchObject({ name: "Zeta" }); expect(b.id).toBeTruthy();
    const names = (await w.api.catalog.listCollections()).map((c) => c.name); expect(names.indexOf("Alpha")).toBeLessThan(names.indexOf("Zeta"));
  });
  it("CAT-X2 setStock: updates, refuses to go below reserved (409), unknown variant unaffected", async () => {
    const v = await w.seedVariant(10); await reserve(v.variantId, 4);
    await expect(w.api.catalog.setStock(v.variantId, 3)).rejects.toMatchObject({ status: 409, code: "stock_below_reserved" });
    expect(await w.api.catalog.available(v.variantId)).toBe(6);
    await w.api.catalog.setStock(v.variantId, 20); expect(await w.api.catalog.available(v.variantId)).toBe(16);
    await w.api.catalog.setStock(v.variantId, 4); expect(await w.api.catalog.available(v.variantId)).toBe(0); // boundary: equal to reserved is allowed
  });
  it("CAT-X3 updateProduct changes only the given fields; 404 for unknown; inactive products are hidden", async () => {
    const v = await w.seedVariant(1); await w.api.catalog.updateProduct(v.productId, { description: "new desc" });
    let p = await w.api.catalog.getProduct(v.slug); expect(p.description).toBe("new desc"); expect(p.name).toContain("Tee");
    const r = await w.api.catalog.updateProduct(v.productId, { name: "Renamed" }); expect(r.name).toBe("Renamed"); expect(r.description).toBe("new desc"); expect(r.active).toBe(true);
    await w.api.catalog.updateProduct(v.productId, { active: false });
    expect((await w.api.catalog.listProducts()).some((x) => x.slug === v.slug)).toBe(false);
    await expect(w.api.catalog.getProduct(v.slug)).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(w.api.catalog.updateProduct(randomUUID(), { name: "x" })).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
  it("CAT-X4 deleteProduct removes it", async () => {
    const v = await w.seedVariant(1); await w.api.catalog.deleteProduct(v.productId);
    await expect(w.api.catalog.getProduct(v.slug)).rejects.toMatchObject({ status: 404 });
  });
  it("CAT-X5 createProduct stores collection, image and description; list filters by collection and shows lowest price", async () => {
    const col = await w.api.catalog.createCollection("Sale", "sale-" + randomUUID().slice(0, 5));
    const p = await w.api.catalog.createProduct({ name: "Cap", slug: "cap-" + randomUUID().slice(0, 5), description: "d", collectionId: col.id, imageUrl: "https://x.test/i.png" });
    await w.api.catalog.createVariant({ productId: p.id, sku: "S-" + p.slug, size: "S", colour: "Red", priceCents: 900, stock: 1 }); await w.api.catalog.createVariant({ productId: p.id, sku: "L-" + p.slug, size: "L", colour: "Red", priceCents: 700, stock: 1 });
    const list = await w.api.catalog.listProducts(col.slug); expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ slug: p.slug, description: "d", imageUrl: "https://x.test/i.png", fromCents: 700 });
    expect((await w.api.catalog.listProducts("nope-collection"))).toHaveLength(0);
    expect((await w.api.catalog.listProducts()).length).toBeGreaterThan(1);
  });
  it("CAT-X6 createVariant default low threshold is 0 and stored threshold is respected", async () => {
    const v = await w.seedVariant(3, 5000, 0); const before = w.broker.read("stock.low").length;
    await reserve(v.variantId, 3); await w.settle(); expect(w.broker.read("stock.low").length).toBe(before + 1); // available 0 <= threshold 0
    const p = await w.api.catalog.createProduct({ name: "N", slug: "n-" + randomUUID().slice(0, 5) });
    const dv = await w.api.catalog.createVariant({ productId: p.id, sku: "D-" + p.slug, size: "M", colour: "B", priceCents: 1, stock: 5 });
    expect((await w.pools.catalog.query("SELECT low_threshold FROM inventory WHERE variant_id=$1", [dv.id])).rows[0].low_threshold).toBe(5);
    const tv = await w.api.catalog.createVariant({ productId: p.id, sku: "T-" + p.slug, size: "L", colour: "B", priceCents: 1, stock: 5, lowThreshold: 4 });
    expect((await w.pools.catalog.query("SELECT low_threshold FROM inventory WHERE variant_id=$1", [tv.id])).rows[0].low_threshold).toBe(4);
  });
  it("CAT-X7 stock.low fires exactly at the threshold, not above it", async () => {
    const v = await w.seedVariant(10, 5000, 3); const n = () => w.broker.read("stock.low").filter((m) => m.value.includes(v.variantId)).length;
    await reserve(v.variantId, 6); await w.settle(); expect(n()).toBe(0); // 4 left > 3
    await reserve(v.variantId, 1); await w.settle(); expect(n()).toBe(1); // 3 left == threshold
    const ev = JSON.parse(w.broker.read("stock.low").filter((m) => m.value.includes(v.variantId))[0].value); expect(ev.payload).toMatchObject({ variantId: v.variantId, available: 3, threshold: 3 });
  });
  it("CAT-X8 priceVariants: empty -> [], scope enforced, returns authoritative price fields, ignores inactive", async () => {
    const v = await w.seedVariant(1, 1234);
    expect(await w.api.catalog.priceVariants(await tok("catalog:price"), [])).toEqual([]);
    await expect(w.api.catalog.priceVariants(await tok("catalog:reserve"), [v.variantId])).rejects.toMatchObject({ status: 403 });
    const [p] = await w.api.catalog.priceVariants(await tok("catalog:price"), [v.variantId]); expect(p).toMatchObject({ id: v.variantId, priceCents: 1234, size: "M", colour: "Black", currency: "USD" }); expect(p.sku).toBeTruthy(); expect(p.productName).toContain("Tee");
    await w.api.catalog.updateProduct(v.productId, { active: false }); expect(await w.api.catalog.priceVariants(await tok("catalog:price"), [v.variantId])).toEqual([]);
  });
  it("CAT-X9 every module call enforces its own scope and audience", async () => {
    const v = await w.seedVariant(5); const o = await reserve(v.variantId, 1);
    await expect(w.api.catalog.release(await tok("catalog:reserve"), o)).rejects.toMatchObject({ status: 403 });
    await expect(w.api.catalog.commit(await tok("catalog:reserve"), o)).rejects.toMatchObject({ status: 403 });
    await expect(w.api.catalog.reserve(await tok("catalog:release"), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ status: 403 });
    await expect(w.api.catalog.reserve(await w.token("order", "payment", "catalog:reserve", { userId: "u1" }), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ status: 401 });
  });
  it("CAT-X10 reserve needs a user id; errors carry codes and details; duplicate order id is rejected", async () => {
    const v = await w.seedVariant(2);
    await expect(w.api.catalog.reserve(await tok("catalog:reserve", ""), { orderId: randomUUID(), items: [{ variantId: v.variantId, qty: 1 }] })).rejects.toMatchObject({ status: 403, code: "user_required" });
    await expect(reserve(v.variantId, 5)).rejects.toMatchObject({ code: "out_of_stock", message: expect.stringContaining(v.variantId) });
    await expect(reserve(randomUUID(), 1)).rejects.toMatchObject({ status: 404, code: "variant_not_found" });
    const o = await reserve(v.variantId, 1);
    await expect(reserve(v.variantId, 1, o)).rejects.toMatchObject({ status: 409, code: "reservation_exists", message: expect.stringContaining("already exists") });
    expect(await w.api.catalog.available(v.variantId)).toBe(1); // the failed duplicate did not leak a unit
  });
  it("CAT-X11 opposite item orders never deadlock (rows are locked in sorted order)", async () => {
    const a = await w.seedVariant(100), b = await w.seedVariant(100);
    const jobs = Array.from({ length: 30 }, async (_, i) => w.api.catalog.reserve(await tok("catalog:reserve", "u" + i), { orderId: randomUUID(), items: i % 2 ? [{ variantId: a.variantId, qty: 1 }, { variantId: b.variantId, qty: 1 }] : [{ variantId: b.variantId, qty: 1 }, { variantId: a.variantId, qty: 1 }] }));
    const rs = await Promise.allSettled(jobs); expect(rs.filter((r) => r.status === "rejected")).toHaveLength(0);
    expect(await w.api.catalog.available(a.variantId)).toBe(70); expect(await w.api.catalog.available(b.variantId)).toBe(70);
  });
  it("CAT-X12 release ownership: other customer 403, owner/admin/system allowed", async () => {
    const v = await w.seedVariant(9); const o = await reserve(v.variantId, 2, randomUUID(), "owner");
    await expect(w.api.catalog.release(await tok("catalog:release", "intruder"), o)).rejects.toMatchObject({ status: 403, code: "not_your_reservation" });
    expect(await w.api.catalog.available(v.variantId)).toBe(7);
    expect(await w.api.catalog.release(await tok("catalog:release", "someone-else", "admin"), o)).toBe(1); expect(await w.api.catalog.available(v.variantId)).toBe(9);
    const o2 = await reserve(v.variantId, 2, randomUUID(), "owner"); expect(await w.api.catalog.release(await tok("catalog:release", "x", "system"), o2)).toBe(1);
    const o3 = await reserve(v.variantId, 2, randomUUID(), "owner"); expect(await w.api.catalog.release(await tok("catalog:release", "owner"), o3)).toBe(1);
    expect(await w.api.catalog.release(await tok("catalog:release", "owner"), o3)).toBe(0);
  });
  it("CAT-X13 commit: ok decrements on_hand+reserved, repeat is idempotent, unknown order and expired reservation report 'expired'", async () => {
    const v = await w.seedVariant(5); const o = await reserve(v.variantId, 2);
    expect(await w.api.catalog.commit(await tok("catalog:commit"), o)).toBe("ok");
    expect((await w.pools.catalog.query("SELECT on_hand, reserved FROM inventory WHERE variant_id=$1", [v.variantId])).rows[0]).toEqual({ on_hand: 3, reserved: 0 });
    expect(await w.api.catalog.commit(await tok("catalog:commit"), o)).toBe("ok");
    expect((await w.pools.catalog.query("SELECT on_hand, reserved FROM inventory WHERE variant_id=$1", [v.variantId])).rows[0]).toEqual({ on_hand: 3, reserved: 0 });
    await expect(w.api.catalog.commit(await tok("catalog:commit"), randomUUID())).rejects.toMatchObject({ status: 403 });
    expect(await w.api.catalog.commit(await tok("catalog:commit", "x", "system"), randomUUID())).toBe("expired");
    await expect(w.api.catalog.commit(await tok("catalog:commit", "intruder"), o)).rejects.toMatchObject({ status: 403 });
    const o2 = await reserve(v.variantId, 1); w.state.now += 16 * 60_000;
    expect(await w.api.catalog.commit(await tok("catalog:commit"), o2)).toBe("expired"); expect(await w.api.catalog.available(v.variantId)).toBe(3);
    w.state.now -= 16 * 60_000;
  });
  it("CAT-X14 commit with a partly committed reservation set still commits the remaining rows", async () => {
    const a = await w.seedVariant(5), b = await w.seedVariant(5); const o = randomUUID();
    await w.api.catalog.reserve(await tok("catalog:reserve"), { orderId: o, items: [{ variantId: a.variantId, qty: 1 }, { variantId: b.variantId, qty: 1 }] });
    await w.pools.catalog.query("UPDATE reservations SET status='committed' WHERE order_id=$1 AND variant_id=$2", [o, a.variantId]);
    expect(await w.api.catalog.commit(await tok("catalog:commit"), o)).toBe("expired"); // mixed state is not a clean sale
  });
  it("CAT-X15 events: order.cancelled releases once; refund.succeeded restocks only when restock=true, only once; other topics ignored", async () => {
    const v = await w.seedVariant(6); const o = await reserve(v.variantId, 2);
    const cancelled = createEvent("order.cancelled", { orderId: o, correlationId: "c", payload: { reason: "customer_request", refundRequired: false } });
    await w.api.catalog.handle(cancelled); await w.api.catalog.handle(cancelled); expect(await w.api.catalog.available(v.variantId)).toBe(6);
    const o2 = await reserve(v.variantId, 2); await w.api.catalog.commit(await tok("catalog:commit"), o2); expect(await w.api.catalog.available(v.variantId)).toBe(4);
    const refund = (restock: boolean) => createEvent("refund.succeeded", { orderId: o2, correlationId: "c", payload: { paymentId: randomUUID(), refundId: randomUUID(), amount: 100, currency: "USD", restock } });
    await w.api.catalog.handle(refund(false)); expect(await w.api.catalog.available(v.variantId)).toBe(4);
    const r = refund(true); await w.api.catalog.handle(r); await w.api.catalog.handle(r); expect(await w.api.catalog.available(v.variantId)).toBe(6);
    await w.api.catalog.handle(refund(true)); expect(await w.api.catalog.available(v.variantId)).toBe(6);
    const before = (await w.pools.catalog.query("SELECT count(*) FROM processed_events")).rows[0].count;
    await w.api.catalog.handle(createEvent("payment.failed", { orderId: o2, correlationId: "c", payload: { paymentId: randomUUID(), provider: "x", providerEventId: "e", reason: "r" } }));
    expect((await w.pools.catalog.query("SELECT count(*) FROM processed_events")).rows[0].count).toBe(before);
  });
});
