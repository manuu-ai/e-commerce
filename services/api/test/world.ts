import http from "node:http";
import type { AddressInfo } from "node:net";
import * as argon2 from "argon2";
import { createLogger } from "@platform/config";
import {
  MemoryBroker, MemoryCartStore, MemoryJtiStore, MemoryLimiter, ServiceAuth, createTestDatabase, generateServiceKey, makePool, roleUrl, totp,
  type SecurityAlert, type SvcRole,
} from "@platform/kit";
import { createApi } from "../src/app";
import { prismaFor } from "../src/prisma";
import { makeIssuer, type UserCtx } from "../src/common";
import { FakeProvider } from "../src/payment/providers";
import { createGateway } from "../../gateway/src/gateway";
import { createEmailService, FakeEmailProvider } from "../../email/src/service";
import { createAnalyticsService } from "../../analytics/src/service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const ORIGIN = "https://shop.example";

export async function createWorld(o: { limits?: { global: number; sensitive: number; perUser: number; windowMs: number }; start?: boolean } = {}) {
  const db = await createTestDatabase();
  const pools = Object.fromEntries((["catalog", "orders", "payments", "identity", "email", "analytics"] as SvcRole[]).map((r) => [r, makePool(roleUrl(db.url, r), 30)])) as Record<SvcRole, ReturnType<typeof makePool>>;
  const state = { now: Date.now() };
  const clock = () => new Date(state.now);
  const broker = new MemoryBroker();
  const keys = { gateway: await generateServiceKey(), order: await generateServiceKey(), payment: await generateServiceKey(), catalog: await generateServiceKey(), identity: await generateServiceKey() };
  const eventKeys = { order: "ek-order", payment: "ek-payment", catalog: "ek-catalog", email: "ek-email", analytics: "ek-analytics" };
  const serviceAuth = new ServiceAuth({ gateway: keys.gateway.publicKey, order: keys.order.publicKey, payment: keys.payment.publicKey, catalog: keys.catalog.publicKey }, new MemoryJtiStore(), clock);
  const provider = new FakeProvider("whsec_test", clock);
  const logger = createLogger("test", "error");
  const alerts: SecurityAlert[] = [];
  const alert = (a: SecurityAlert) => { alerts.push(a); };

  const api = await createApi({
    prisma: { catalog: prismaFor(roleUrl(db.url, "catalog")) },
    pools: { catalog: pools.catalog, orders: pools.orders, payments: pools.payments, identity: pools.identity }, broker, logger, clock,
    privateKeys: { order: keys.order.privateKey, payment: keys.payment.privateKey, catalog: keys.catalog.privateKey }, serviceAuth, identityKey: keys.identity.privateKey,
    eventKeys, provider, cart: new MemoryCartStore(), alert, consumerBackoffMs: 1, argonOpts: { type: argon2.argon2id, memoryCost: 1024, timeCost: 2, parallelism: 1 },
  });
  const emailProvider = new FakeEmailProvider();
  const email = createEmailService({ pool: pools.email, broker, provider: emailProvider, keys: eventKeys, eventKey: eventKeys.email, logger, adminEmail: "ops@shop.example", clock, alert, backoffMs: 1, maxAttempts: 3 });
  const analytics = createAnalyticsService({ pool: pools.analytics, broker, keys: eventKeys, logger, auth: serviceAuth, alert, backoffMs: 1 });

  const apiServer = http.createServer(api.app.handler); await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
  const anServer = http.createServer(analytics.app.handler); await new Promise<void>((r) => anServer.listen(0, "127.0.0.1", r));
  const gw = createGateway({
    accessPublicKey: keys.identity.publicKey, serviceKey: keys.gateway.privateKey, clock, alert, logger, limiter: new MemoryLimiter(() => state.now),
    upstreams: { api: `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`, analytics: `http://127.0.0.1:${(anServer.address() as AddressInfo).port}` },
    allowedOrigins: [ORIGIN], limits: o.limits ?? { global: 100000, sensitive: 100000, perUser: 100000, windowMs: 60000 },
  });
  const gwServer = http.createServer(gw.handler); await new Promise<void>((r) => gwServer.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(gwServer.address() as AddressInfo).port}`;

  if (o.start !== false) { await api.start({ jobs: false }); await email.start(); await analytics.start(); }

  /** Pump relays and wait until every consumer has caught up (no fixed sleeps). */
  async function settle() {
    let quiet = 0;
    for (let i = 0; i < 600 && quiet < 3; i++) {
      let moved = 0;
      for (const r of [...api.relays, email.relay]) moved += await r.tick();
      await sleep(4);
      if (moved === 0 && broker.caughtUp()) quiet++; else quiet = 0;
    }
  }

  async function req(method: string, path: string, opt: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: Buffer | string } = {}) {
    const headers: Record<string, string> = { ...(opt.headers ?? {}) };
    if (opt.token) headers.authorization = `Bearer ${opt.token}`;
    let body: any = opt.raw;
    if (opt.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opt.body); }
    const r = await fetch(base + path, { method, headers, body });
    const text = await r.text(); let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json as Record<string, any>, headers: r.headers, text };
  }

  let n = 0;
  async function signup(email = `user${++n}_${Math.random().toString(36).slice(2, 7)}@example.com`, password = "Passw0rd!long") {
    await req("POST", "/auth/register", { body: { email, password } });
    const l = await req("POST", "/auth/login", { body: { email, password } });
    const userId = (await pools.identity.query("SELECT id FROM users WHERE email = $1", [email.toLowerCase()])).rows[0].id as string;
    return { email, password, token: l.body.accessToken as string, refresh: l.body.refreshToken as string, userId };
  }
  async function admin() {
    const email = `admin${++n}_${Math.random().toString(36).slice(2, 7)}@example.com`; const password = "Adm1nPassw0rd!";
    await req("POST", "/auth/register", { body: { email, password } });
    const { totpSecret } = await api.identity.makeAdmin(email);
    const l = await req("POST", "/auth/login", { body: { email, password, totp: totp(totpSecret, clock()) } });
    return { email, password, totpSecret, token: l.body.accessToken as string };
  }

  /** Seeds one product with a single variant. */
  async function seedVariant(stock: number, price = 5000, lowThreshold = 0) {
    const slug = "tee-" + Math.random().toString(36).slice(2, 8);
    const p = await api.catalog.createProduct({ name: "Tee " + slug, slug });
    const v = await api.catalog.createVariant({ productId: p.id, sku: "SKU-" + slug, size: "M", colour: "Black", priceCents: price, stock, lowThreshold });
    return { slug, productId: p.id as string, variantId: v.id as string };
  }
  async function checkoutAs(u: { token: string }, items: { variantId: string; qty: number }[], extra: Record<string, unknown> = {}, key = "k-" + Math.random().toString(36).slice(2)) {
    await req("PUT", "/cart", { token: u.token, body: { items } });
    return req("POST", "/checkout", { token: u.token, headers: { "idempotency-key": key }, body: { email: "buyer@example.com", address: { name: "A", line1: "1 Road", city: "Pune", postalCode: "411001", country: "IN" }, ...extra } });
  }
  async function pay(checkoutBody: Record<string, any>, type: "succeeded" | "failed" = "succeeded", o2: { id?: string; amountCents?: number } = {}) {
    const ref = (await pools.payments.query("SELECT provider_ref FROM payments WHERE id = $1", [checkoutBody.paymentId])).rows[0].provider_ref as string;
    const wh = provider.webhook(type, ref, o2);
    const r = await req("POST", "/webhooks/payment", { raw: wh.raw, headers: { "stripe-signature": wh.signature, "content-type": "application/json" } });
    return { ...r, wh };
  }
  const orderStatus = async (id: string) => (await pools.orders.query("SELECT status FROM orders WHERE id = $1", [id])).rows[0]?.status as string | undefined;

  /** Mint a service token as a given module (for module-boundary tests). */
  const token = (iss: "order" | "payment" | "catalog", aud: string, scope: string, ctx: Partial<UserCtx> = {}, at?: Date) =>
    makeIssuer(iss, keys[iss].privateKey, () => at ?? clock())(aud, scope, { role: "customer", correlationId: "test-cid", ...ctx });

  async function close() {
    await api.stop(); await email.stop(); await analytics.stop();
    for (const s of [gwServer, apiServer, anServer]) await new Promise((r) => s.close(r));
    await Promise.all(Object.values(pools).map((p) => p.end())); await db.drop();
  }
  return { db, pools, broker, api, email, emailProvider, analytics, provider, keys, eventKeys, serviceAuth, state, clock, alerts, req, signup, admin, seedVariant, checkoutAs, pay, orderStatus, settle, close, token, base, gw };
}
export type World = Awaited<ReturnType<typeof createWorld>>;
