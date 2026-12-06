/**
 * LOCAL DEMO ONLY: runs gateway + api + email + analytics in one process with an in-memory broker and a fake payment provider.
 * Refuses to run when NODE_ENV=production. Real deployments use the four service mains + Redpanda.
 */
import http from "node:http";
import { loadEnvFile } from "node:process";
import argon2 from "argon2";
import { createLogger } from "@platform/config";
import { MemoryBroker, MemoryCartStore, MemoryJtiStore, MemoryLimiter, ServiceAuth, generateServiceKey, makePool, migrate, roleUrl, totp } from "@platform/kit";
import { createApi } from "./app";
import { prismaFor } from "./prisma";
import { FakeProvider } from "./payment/providers";
import { createGateway } from "../../gateway/src/gateway";
import { createEmailService, FakeEmailProvider, ResendProvider } from "../../email/src/service";
import { createAnalyticsService } from "../../analytics/src/service";
import pg from "pg";

try { loadEnvFile("../../.env"); } catch { /* .env is optional; CI and production inject env directly. */ }

if (process.env.NODE_ENV === "production") throw new Error("dev-all must not run in production");
const admin = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgresql://app:app@127.0.0.1:5432/app";
{ const u = new URL(admin); const n = u.pathname.slice(1); u.pathname = "/postgres"; const c = new pg.Client({ connectionString: u.toString() }); await c.connect(); if (!(await c.query("SELECT 1 FROM pg_database WHERE datname=$1", [n])).rowCount) await c.query(`CREATE DATABASE ${n}`); await c.end(); }
await migrate(admin);
const logger = createLogger("dev", "info");
const roles = ["catalog", "orders", "payments", "identity", "email", "analytics"] as const;
const pools = Object.fromEntries(roles.map((r) => [r, makePool(roleUrl(admin, r), 10)])) as Record<(typeof roles)[number], ReturnType<typeof makePool>>;
const k = { gateway: await generateServiceKey(), order: await generateServiceKey(), payment: await generateServiceKey(), catalog: await generateServiceKey(), identity: await generateServiceKey() };
const ek = { order: "dev-order", payment: "dev-payment", catalog: "dev-catalog", email: "dev-email", analytics: "dev-analytics" };
const auth = new ServiceAuth({ gateway: k.gateway.publicKey, order: k.order.publicKey, payment: k.payment.publicKey, catalog: k.catalog.publicKey }, new MemoryJtiStore());
const broker = new MemoryBroker(); const provider = new FakeProvider("whsec_dev");
const alert = (a: unknown) => logger.warn("security_alert", a as never);
const api = await createApi({ pools, prisma: { catalog: prismaFor(roleUrl(admin, "catalog")) }, broker, logger, serviceAuth: auth, cart: new MemoryCartStore(), provider, alert, identityKey: k.identity.privateKey, eventKeys: ek, privateKeys: { order: k.order.privateKey, payment: k.payment.privateKey, catalog: k.catalog.privateKey }, argonOpts: { type: argon2.argon2id, memoryCost: 4096, timeCost: 2, parallelism: 1 } });
const emailProvider = process.env.RESEND_API_KEY && process.env.EMAIL_FROM
  ? new ResendProvider(process.env.RESEND_API_KEY, process.env.EMAIL_FROM)
  : new FakeEmailProvider();
const email = createEmailService({ pool: pools.email, broker, provider: emailProvider, keys: ek, eventKey: ek.email, logger, adminEmail: process.env.ADMIN_EMAIL ?? "ops@example.com", alert });
const analytics = createAnalyticsService({ pool: pools.analytics, broker, keys: ek, logger, auth, alert });
const listen = (h: http.RequestListener, p: number) => new Promise<http.Server>((r) => { const s = http.createServer(h); s.listen(p, "127.0.0.1", () => r(s)); });
await listen(api.app.handler, 4001); await listen(analytics.app.handler, 4003);
const gw = createGateway({ accessPublicKey: k.identity.publicKey, serviceKey: k.gateway.privateKey, logger, limiter: new MemoryLimiter(), alert, upstreams: { api: "http://127.0.0.1:4001", analytics: "http://127.0.0.1:4003" }, allowedOrigins: ["http://localhost:3000", "http://localhost:3001", ...(process.env.EXTRA_ORIGINS?.split(",") ?? [])], limits: { global: 600, sensitive: 60, perUser: 600, windowMs: 60000 } });
await api.start(); await email.start(); await analytics.start();
setInterval(() => { for (const r of [email.relay]) void r.tick().catch(() => undefined); }, 200);

/* ---- seed (first run only) ---- */
const ADMIN = { email: "admin@atelier.test", password: "Adm1n-Passw0rd!" };
if (!(await pools.catalog.query("SELECT 1 FROM products LIMIT 1")).rowCount) {
  const col: Record<string, string> = {};
  for (const [n, s] of [["Outerwear", "outerwear"], ["Tops", "tops"], ["Bottoms", "bottoms"]] as const) col[s] = (await api.catalog.createCollection(n, s)).id;
  const items: [string, string, string, number, string[]][] = [
    ["Field Jacket", "outerwear", "Water-resistant waxed cotton with a corduroy collar.", 18900, ["Olive", "Black"]], ["Wool Overcoat", "outerwear", "Single-breasted Italian wool, fully lined.", 32900, ["Charcoal", "Camel"]],
    ["Heavyweight Tee", "tops", "280gsm combed cotton, pre-washed, boxy fit.", 4500, ["White", "Black", "Sand"]], ["Oxford Shirt", "tops", "Brushed Oxford with a button-down collar.", 7900, ["Blue", "White"]],
    ["Merino Crew", "tops", "Fine-gauge extra-fine merino, machine washable.", 11900, ["Navy", "Grey"]], ["Selvedge Jeans", "bottoms", "14oz Japanese selvedge denim, straight leg.", 14900, ["Indigo"]],
    ["Pleated Trouser", "bottoms", "Relaxed tapered wool-blend trouser.", 12900, ["Black", "Stone"]], ["Cargo Short", "bottoms", "Ripstop cotton with bellows pockets.", 6900, ["Olive", "Sand"]],
  ];
  let n = 0;
  for (const [name, c, description, price, colours] of items) {
    const slug = name.toLowerCase().replace(/[^a-z]+/g, "-");
    const p = await api.catalog.createProduct({ name, slug, description, collectionId: col[c] });
    for (const colour of colours) for (const size of ["S", "M", "L", "XL"]) await api.catalog.createVariant({ productId: p.id, sku: `${slug}-${colour}-${size}`.toUpperCase(), size, colour, priceCents: price, stock: 12 + (n++ % 7) * 3, lowThreshold: 3 });
  }
  await api.identity.register(ADMIN); await api.identity.makeAdmin(ADMIN.email);
}
const adminSecret = (await pools.identity.query("SELECT mfa_secret FROM users WHERE email = $1", [ADMIN.email])).rows[0]?.mfa_secret as string | undefined;

/** Demo-only helpers in front of the real gateway: simulate the provider's webhook and expose the demo admin's TOTP. */
const front = http.createServer(async (req, res) => {
  const cors = { "access-control-allow-origin": req.headers.origin ?? "*", "access-control-allow-headers": "content-type, authorization, idempotency-key", "content-type": "application/json" };
  if (req.url?.startsWith("/dev/")) {
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (req.url === "/dev/admin-totp") { res.writeHead(200, cors); return res.end(JSON.stringify({ email: ADMIN.email, password: ADMIN.password, code: adminSecret ? totp(adminSecret) : null })); }
    if (req.url === "/dev/pay" && req.method === "POST") {
      let b = ""; for await (const c of req) b += c; const { paymentId, outcome } = JSON.parse(b || "{}");
      const ref = (await pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [paymentId])).rows[0]?.provider_ref;
      if (!ref) { res.writeHead(404, cors); return res.end("{}"); }
      const wh = provider.webhook(outcome === "failed" ? "failed" : "succeeded", ref, {});
      const r = await fetch("http://127.0.0.1:4000/webhooks/payment", { method: "POST", headers: { "stripe-signature": wh.signature, "content-type": "application/json" }, body: wh.raw });
      res.writeHead(r.status, cors); return res.end(await r.text());
    }
  }
  return gw.handler(req, res);
});
front.listen(4000, "0.0.0.0", () => logger.info("dev stack up", { gateway: "http://localhost:4000", admin: ADMIN.email }));
process.on("SIGINT", async () => { await api.stop(); process.exit(0); });
