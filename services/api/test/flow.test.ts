import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, type World } from "./world";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

describe("checkout flow", () => {
  it("E2E-P1 browse -> cart -> checkout -> signed webhook -> PAID -> one confirmation email", async () => {
    const v = await w.seedVariant(5);
    const browse = await w.req("GET", "/catalog/products");
    expect(browse.status).toBe(200);
    const u = await w.signup();
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 2 }]);
    expect(co.status).toBe(200);
    expect(co.body.totalCents).toBe(10000);
    expect(await w.orderStatus(co.body.orderId)).toBe("PENDING");
    const wh = await w.pay(co.body);
    expect(wh.status).toBe(200);
    await w.settle();
    expect(await w.orderStatus(co.body.orderId)).toBe("PAID");
    expect(w.emailProvider.count).toBe(1);
    expect(await w.api.catalog.available(v.variantId)).toBe(3);
    const o = await w.req("GET", `/orders/${co.body.orderId}`, { token: u.token });
    expect(o.body.status).toBe("PAID");
    expect(o.body.events.map((e: any) => e.to)).toEqual(["PENDING", "PAID"]);
  });
});
