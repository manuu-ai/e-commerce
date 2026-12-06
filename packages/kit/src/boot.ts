import { KafkaBroker, MemoryBroker, type Broker } from "./broker";
import { RedisLimiter, RedisCartStore, MemoryLimiter, MemoryCartStore } from "./http";
import { Redis } from "ioredis";
export const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`missing required env ${n}`); return v; };
/** Kafka credentials per principal: KAFKA_SASL_PASSWORD_<PRINCIPAL> (user svc-<principal>); falls back to one shared KAFKA_SASL_USER/PASSWORD. */
export function kafkaSasl(principal: string, env: NodeJS.ProcessEnv = process.env) {
  const own = env[`KAFKA_SASL_PASSWORD_${principal.toUpperCase()}`];
  if (own) return { username: `svc-${principal}`, password: own, mechanism: "scram-sha-512" as const };
  return env.KAFKA_SASL_USER ? { username: env.KAFKA_SASL_USER, password: env.KAFKA_SASL_PASSWORD ?? need("KAFKA_SASL_PASSWORD"), mechanism: "scram-sha-512" as const } : undefined;
}
export function brokerFromEnv(clientId: string): Broker {
  const b = process.env.KAFKA_BROKERS;
  if (!b) { if (process.env.NODE_ENV === "production") throw new Error("KAFKA_BROKERS required in production"); return new MemoryBroker(); }
  return new KafkaBroker({ brokers: b.split(","), clientId, ssl: process.env.KAFKA_SSL === "true", sasl: (p) => kafkaSasl(p) });
}
export function redisFromEnv() { const u = process.env.REDIS_URL; return u ? new Redis(u, { maxRetriesPerRequest: 2 }) : undefined; }
export function limiterAndCart() { const r = redisFromEnv(); return r ? { redis: r, limiter: new RedisLimiter(r as never), cart: new RedisCartStore(r as never) } : { redis: undefined, limiter: new MemoryLimiter(), cart: new MemoryCartStore() }; }
export function onShutdown(fn: () => Promise<void>) {
  let done = false;
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { if (done) return; done = true; fn().finally(() => process.exit(0)); });
}
