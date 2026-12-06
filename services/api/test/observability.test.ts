// @ts-nocheck
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemorySpanExporter, captureError, initObservability, observabilityEnabled, withSpan } from "@platform/kit";
import { createWorld, type World } from "./world";
let w: World; const exporter = new InMemorySpanExporter(); let stop: () => Promise<void>;
beforeAll(async () => { stop = initObservability("test-svc", { exporter, sentryDsn: "" }); w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); await stop(); });
describe("OBSERVABILITY", () => {
  it("OBS-1 a paid order produces publish and consume spans carrying topic, consumer, event id and correlation id", async () => {
    const v = await w.seedVariant(5); const u = await w.signup(); const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]);
    await w.pay(co.body); await w.settle();
    const spans = exporter.getFinishedSpans();
    const pub = spans.find((s) => s.name === "publish payment.success"); const con = spans.find((s) => s.name === "consume payment.success" && s.attributes["messaging.consumer"] === "order");
    expect(pub?.attributes).toMatchObject({ "messaging.destination.name": "payment.success", "messaging.producer": "payment" });
    expect(con?.attributes).toMatchObject({ "messaging.consumer": "order", attempt: 1 }); expect(con.attributes["event.id"]).toMatch(/^[0-9a-f-]{36}$/); expect(con.attributes["correlation.id"]).toBeTruthy();
    expect(con.resource.attributes["service.name"]).toBe("test-svc");
  });
  it("OBS-2 a failing handler span is marked as an error with the exception recorded, and the error still propagates", async () => {
    exporter.reset();
    await expect(withSpan("boom", { a: 1 }, async () => { throw new Error("kaput"); })).rejects.toThrow("kaput");
    const s = exporter.getFinishedSpans()[0]; expect(s.status.code).toBe(2); expect(s.status.message).toBe("kaput"); expect(s.events[0].name).toBe("exception");
  });
  it("OBS-3 with nothing configured init is a no-op, and Sentry stays off until a DSN is given; captureError never throws", async () => {
    expect(observabilityEnabled().sentry).toBe(false); expect(() => captureError(new Error("x"), { a: "b" })).not.toThrow();
    const off = initObservability("noop-svc", { sentryDsn: "", otlpEndpoint: "" }); expect(observabilityEnabled().sentry).toBe(false); await off();
    const s = initObservability("sentry-svc", { sentryDsn: "https://key@127.0.0.1:9/1" }); expect(observabilityEnabled().sentry).toBe(true); expect(() => captureError(new Error("y"))).not.toThrow();
    await s(); expect(observabilityEnabled().sentry).toBe(false);
  });
});
