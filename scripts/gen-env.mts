// Generates a local .env with fresh ES256 keypairs and random event-signing secrets.  Usage: pnpm gen:env
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { generatePemPair } from "@platform/kit";
const out: string[] = [];
for (const n of ["GATEWAY", "ORDER", "PAYMENT", "CATALOG", "IDENTITY"]) {
  const k = await generatePemPair();
  out.push(`KEY_${n}_PRIVATE="${k.privatePem.replace(/\n/g, "\\n")}"`, `KEY_${n}_PUBLIC="${k.publicPem.replace(/\n/g, "\\n")}"`);
}
for (const n of ["ORDER", "PAYMENT", "CATALOG", "EMAIL", "ANALYTICS"]) out.push(`EVENT_KEY_${n}=${randomBytes(32).toString("hex")}`);
out.push("DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/clothing", "REDIS_URL=redis://127.0.0.1:6379", "KAFKA_BROKERS=", "PAYMENT_PROVIDER=fake", "STRIPE_SECRET_KEY=", "STRIPE_WEBHOOK_SECRET=whsec_dev", "RESEND_API_KEY=", "EMAIL_FROM=Atelier <orders@example.com>", "ADMIN_ALERT_EMAIL=ops@example.com", "ALLOWED_ORIGINS=http://localhost:3000,http://localhost:3001");
fs.writeFileSync(".env", out.join("\n") + "\n", { mode: 0o600 });
console.log("wrote .env (git-ignored)");
