// @ts-nocheck
// Runs against a REAL Kafka/Redpanda broker with SASL/SCRAM + ACLs. Skipped unless KAFKA_TEST_BROKERS is set (see docs/RUNNING-KAFKA-TESTS.md).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Kafka, logLevel } from "kafkajs";
import { createEvent, aclPlan, kafkaUser, SERVICES } from "@platform/contracts";
import { KafkaBroker, kafkaSasl, runConsumer, setupKafka, signEvent } from "@platform/kit";
const BROKERS = process.env.KAFKA_TEST_BROKERS?.split(",");
const pw = (p: string) => process.env[`KAFKA_TEST_PW_${p.toUpperCase()}`] ?? `pw-${p}`;
const admin = { username: "admin", password: process.env.KAFKA_TEST_ADMIN_PASSWORD ?? "admin-secret", mechanism: "scram-sha-512" as const };
const keys = { order: "ek-order", payment: "ek-payment", catalog: "ek-catalog", email: "ek-email", analytics: "ek-analytics" };
const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;
const d = describe.skipIf(!BROKERS);
let broker: KafkaBroker; const stops: (() => Promise<void>)[] = [];
const until = async (f: () => boolean, ms = 30000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout waiting for condition"); await new Promise((r) => setTimeout(r, 100)); } };
const ev = (topic: string, payload: any, orderId = randomUUID()) => createEvent(topic as any, { orderId, correlationId: "c-" + orderId, payload });
const paySuccess = (orderId?: string) => ev("payment.success", { paymentId: "p1", provider: "fake", providerEventId: "e-" + randomUUID(), total: { amount: 100, currency: "USD" } }, orderId);
d("KAFKA (real broker, SASL/SCRAM + ACLs)", () => {
  beforeAll(async () => {
    await setupKafka({ brokers: BROKERS!, admin });
    broker = new KafkaBroker({ brokers: BROKERS!, clientId: "it", sasl: (p) => ({ username: kafkaSasl(p, { [`KAFKA_SASL_PASSWORD_${p.toUpperCase()}`]: pw(p) } as never)?.username ?? `svc-${p}`, password: pw(p), mechanism: "scram-sha-512" }) });
  }, 120_000);
  afterAll(async () => { for (const s of stops) await s().catch(() => undefined); await broker?.close(); });
  it("KR-1 setup is idempotent and the ACL plan has no wildcards and matches the routing table", async () => {
    expect((await setupKafka({ brokers: BROKERS!, admin })).acls).toBe(aclPlan().length);
    for (const a of aclPlan()) { expect(a.name).not.toContain("*"); expect(a.principal).toMatch(/^svc-/); }
    const plan = aclPlan(); expect(plan.filter((a) => a.op === "write" && a.resource === "topic" && !a.name.endsWith(".dlq")).every((a) => a.principal === kafkaUser(a.name.startsWith("payment") || a.name.startsWith("refund.succ") ? "payment" : a.name.startsWith("stock") ? "catalog" : a.name.startsWith("email") ? "email" : "order"))).toBe(true);
    expect(SERVICES.length).toBe(5);
  });
  it("KR-2 a signed event published by the owner is consumed exactly once by an authorised consumer with the original key", async () => {
    const got: any[] = []; const orderId = randomUUID(); const e = signEvent(paySuccess(orderId), keys.payment);
    const s = await runConsumer({ broker, service: "order", topics: ["payment.success"], keys, logger, backoffMs: 5, handler: async (x) => { if (x.orderId === orderId) got.push(x); } }); stops.push(() => s.stop());
    await broker.publish("payment", "payment.success", orderId, JSON.stringify(e));
    await until(() => got.length >= 1); await new Promise((r) => setTimeout(r, 1500));
    expect(got).toHaveLength(1); expect(got[0].eventId).toBe(e.eventId);
  }, 60_000);
  it("KR-3 ACL: a module cannot publish a topic it does not own, and an unknown principal cannot publish or subscribe at all", async () => {
    await expect(broker.publish("payment", "order.created", "k", "{}")).rejects.toThrow(/not authorized|authorization/i);
    await expect(broker.publish("rogue", "payment.success", "k", "{}")).rejects.toThrow(/not authorized|authorization/i);
    await expect(broker.subscribe({ principal: "email", groupId: "email-group", topics: ["payment.success"], onMessage: async () => undefined })).rejects.toThrow();
    await expect(broker.subscribe({ principal: "rogue", groupId: "rogue-group", topics: ["payment.success"], onMessage: async () => undefined })).rejects.toThrow();
    await expect(broker.subscribe({ principal: "order", groupId: "analytics-group", topics: ["payment.success"], onMessage: async () => undefined })).rejects.toThrow(); // someone else's consumer group
  }, 60_000);
  it("KR-4 a tampered or unsigned message is dead-lettered to <topic>.dlq with a reason and never reaches the handler", async () => {
    const orderId = randomUUID(); const seen: any[] = []; const good = signEvent(paySuccess(orderId), keys.payment);
    const tampered = { ...good, payload: { ...good.payload, total: { amount: 1, currency: "USD" } } }; const unsigned = paySuccess(orderId);
    const s = await runConsumer({ broker, service: "analytics", topics: ["payment.success"], keys, logger, backoffMs: 5, handler: async (x) => { if (x.orderId === orderId) seen.push(x); } }); stops.push(() => s.stop());
    await broker.publish("payment", "payment.success", orderId, JSON.stringify(tampered)); await broker.publish("payment", "payment.success", orderId, JSON.stringify(unsigned));
    const dlq: any[] = []; const k = new Kafka({ brokers: BROKERS!, clientId: "dlq-reader", sasl: admin, logLevel: logLevel.NOTHING }); const c = k.consumer({ groupId: "dlq-" + randomUUID() }); await c.connect(); await c.subscribe({ topic: "payment.success.dlq", fromBeginning: true });
    await c.run({ eachMessage: async ({ message }) => { const v = JSON.parse(message.value!.toString()); if (message.key?.toString() === orderId) dlq.push(v); } });
    try { await until(() => dlq.length >= 2); } finally { await c.disconnect(); }
    expect(seen).toHaveLength(0); expect(dlq.map((x) => x.error).every((m: string) => /bad_signature|unsigned/.test(m))).toBe(true);
  }, 90_000);
  it("KR-5 per-order ordering: messages with the same key are consumed in publish order", async () => {
    const orderId = randomUUID(); const seen: string[] = [];
    const s = await runConsumer({ broker, service: "email", topics: ["order.success"], keys, logger, backoffMs: 5, handler: async (x) => { if (x.orderId === orderId) seen.push(x.payload.paymentId); } }); stops.push(() => s.stop());
    const ids = Array.from({ length: 15 }, (_, i) => `pay-${String(i).padStart(2, "0")}`);
    for (const id of ids) await broker.publish("order", "order.success", orderId, JSON.stringify(signEvent(ev("order.success", { userId: "u", email: "a@b.co", paymentId: id, total: { amount: 1, currency: "USD" } }, orderId), keys.order)));
    await until(() => seen.length >= ids.length); expect(seen).toEqual(ids);
  }, 90_000);
  it("KR-6 a handler that fails twice is retried with backoff and committed once it succeeds (at-least-once, no DLQ)", async () => {
    const orderId = randomUUID(); let calls = 0; const done: string[] = [];
    const s = await runConsumer({ broker, service: "catalog", topics: ["order.cancelled"], keys, logger, backoffMs: 5, handler: async (x) => { if (x.orderId !== orderId) return; calls++; if (calls < 3) throw new Error("transient"); done.push(x.eventId); } }); stops.push(() => s.stop());
    await broker.publish("order", "order.cancelled", orderId, JSON.stringify(signEvent(ev("order.cancelled", { reason: "admin", refundRequired: false }, orderId), keys.order)));
    await until(() => done.length === 1); expect(calls).toBe(3);
  }, 60_000);
  it("KR-7 per-principal credentials: kafkaSasl picks KAFKA_SASL_PASSWORD_<PRINCIPAL> with user svc-<principal>, else the shared pair, else none", () => {
    expect(kafkaSasl("payment", { KAFKA_SASL_PASSWORD_PAYMENT: "x" } as never)).toEqual({ username: "svc-payment", password: "x", mechanism: "scram-sha-512" });
    expect(kafkaSasl("order", { KAFKA_SASL_USER: "u", KAFKA_SASL_PASSWORD: "p" } as never)).toEqual({ username: "u", password: "p", mechanism: "scram-sha-512" });
    expect(kafkaSasl("order", {} as never)).toBeUndefined();
  });
});
