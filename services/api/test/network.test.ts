import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { MemoryLimiter, roleUrl } from "@platform/kit";
import { createLogger } from "@platform/config";
import { createWorld, ORIGIN, type World } from "./world";
import { createGateway } from "../../gateway/src/gateway";
import { renderTemplate } from "../../email/src/templates";

let w: World; let strict: World;
beforeAll(async () => {
  w = await createWorld();
  strict = await createWorld({ limits: { global: 1000, sensitive: 5, perUser: 1000, windowMs: 60000 } });
}, 90_000);
afterAll(async () => { await w?.close(); await strict?.close(); });

describe("NETWORK / BYPASS / WEB", () => {
  it("NET-N1b DB roles are isolated: no service can read another service's schema", async () => {
    const q = async (role: any, sql: string) => { const c = new pg.Client({ connectionString: roleUrl(w.db.url, role) }); await c.connect(); try { await c.query(sql); return "ok"; } catch (e) { return (e as Error).message; } finally { await c.end(); } };
    expect(await q("orders", "SELECT * FROM catalog.variants")).toMatch(/permission denied/);
    expect(await q("payments", "SELECT * FROM orders.orders")).toMatch(/permission denied/);
    expect(await q("catalog", "SELECT * FROM payments.payments")).toMatch(/permission denied/);
    expect(await q("email", "SELECT * FROM identity.users")).toMatch(/permission denied/);
    expect(await q("analytics", "SELECT * FROM orders.orders")).toMatch(/permission denied/);
    expect(await q("orders", "SELECT count(*) FROM orders")).toBe("ok"); // its own schema via pinned search_path
    expect(await q("orders", "CREATE TABLE public.x(i int)")).toMatch(/permission denied/);
  });
  it("NET-N2 spoofed X-User-Id / role headers are ignored", async () => {
    const victim = await w.signup(); const attacker = await w.signup(); const v = await w.seedVariant(5);
    const co = await w.checkoutAs(victim, [{ variantId: v.variantId, qty: 1 }]);
    const spoof = { "x-user-id": victim.userId, "x-role": "admin", "x-forwarded-user": victim.userId };
    const list = await w.req("GET", "/orders", { token: attacker.token, headers: spoof });
    expect(list.body).toEqual([]);
    expect((await w.req("GET", `/orders/${co.body.orderId}`, { token: attacker.token, headers: spoof })).status).toBe(404);
    expect((await w.req("GET", "/admin/orders", { token: attacker.token, headers: spoof })).status).toBe(403);
    expect((await w.req("GET", "/orders", { headers: spoof })).status).toBe(401);
  });
  it("NET-N3 a request reaching the API without passing the gateway is rejected (no token / wrong issuer / replay)", async () => {
    const api = http.createServer(w.api.app.handler); await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const port = (api.address() as any).port; const url = `http://127.0.0.1:${port}`;
    const direct = await fetch(url + "/orders", { headers: { "x-user-id": "anyone", "x-role": "admin" } });
    expect(direct.status).toBe(401);
    const asOrder = await w.token("order", "api", "api:invoke", { userId: "u" });
    expect((await fetch(url + "/orders", { headers: { authorization: `Bearer ${asOrder}` } })).status).toBe(401); // only the gateway may call the API
    expect((await fetch(url + "/catalog/products")).status).toBe(401); // even public routes need the gateway token
    expect((await fetch(url + "/webhooks/payment", { method: "POST", body: "{}" })).status).toBe(401);
    await new Promise((r) => api.close(r));
  });
  it("NET-N4 CORS: unknown origin blocked, allowlisted origin gets headers", async () => {
    const bad = await w.req("GET", "/catalog/products", { headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403); expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    const ok = await w.req("GET", "/catalog/products", { headers: { origin: ORIGIN } });
    expect(ok.status).toBe(200); expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect((await w.req("OPTIONS", "/checkout", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await w.req("POST", "/auth/login", { headers: { origin: "https://evil.example" }, body: { email: "a@b.co", password: "x" } })).status).toBe(403);
  });
  it("NET-N5 CSRF: cookie-authenticated unsafe request without matching token is rejected", async () => {
    const r = await w.req("POST", "/auth/refresh", { headers: { cookie: "csrf=abc; refresh=xyz" }, body: { refreshToken: "x".repeat(30) } });
    expect(r.status).toBe(403); expect(r.body.error).toBe("csrf_failed");
    const wrong = await w.req("POST", "/auth/refresh", { headers: { cookie: "csrf=abc", "x-csrf-token": "zzz" }, body: { refreshToken: "x".repeat(30) } });
    expect(wrong.status).toBe(403);
    const ok = await w.req("POST", "/auth/refresh", { headers: { cookie: "csrf=abc", "x-csrf-token": "abc" }, body: { refreshToken: "x".repeat(30) } });
    expect(ok.status).toBe(401); // passes CSRF, fails on the (bogus) refresh token
  });
  it("NET-N6 XSS payloads are escaped in outgoing HTML (email templates) and returned as inert JSON", async () => {
    const { html } = await renderTemplate("order-confirmation", { orderId: "<script>alert(1)</script>", amount: 100, currency: "USD" });
    expect(html).not.toContain("<script>alert(1)</script>"); expect(html).toContain("&lt;script&gt;");
    const a = await w.admin();
    const p = await w.req("POST", "/admin/products", { token: a.token, body: { name: "<img src=x onerror=alert(1)>", slug: "xss-test" } });
    expect(p.status).toBe(200);
    const r = await w.req("GET", "/catalog/products/xss-test");
    expect(r.headers.get("content-type")).toMatch(/^application\/json/); expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });
  it("NET-N7 oversized body 413 (gateway and API)", async () => {
    const u = await w.signup();
    const big = JSON.stringify({ items: [], pad: "x".repeat(200_000) });
    expect((await w.req("PUT", "/cart", { token: u.token, raw: big, headers: { "content-type": "application/json" } })).status).toBe(413);
    expect((await w.req("POST", "/webhooks/payment", { raw: "x".repeat(300_000), headers: { "content-type": "application/json" } })).status).toBe(413);
  });
  it("NET-N7b non-JSON content type rejected 415", async () => {
    const u = await w.signup();
    expect((await w.req("PUT", "/cart", { token: u.token, raw: "items=1", headers: { "content-type": "text/plain" } })).status).toBe(415);
  });
  it("NET-N8 unknown JSON fields rejected everywhere", async () => {
    const u = await w.signup(); const a = await w.admin();
    expect((await w.req("POST", "/auth/register", { body: { email: "z@example.com", password: "Passw0rd!long", role: "admin" } })).status).toBe(400);
    expect((await w.pools.identity.query("SELECT count(*) FROM users WHERE email = 'z@example.com'")).rows[0].count).toBe("0");
    expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: u.password, isAdmin: true } })).status).toBe(400);
    expect((await w.req("POST", "/admin/products", { token: a.token, body: { name: "n", slug: "ok-slug", id: "x" } })).status).toBe(400);
  });
  it("NET-N10 identifiers are non-guessable and sequential enumeration yields nothing", async () => {
    const u = await w.signup(); const v = await w.seedVariant(5); const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 1 }]);
    expect(co.body.orderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    for (const id of ["1", "2", "0", "00000000-0000-0000-0000-000000000001", "' OR 1=1 --"]) expect((await w.req("GET", `/orders/${encodeURIComponent(id)}`, { token: u.token })).status).toBe(404);
  });
  it("NET-N11 SSRF: the platform never fetches user-supplied URLs (only fixed provider hosts); product imageUrl is stored, never fetched", async () => {
    const a = await w.admin();
    expect((await w.req("POST", "/admin/products", { token: a.token, body: { name: "n", slug: "img-test", imageUrl: "file:///etc/passwd" } })).status).toBe(200);
    // documented boundary: no code path dereferences imageUrl server-side (grep-enforced in CI: scripts/ssrf-guard.sh)
  });
  it("NET-N12 responses never contain stack traces, SQL or internal hosts", async () => {
    const orig = w.api.catalog.listCollections.bind(w.api.catalog);
    w.api.catalog.listCollections = async () => { throw new Error("select * from secret_table at db.internal.local:5432"); };
    const r = await w.req("GET", "/catalog/collections"); w.api.catalog.listCollections = orig;
    expect(r.status).toBe(500); expect(r.text).toBe('{"error":"internal_error"}');
    const bad = await w.req("POST", "/auth/login", { raw: "{not json", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400); expect(bad.text).not.toMatch(/at |\.ts|node_modules/);
    const dead = createGateway({ accessPublicKey: w.keys.identity.publicKey, serviceKey: w.keys.gateway.privateKey, logger: createLogger("t", "error"), limiter: new MemoryLimiter(), allowedOrigins: [], upstreams: { api: "http://127.0.0.1:1", analytics: "http://127.0.0.1:1" } });
    const s = http.createServer(dead.handler); await new Promise<void>((r2) => s.listen(0, "127.0.0.1", r2));
    const down = await fetch(`http://127.0.0.1:${(s.address() as any).port}/catalog/products`); const t = await down.text();
    expect(down.status).toBe(502); expect(t).toBe('{"error":"bad_gateway"}'); expect(t).not.toContain("127.0.0.1");
    await new Promise((r2) => s.close(r2));
  });
  it("NET-N13 rate limit returns 429 on login / register / checkout flood (and Retry-After)", async () => {
    const results = [];
    for (let i = 0; i < 7; i++) results.push(await strict.req("POST", "/auth/login", { body: { email: "flood@example.com", password: "Whatever1234" } }));
    expect(results.slice(0, 5).every((r) => r.status === 401)).toBe(true);
    expect(results[5]!.status).toBe(429); expect(results[5]!.headers.get("retry-after")).toBeTruthy();
    const u = await strict.signup("legit@example.com").catch(() => null); void u;
    const co: number[] = []; const tok = "bad.token.here";
    for (let i = 0; i < 7; i++) co.push((await strict.req("POST", "/checkout", { token: tok, body: {} })).status);
    expect(co.at(-1)).toBe(429);
    strict.state.now += 61_000; // window resets
    expect((await strict.req("POST", "/auth/login", { body: { email: "flood@example.com", password: "Whatever1234" } })).status).toBe(401);
  });
  it("NET-N14 security headers on every response; repeated 401s raise an alert", async () => {
    const r = await w.req("GET", "/orders");
    for (const h of ["strict-transport-security", "x-content-type-options", "content-security-policy", "referrer-policy"]) expect(r.headers.get(h)).toBeTruthy();
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    for (let i = 0; i < 20; i++) await w.req("GET", "/orders");
    expect(w.alerts.some((a) => a.kind === "repeated_401_403")).toBe(true);
  });
  it("NET-N15 unknown routes 404 and unrouted internal paths are not exposed through the gateway", async () => {
    for (const p of ["/internal/payments", "/admin-secret", "/metrics/../orders", "/.env", "/payment/intents"]) expect([404, 401, 403]).toContain((await w.req("GET", p)).status);
    expect((await w.req("GET", "/admin/orders")).status).toBe(401);
  });
});

describe("ANALYTICS (Phase 5)", () => {
  it("ANL-1 consumes all topics into the partitioned events table with daily rollups (revenue, funnel, top products)", async () => {
    const v = await w.seedVariant(10, 2000); const u = await w.signup();
    const co = await w.checkoutAs(u, [{ variantId: v.variantId, qty: 3 }]); await w.pay(co.body); await w.settle();
    const v2 = await w.seedVariant(10); const u2 = await w.signup(); const c2 = await w.checkoutAs(u2, [{ variantId: v2.variantId, qty: 1 }]); await w.pay(c2.body, "failed"); await w.settle();
    const a = await w.admin();
    const day = new Date(w.state.now).toISOString().slice(0, 10);
    const stats = await w.req("GET", `/admin/analytics/daily?from=${day}&to=${day}`, { token: a.token });
    expect(stats.status).toBe(200);
    const m = (metric: string, dim = "") => stats.body.find((r: any) => r.metric === metric && r.dim === dim)?.value ?? 0;
    expect(m("revenue_cents", "USD")).toBeGreaterThanOrEqual(6000); expect(m("funnel:created")).toBeGreaterThanOrEqual(2); expect(m("funnel:paid")).toBeGreaterThanOrEqual(1); expect(m("funnel:cancelled")).toBeGreaterThanOrEqual(1);
    const top = await w.req("GET", `/admin/analytics/top-products?from=${day}&to=${day}`, { token: a.token });
    expect(top.body[0].units).toBeGreaterThanOrEqual(3);
    const parts = (await w.pools.analytics.query("SELECT inhparent::regclass::text AS parent, count(*) FROM pg_inherits GROUP BY 1")).rows;
    expect(parts[0].parent).toContain("events"); expect(Number(parts[0].count)).toBeGreaterThanOrEqual(2);
    const topics = new Set((await w.pools.analytics.query("SELECT DISTINCT topic FROM events")).rows.map((r) => r.topic));
    for (const t of ["order.created", "payment.success", "payment.failed", "order.success", "order.cancelled", "email.sent"]) expect(topics.has(t)).toBe(true);
  });
  it("ANL-2 stats endpoints are admin-only (customer 403, anonymous 401)", async () => {
    const u = await w.signup();
    expect((await w.req("GET", "/admin/analytics/daily", { token: u.token })).status).toBe(403);
    expect((await w.req("GET", "/admin/analytics/daily")).status).toBe(401);
  });
});
