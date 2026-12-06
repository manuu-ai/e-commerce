import { describe, it, expect } from "vitest";
import { createEvent, parseEvent, TOPICS, topicRouting, canProduce, canConsume, dlqTopic } from "../src/index";

const cid = "corr-1";
const money = { amount: 5000, currency: "usd" };
const samples = {
  "order.created": { userId: "u1", items: [{ variantId: "v1", quantity: 1, unitPrice: 5000 }], total: money },
  "payment.success": { paymentId: "p1", provider: "stripe", providerEventId: "evt_1", total: money },
  "payment.failed": { provider: "stripe", providerEventId: "evt_2", reason: "card_declined" },
  "order.success": { userId: "u1", email: "a@b.co", paymentId: "p1", total: money },
  "order.cancelled": { reason: "payment_failed", refundRequired: false },
  "stock.low": { variantId: "v1", available: 2, threshold: 5 },
  "refund.requested": { paymentId: "p1", refundId: "r1", amount: 100, currency: "USD" },
  "refund.succeeded": { paymentId: "p1", refundId: "r1", amount: 100, currency: "USD" },
  "email.sent": { template: "order-confirmation", to: "a@b.co", sourceEventId: "e1" },
  "email.failed": { template: "order-confirmation", to: "a@b.co", sourceEventId: "e1", error: "smtp down" },
} as Record<string, unknown>;

describe("event contracts", () => {
  it("has a sample and routing for every topic", () => {
    expect(Object.keys(samples).sort()).toEqual([...TOPICS].sort());
    expect(Object.keys(topicRouting).sort()).toEqual([...TOPICS].sort());
  });
  for (const t of TOPICS) {
    it(`${t}: round-trips through createEvent and parseEvent`, () => {
      const e = createEvent(t, { orderId: "o1", correlationId: cid, payload: samples[t] as never });
      const r = parseEvent(JSON.parse(JSON.stringify(e)));
      expect(r.ok).toBe(true);
    });
  }
  it("normalises currency to uppercase", () => {
    const e = createEvent("order.created", { orderId: "o1", correlationId: cid, payload: samples["order.created"] as never });
    expect(e.payload.total.currency).toBe("USD");
  });
  it("N: rejects invalid payload", () => {
    expect(() => createEvent("payment.success", { orderId: "o1", correlationId: cid, payload: { paymentId: "" } as never })).toThrow();
  });
  it("N: rejects unknown schemaVersion", () => {
    const e = { ...createEvent("stock.low", { orderId: "o", correlationId: cid, payload: samples["stock.low"] as never }), schemaVersion: 2 };
    expect(parseEvent(e).ok).toBe(false);
  });
  it("N: rejects missing orderId and unknown topic", () => {
    const e = createEvent("stock.low", { orderId: "o", correlationId: cid, payload: samples["stock.low"] as never });
    expect(parseEvent({ ...e, orderId: undefined }).ok).toBe(false);
    expect(parseEvent({ ...e, topic: "nope" }).ok).toBe(false);
    expect(parseEvent("garbage").ok).toBe(false);
  });
  it("enforces producer ownership", () => {
    expect(canProduce("payment", "payment.success")).toBe(true);
    expect(canProduce("order", "payment.success")).toBe(false);
    expect(canProduce("order", "order.created")).toBe(true);
    expect(canConsume("email", "order.success")).toBe(true);
    expect(canConsume("email", "payment.success")).toBe(false);
    expect(TOPICS.filter((t) => t.startsWith("order.")).every((t) => canProduce("order", t))).toBe(true);
  });
  it("builds dlq topic names", () => expect(dlqTopic("order.success")).toBe("order.success.dlq"));
});
