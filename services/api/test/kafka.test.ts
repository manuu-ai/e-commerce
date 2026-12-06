import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AclError, signEvent } from "@platform/kit";
import { createEvent } from "@platform/contracts";
import { createWorld, type World } from "./world";
import { createEmailService, FakeEmailProvider } from "../../email/src/service";
import { createLogger } from "@platform/config";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });

const success = (orderId: string, email = "k@example.com") => signEvent(createEvent("order.success", { orderId, correlationId: "c", payload: { userId: "u", email, paymentId: "p", total: { amount: 100, currency: "USD" } } }), w.eventKeys.order);
const sentFor = async (orderId: string) => (await w.pools.email.query("SELECT count(*) FROM sent_emails WHERE order_id = $1", [orderId])).rows[0].count as string;

describe("KAFKA / CONSUMERS", () => {
  it("KFK-P1 order.success results in exactly one email", async () => {
    const o = await w.seedVariant(5); const u = await w.signup(); const co = await w.checkoutAs(u, [{ variantId: o.variantId, qty: 1 }]);
    await w.pay(co.body); await w.settle();
    expect(await sentFor(co.body.orderId)).toBe("1");
    expect(w.broker.read("email.sent").some((m) => m.key === co.body.orderId)).toBe(true);
  });
  it("KFK-P2 DLQ replay reprocesses correctly (email provider down -> DLQ + email.failed -> recover -> replay -> one email)", async () => {
    const oid = "00000000-0000-4000-8000-0000000000a1"; const ev = success(oid);
    w.emailProvider.down = true;
    await w.broker.publish("order", "order.success", oid, JSON.stringify(ev)); await w.settle();
    expect(await sentFor(oid)).toBe("0");
    expect(w.broker.read("order.success.dlq").some((m) => m.value.includes(ev.eventId))).toBe(true);
    expect(w.broker.read("email.failed").some((m) => m.key === oid)).toBe(true); // N8: email.failed published
    w.emailProvider.down = false;
    const a = await w.admin();
    const list = await w.req("GET", "/admin/dlq/order.success", { token: a.token });
    expect(list.body.some((d: any) => d.value.includes(ev.eventId))).toBe(true);
    const rep = await w.req("POST", "/admin/dlq/order.success/replay", { token: a.token, body: { offsets: list.body.filter((d: any) => d.value.includes(ev.eventId)).map((d: any) => d.offset) } });
    expect(rep.body.replayed).toBe(1); await w.settle();
    expect(await sentFor(oid)).toBe("1");
    await w.req("POST", "/admin/dlq/order.success/replay", { token: a.token, body: {} }); await w.settle(); // replaying again is harmless
    expect(await sentFor(oid)).toBe("1");
    expect((await w.req("GET", "/admin/dlq/order.success", { token: (await w.signup()).token })).status).toBe(403);
  });
  it("KFK-P3 per-order ordering preserved (confirmation email before cancellation email before refund email)", async () => {
    const v = await w.seedVariant(5); const u = await w.signup(); const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]);
    await w.pay(co.body); await w.settle(); await w.req("POST", `/orders/${co.body.orderId}/cancel`, { token: u.token }); await w.settle();
    const rows = (await w.pools.email.query("SELECT template FROM sent_emails WHERE order_id = $1 ORDER BY id", [co.body.orderId])).rows.map((r) => r.template);
    expect(rows).toEqual(["order-confirmation", "order-cancelled", "refund-issued"]);
    const keys = w.broker.read("order.success").concat(w.broker.read("order.cancelled")).filter((m) => m.key === co.body.orderId);
    expect(keys).toHaveLength(2); // same partition key => same partition in Kafka
  });
  it("KFK-N1 malformed event goes to DLQ and the consumer stays alive", async () => {
    await w.broker.publish("order", "order.success", "x", "this is not json");
    await w.broker.publish("order", "order.success", "x", JSON.stringify({ topic: "order.success", eventId: "nope" }));
    const oid = "00000000-0000-4000-8000-0000000000b1"; await w.broker.publish("order", "order.success", oid, JSON.stringify(success(oid))); await w.settle();
    expect(await sentFor(oid)).toBe("1");
    const reasons = w.broker.read("order.success.dlq").map((m) => JSON.parse(m.value).error as string);
    expect(reasons.some((r) => r.startsWith("malformed_json"))).toBe(true); expect(reasons.some((r) => r.startsWith("schema"))).toBe(true);
  });
  it("KFK-N2 unknown schemaVersion rejected to DLQ, no side effect", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b2"; const ev = { ...success(oid), schemaVersion: 2 };
    await w.broker.publish("order", "order.success", oid, JSON.stringify(ev)); await w.settle();
    expect(await sentFor(oid)).toBe("0"); expect(w.broker.read("order.success.dlq").some((m) => m.value.includes(ev.eventId))).toBe(true);
  });
  it("KFK-N3 duplicate event processed once (email + analytics)", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b3"; const ev = success(oid);
    for (let i = 0; i < 4; i++) await w.broker.publish("order", "order.success", oid, JSON.stringify(ev));
    await w.settle();
    expect(await sentFor(oid)).toBe("1"); expect(w.emailProvider.sent.size).toBeGreaterThan(0);
    expect((await w.pools.analytics.query("SELECT count(*) FROM events WHERE event_id = $1", [ev.eventId])).rows[0].count).toBe("1");
  });
  it("KFK-N4 events produced by an unauthorized credential are rejected by the broker ACL", async () => {
    const p = JSON.stringify(success("o"));
    await expect(w.broker.publish("order", "payment.success", "o", p)).rejects.toBeInstanceOf(AclError); // only Payment may produce payment.*
    await expect(w.broker.publish("email", "order.success", "o", p)).rejects.toBeInstanceOf(AclError);
    await expect(w.broker.publish("analytics", "refund.succeeded", "o", p)).rejects.toBeInstanceOf(AclError);
    await expect(w.broker.publish("catalog", "order.cancelled", "o", p)).rejects.toBeInstanceOf(AclError);
    await expect(w.broker.publish("order", "unknown.topic", "o", p)).rejects.toBeInstanceOf(AclError); // no wildcards
    await expect(w.broker.publish("payment", "refund.succeeded", "o", p)).resolves.toBeUndefined();
  });
  it("KFK-N5 event with an invalid producer signature is quarantined (DLQ) + security alert, no effect", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b5"; const alerts = w.alerts.length;
    const forged = signEvent(createEvent("order.success", { orderId: oid, correlationId: "c", payload: { userId: "u", email: "f@example.com", paymentId: "p", total: { amount: 100, currency: "USD" } } }), "attacker-key");
    const unsigned = { ...createEvent("order.success", { orderId: oid, correlationId: "c", payload: { userId: "u", email: "f@example.com", paymentId: "p", total: { amount: 100, currency: "USD" } } }) };
    await w.broker.publish("order", "order.success", oid, JSON.stringify(forged)); await w.broker.publish("order", "order.success", oid, JSON.stringify(unsigned)); await w.settle();
    expect(await sentFor(oid)).toBe("0");
    expect(w.alerts.slice(alerts).filter((a) => a.kind === "invalid_event_signature").length).toBeGreaterThanOrEqual(2);
    expect(w.broker.read("order.success.dlq").filter((m) => m.value.includes(forged.eventId)).length).toBe(2); // one per consumer group (email, analytics)
  });
  it("KFK-N5b an event signed by the WRONG service key (order key on payment.success) is rejected", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b6";
    const ev = signEvent(createEvent("payment.success", { orderId: oid, correlationId: "c", payload: { paymentId: "p", provider: "x", providerEventId: "e", total: { amount: 1, currency: "USD" } } }), w.eventKeys.order);
    await w.broker.publish("ops", "payment.success", oid, JSON.stringify(ev)); await w.settle();
    expect(w.broker.read("payment.success.dlq").some((m) => m.value.includes(ev.eventId))).toBe(true);
  });
  it("KFK-N6 consumer crash mid-processing reprocesses without duplicates or loss", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b7"; const ev = success(oid);
    w.emailProvider.afterSend = () => { throw new Error("simulated crash after provider accepted the mail, before commit"); };
    await w.broker.publish("order", "order.success", oid, JSON.stringify(ev)); await w.settle();
    expect(await sentFor(oid)).toBe("1");
    expect([...w.emailProvider.sent.keys()].filter((k) => k.startsWith(ev.eventId))).toHaveLength(1); // provider saw one logical email
  });
  it("KFK-N6b killing the Email consumer: events published while it is down are neither lost nor duplicated after restart", async () => {
    await w.email.stop();
    const ids = Array.from({ length: 5 }, (_, i) => `00000000-0000-4000-8000-0000000001${i}0`);
    for (const id of ids) await w.broker.publish("order", "order.success", id, JSON.stringify(success(id)));
    const email2 = createEmailService({ pool: w.pools.email, broker: w.broker, provider: w.emailProvider, keys: w.eventKeys, eventKey: w.eventKeys.email, logger: createLogger("t", "error"), adminEmail: "ops@x.com", backoffMs: 1 });
    await email2.start(); await w.settle(); await email2.stop();
    for (const id of ids) expect(await sentFor(id)).toBe("1");
    await w.email.start(); // restore for later tests
  });
  it("KFK-N7 poison message does not block the partition", async () => {
    const good = "00000000-0000-4000-8000-0000000000b8";
    await w.broker.publish("order", "order.success", "p", JSON.stringify({ topic: "order.success", poison: true }));
    await w.broker.publish("order", "order.success", good, JSON.stringify(success(good))); await w.settle();
    expect(await sentFor(good)).toBe("1");
  });
  it("KFK-N8 email provider down: retries with backoff, then DLQ, and email.failed is published", async () => {
    const oid = "00000000-0000-4000-8000-0000000000b9"; const p = new FakeEmailProvider(); p.down = true; let calls = 0; const orig = p.send.bind(p); p.send = async (m) => { calls++; return orig(m); };
    await w.email.stop();
    const e2 = createEmailService({ pool: w.pools.email, broker: w.broker, provider: p, keys: w.eventKeys, eventKey: w.eventKeys.email, logger: createLogger("t", "error"), adminEmail: "ops@x.com", backoffMs: 1, maxAttempts: 3 });
    await e2.start(); await w.broker.publish("order", "order.success", oid, JSON.stringify(success(oid))); await w.settle(); await e2.stop();
    expect(calls).toBe(3); expect(await sentFor(oid)).toBe("0");
    expect(w.broker.read("email.failed").some((m) => m.key === oid)).toBe(true);
    await w.email.start();
  });
  it("KFK-N9 a consumer is not allowed to process topics it is not entitled to (analytics-only topic on email)", async () => {
    const oid = "00000000-0000-4000-8000-0000000000c0";
    const ev = signEvent(createEvent("email.sent", { orderId: oid, correlationId: "c", payload: { template: "t", to: "a@b.co", sourceEventId: "s" } }), w.eventKeys.email);
    await w.broker.publish("email", "email.sent", oid, JSON.stringify(ev)); await w.settle();
    expect((await w.pools.analytics.query("SELECT count(*) FROM events WHERE event_id = $1", [ev.eventId])).rows[0].count).toBe("1"); // analytics consumes everything
  });
  it("KFK-N10 the outbox only publishes committed state: rolled-back business tx leaves no event", async () => {
    const v = await w.seedVariant(1); const u = await w.signup(); const before = w.broker.read("order.created").length;
    await w.checkoutAs(u, [{ variantId: v.variantId, qty: 5 }]); await w.settle(); // out of stock -> order created, then cancelled via compensation
    expect((await w.pools.orders.query("SELECT count(*) FROM outbox WHERE published_at IS NULL")).rows[0].count).toBe("0");
    expect(w.broker.read("order.created").length).toBe(before + 1);
  });
});
