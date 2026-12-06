// Creates topics + applies ACLs. Usage: KAFKA_BROKERS=h:9092 KAFKA_ADMIN_USER=admin KAFKA_ADMIN_PASSWORD=... pnpm kafka:setup
import { setupKafka } from "@platform/kit";
const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`missing ${n}`); return v; };
const r = await setupKafka({ brokers: need("KAFKA_BROKERS").split(","), ssl: process.env.KAFKA_SSL === "true", admin: { username: need("KAFKA_ADMIN_USER"), password: need("KAFKA_ADMIN_PASSWORD"), mechanism: "scram-sha-512" } });
console.log("kafka ready", r);
