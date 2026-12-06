import { z } from "zod";
import { randomUUID } from "node:crypto";

/** Services that may produce events. Used for the producer-ownership rule. */
export const SERVICES = ["order", "payment", "catalog", "email", "analytics"] as const;
export type ServiceName = (typeof SERVICES)[number];

export const SCHEMA_VERSION = 1;

const money = z.object({
  amount: z.number().int().nonnegative().describe("minor units"),
  currency: z.string().length(3).toUpperCase(),
});
const id = z.string().min(1);

/** Payload schema per topic. Source of truth for every service. */
export const payloads = {
  "order.created": z.object({
    userId: id,
    items: z.array(z.object({ variantId: id, quantity: z.number().int().positive(), unitPrice: z.number().int().nonnegative() })).min(1),
    total: money,
  }),
  "payment.success": z.object({ paymentId: id, provider: z.string(), providerEventId: id, total: money }),
  "payment.failed": z.object({ paymentId: id.optional(), provider: z.string(), providerEventId: id, reason: z.string() }),
  "order.success": z.object({ userId: id, email: z.string().email(), paymentId: id, total: money }),
  "order.cancelled": z.object({ reason: z.enum(["payment_failed", "reservation_expired", "customer_request", "admin", "out_of_stock"]), refundRequired: z.boolean() }),
  "stock.low": z.object({ variantId: id, available: z.number().int().nonnegative(), threshold: z.number().int().nonnegative() }),
  "refund.requested": z.object({ paymentId: id, refundId: id, amount: z.number().int().positive(), currency: z.string().length(3), restock: z.boolean().default(true) }),
  "refund.succeeded": z.object({ paymentId: id, refundId: id, amount: z.number().int().positive(), currency: z.string().length(3), restock: z.boolean().default(true) }),
  "email.sent": z.object({ template: z.string(), to: z.string().email(), sourceEventId: id }),
  "email.failed": z.object({ template: z.string(), to: z.string().email(), sourceEventId: id, error: z.string() }),
} as const;

export type Topic = keyof typeof payloads;
export const TOPICS = Object.keys(payloads) as Topic[];
export const dlqTopic = (t: string) => `${t}.dlq`;

/** Who may produce / consume each topic (from the event catalog). */
export const topicRouting: Record<Topic, { producer: ServiceName; consumers: ServiceName[] }> = {
  "order.created": { producer: "order", consumers: ["analytics"] },
  "payment.success": { producer: "payment", consumers: ["order", "analytics"] },
  "payment.failed": { producer: "payment", consumers: ["order", "analytics"] },
  "order.success": { producer: "order", consumers: ["email", "analytics"] },
  "order.cancelled": { producer: "order", consumers: ["catalog", "payment", "email", "analytics"] },
  "stock.low": { producer: "catalog", consumers: ["email", "analytics"] },
  "refund.requested": { producer: "order", consumers: ["payment", "analytics"] },
  "refund.succeeded": { producer: "payment", consumers: ["order", "catalog", "email", "analytics"] },
  "email.sent": { producer: "email", consumers: ["analytics"] },
  "email.failed": { producer: "email", consumers: ["analytics"] },
};

const envelopeBase = z.object({
  eventId: z.string().uuid(),
  schemaVersion: z.literal(SCHEMA_VERSION),
  correlationId: z.string().min(1),
  occurredAt: z.string().datetime(),
  orderId: id, // also the Kafka partition key
  signature: z.string().optional(), // producer signature, enforced in Phase 8
});

export function envelopeSchema<T extends Topic>(topic: T) {
  return envelopeBase.extend({ topic: z.literal(topic), payload: payloads[topic] });
}

export type EventOf<T extends Topic> = z.infer<ReturnType<typeof envelopeSchema<T>>>;
export type AnyEvent = { [T in Topic]: EventOf<T> }[Topic];

export const anyEventSchema = z.discriminatedUnion("topic", TOPICS.map((t) => envelopeSchema(t)) as unknown as [
  ReturnType<typeof envelopeSchema<"order.created">>, ReturnType<typeof envelopeSchema<"payment.success">>,
]);

/** Build a validated event. Throws if payload is invalid. */
export function createEvent<T extends Topic>(
  topic: T,
  args: { orderId: string; correlationId: string; payload: z.input<(typeof payloads)[T]>; eventId?: string; occurredAt?: Date },
): EventOf<T> {
  return envelopeSchema(topic).parse({
    topic, eventId: args.eventId ?? randomUUID(), schemaVersion: SCHEMA_VERSION,
    correlationId: args.correlationId, occurredAt: (args.occurredAt ?? new Date()).toISOString(),
    orderId: args.orderId, payload: args.payload,
  }) as EventOf<T>;
}

export type ParseResult = { ok: true; event: AnyEvent } | { ok: false; error: string };

/** Parse a raw Kafka message. Failures should be routed to <topic>.dlq by the caller. */
export function parseEvent(raw: unknown): ParseResult {
  const r = anyEventSchema.safeParse(raw);
  return r.success ? { ok: true, event: r.data as AnyEvent } : { ok: false, error: r.error.message };
}

export function canProduce(service: ServiceName, topic: Topic) { return topicRouting[topic].producer === service; }
export function canConsume(service: ServiceName, topic: Topic) { return topicRouting[topic].consumers.includes(service); }

export interface AclEntry { principal: string; resource: "topic" | "group"; name: string; op: "read" | "write" }
export const kafkaUser = (service: string) => `svc-${service}`;
/** Least-privilege Kafka ACLs derived from the routing table (single source of truth, no wildcards).
 *  Producers write ONLY their own topics; each consumer reads ONLY its topics + its own group, and writes only the DLQs of the topics it consumes. */
export function aclPlan(): AclEntry[] {
  const out: AclEntry[] = [];
  for (const t of TOPICS) {
    const r = topicRouting[t];
    out.push({ principal: kafkaUser(r.producer), resource: "topic", name: t, op: "write" });
    for (const c of r.consumers) {
      out.push({ principal: kafkaUser(c), resource: "topic", name: t, op: "read" }, { principal: kafkaUser(c), resource: "group", name: `${c}-group`, op: "read" }, { principal: kafkaUser(c), resource: "topic", name: dlqTopic(t), op: "write" });
    }
  }
  const seen = new Set<string>(); return out.filter((a) => { const k = JSON.stringify(a); return seen.has(k) ? false : (seen.add(k), true); });
}
export const allKafkaTopics = () => TOPICS.flatMap((t) => [t, dlqTopic(t)]);
