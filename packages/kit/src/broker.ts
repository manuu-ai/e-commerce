import kafkajs, { type Kafka as KafkaClient, type SASLOptions } from "kafkajs";
const { Kafka, logLevel } = kafkajs;
import { canProduce, type ServiceName, type Topic, TOPICS } from "@platform/contracts";

export interface Message { topic: string; key: string; value: string; offset: number }
export interface Subscription { stop(): Promise<void> }
export interface Broker {
  publish(principal: string, topic: string, key: string, value: string): Promise<void>;
  /** onMessage resolving == commit offset. Throwing == no commit, redelivery. */
  subscribe(o: { principal: string; groupId: string; topics: string[]; onMessage: (m: Message) => Promise<void> }): Promise<Subscription>;
}
export class AclError extends Error {}

/** In-memory broker with the same semantics we rely on from Kafka: ordered log per topic, per-group committed offsets, redelivery, ACLs. */
export class MemoryBroker implements Broker {
  logs = new Map<string, Message[]>();
  private offsets = new Map<string, number>();
  private subs = new Set<{ stopped: boolean; busy: boolean }>();
  private groups: { groupId: string; topics: string[] }[] = [];
  /** principals allowed to produce anything (e.g. the ops/replay tool). */
  superUsers = new Set<string>(["ops"]);

  private allowed(principal: string, topic: string) {
    if (this.superUsers.has(principal)) return true;
    if (topic.endsWith(".dlq")) return canProduceDlq(principal, topic.slice(0, -4));
    return (TOPICS as string[]).includes(topic) && canProduce(principal as ServiceName, topic as Topic);
  }
  async publish(principal: string, topic: string, key: string, value: string) {
    if (!this.allowed(principal, topic)) throw new AclError(`principal ${principal} may not produce to ${topic}`);
    const log = this.logs.get(topic) ?? []; this.logs.set(topic, log);
    log.push({ topic, key, value, offset: log.length });
  }
  async subscribe(o: { principal: string; groupId: string; topics: string[]; onMessage: (m: Message) => Promise<void> }) {
    const state = { stopped: false, busy: false };
    this.subs.add(state); this.groups.push({ groupId: o.groupId, topics: o.topics });
    const loop = (async () => {
      while (!state.stopped) {
        let progressed = false;
        for (const t of o.topics) {
          const k = `${o.groupId}|${t}`; const off = this.offsets.get(k) ?? 0; const m = this.logs.get(t)?.[off];
          if (!m || state.stopped) continue;
          state.busy = true;
          try { await o.onMessage(m); this.offsets.set(k, off + 1); progressed = true; } catch { /* no commit: redeliver */ }
          finally { state.busy = false; }
        }
        if (!progressed) await new Promise((r) => setTimeout(r, 3));
      }
    })();
    return { stop: async () => { state.stopped = true; await loop; this.subs.delete(state); this.groups = this.groups.filter((g) => g.groupId !== o.groupId); } };
  }
  /** True when every live group has committed everything. */
  caughtUp() {
    for (const g of this.groups) for (const t of g.topics) if ((this.offsets.get(`${g.groupId}|${t}`) ?? 0) < (this.logs.get(t)?.length ?? 0)) return false;
    return ![...this.subs].some((s) => s.busy);
  }
  read(topic: string) { return this.logs.get(topic) ?? []; }
}
const canProduceDlq = (principal: string, base: string) => (TOPICS as string[]).includes(base) && ["order", "payment", "catalog", "email", "analytics"].includes(principal);

export type SaslCreds = { username: string; password: string; mechanism: "scram-sha-512" };
/** `sasl` may be a function so every module gets its OWN Kafka identity (svc-order, svc-payment, ...), even inside the modular monolith. */
export interface KafkaOpts { brokers: string[]; clientId: string; ssl?: boolean; sasl?: SaslCreds | ((principal: string) => SaslCreds | undefined) }
/** Production adapter (TLS + SASL; ACLs enforced by the broker, see aclPlan() and scripts/kafka-setup.mts). */
export class KafkaBroker implements Broker {
  private clients = new Map<string, KafkaClient>();
  private producers = new Map<string, ReturnType<KafkaClient["producer"]>>();
  constructor(private o: KafkaOpts) {}
  private client(principal: string) {
    let k = this.clients.get(principal);
    if (!k) {
      const sasl = typeof this.o.sasl === "function" ? this.o.sasl(principal) : this.o.sasl;
      k = new Kafka({ brokers: this.o.brokers, clientId: `${this.o.clientId}-${principal}`, ssl: this.o.ssl, sasl: sasl as SASLOptions | undefined, logLevel: logLevel.NOTHING });
      this.clients.set(principal, k);
    }
    return k;
  }
  private async producer(principal: string) {
    let p = this.producers.get(principal);
    if (!p) { p = this.client(principal).producer({ idempotent: true, maxInFlightRequests: 1 }); await p.connect(); this.producers.set(principal, p); }
    return p;
  }
  async publish(principal: string, topic: string, key: string, value: string) {
    await (await this.producer(principal)).send({ topic, acks: -1, messages: [{ key, value }] }); // key=orderId => per-order ordering
  }
  async subscribe(o: { principal: string; groupId: string; topics: string[]; onMessage: (m: Message) => Promise<void> }) {
    const consumer = this.client(o.principal).consumer({ groupId: o.groupId, retry: { retries: 3 } });
    // Resolve only when the group join succeeded; reject if the consumer crashes first (e.g. missing ACL), so a mis-permissioned service fails at startup instead of silently consuming nothing.
    const joined = new Promise<void>((resolve, reject) => {
      consumer.on(consumer.events.GROUP_JOIN, () => resolve());
      consumer.on(consumer.events.CRASH, (e) => reject(new AclError(`consumer ${o.principal}/${o.groupId} crashed: ${(e.payload.error as Error).message}`)));
    });
    joined.catch(() => undefined);
    await consumer.connect();
    for (const t of o.topics) await consumer.subscribe({ topic: t, fromBeginning: true }); // a NEW group must not miss events published before its first join (consumers are idempotent)
    // eachMessage resolving => offset committed; throwing => kafkajs retries without committing.
    consumer.run({ eachMessage: async ({ topic, message }) => o.onMessage({ topic, key: message.key?.toString() ?? "", value: message.value?.toString() ?? "", offset: Number(message.offset) }) }).catch(() => undefined);
    try { await joined; } catch (e) { await consumer.disconnect().catch(() => undefined); throw e; }
    return { stop: async () => { await consumer.disconnect(); } }; // graceful: finishes in-flight then leaves group
  }
  async close() { await Promise.all([...this.producers.values()].map((p) => p.disconnect())); this.producers.clear(); }
}
