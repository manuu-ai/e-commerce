import http from "node:http";
import { randomUUID } from "node:crypto";
import type { KeyLike } from "jose";
import type { Logger } from "@platform/config";
import { CORRELATION_HEADER, runWithCorrelation } from "@platform/config";
import { AuthError, counters, registry, signServiceToken, verifyAccessToken, type Limiter, type Role, type SecurityAlert } from "@platform/kit";

export interface GatewayOpts {
  accessPublicKey: KeyLike; serviceKey: KeyLike;
  upstreams: { api: string; analytics: string };
  allowedOrigins: string[]; limiter: Limiter; logger: Logger;
  clock?: () => Date; trustProxy?: boolean; alert?: (a: SecurityAlert) => void;
  limits?: { global: number; sensitive: number; perUser: number; windowMs: number };
}

const SENSITIVE = [/^\/auth\/(login|register|refresh|password-reset)$/, /^\/checkout$/, /^\/admin\/coupons$/, /^\/coupon/];
const PUBLIC = [/^\/auth\//, /^\/catalog\//, /^\/webhooks\/payment$/];
const KNOWN = [/^\/auth\//, /^\/catalog\//, /^\/webhooks\/payment$/, /^\/cart$/, /^\/checkout$/, /^\/orders(\/|$)/, /^\/payments\//, /^\/admin\//];

const SECURITY_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export function createGateway(o: GatewayOpts) {
  const clock = o.clock ?? (() => new Date());
  const lim = o.limits ?? { global: 300, sensitive: 10, perUser: 600, windowMs: 60_000 };
  const bad401 = new Map<string, number>();

  const json = (res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...SECURITY_HEADERS, ...extra }); res.end(JSON.stringify(body));
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const cid = (req.headers[CORRELATION_HEADER] as string | undefined)?.match(/^[\w-]{1,64}$/)?.[0] ?? randomUUID();
    res.setHeader(CORRELATION_HEADER, cid);
    const started = process.hrtime.bigint();
    await runWithCorrelation(cid, async () => {
      try { await route(req, res, cid); }
      catch (e) {
        if (res.headersSent) { res.end(); return; }
        if (e instanceof AuthError) { counters.authFailures.inc({ code: e.code }); return json(res, e.status, { error: e.code }); }
        const he = e as { status?: number; code?: string };
        if (he.status && he.code) return json(res, he.status, { error: he.code });
        o.logger.error("gateway error", { error: (e as Error).message });
        json(res, 502, { error: "bad_gateway" }); // never leak upstream hosts / stack traces
      } finally { counters.http.observe({ method: req.method ?? "", route: "gateway", status: String(res.statusCode) }, Number(process.hrtime.bigint() - started) / 1e9); }
    });
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse, cid: string) {
    const url = new URL(req.url ?? "/", "http://gw");
    const path = url.pathname; const method = req.method ?? "GET";
    const ip = (o.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "") || req.socket.remoteAddress || "unknown";

    if (path === "/healthz") return json(res, 200, { status: "ok", service: "gateway" });
    if (path === "/readyz") return json(res, 200, { status: "ready", service: "gateway" });
    if (path === "/metrics") { res.writeHead(200, { "content-type": registry.contentType }); return res.end(await registry.metrics()); }

    // --- CORS allowlist
    const origin = req.headers.origin;
    const originOk = !origin || o.allowedOrigins.includes(origin);
    if (origin && originOk) { res.setHeader("access-control-allow-origin", origin); res.setHeader("vary", "origin"); res.setHeader("access-control-allow-headers", "authorization,content-type,idempotency-key,x-csrf-token,x-correlation-id"); res.setHeader("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS"); }
    if (method === "OPTIONS") { res.writeHead(originOk ? 204 : 403, SECURITY_HEADERS); return void res.end(); }
    const unsafe = method !== "GET" && method !== "HEAD";
    if (origin && !originOk) return json(res, 403, { error: "origin_not_allowed" });

    // --- rate limits: global per IP, stricter on sensitive routes
    const g = await o.limiter.hit(`ip:${ip}`, lim.global, lim.windowMs);
    if (!g.allowed) return json(res, 429, { error: "rate_limited" }, { "retry-after": String(g.retryAfterSec) });
    if (SENSITIVE.some((r) => r.test(path)) && unsafe) {
      const s = await o.limiter.hit(`sens:${ip}:${path}`, lim.sensitive, lim.windowMs);
      if (!s.allowed) return json(res, 429, { error: "rate_limited" }, { "retry-after": String(s.retryAfterSec) });
    }
    if (!KNOWN.some((r) => r.test(path))) return json(res, 404, { error: "not_found" });

    // --- authentication (JWT verified here; upstream never sees the user's token)
    const isPublic = PUBLIC.some((r) => r.test(path));
    let user: { sub?: string; role: Role; mfa: boolean } = { role: "anonymous", mfa: false };
    const authz = req.headers.authorization;
    if (authz) {
      try { user = await verifyAccessToken(o.accessPublicKey, authz.replace(/^Bearer /i, ""), clock()); }
      catch (e) { await noteFailure(ip); throw e; }
    } else if (!isPublic) { await noteFailure(ip); throw new AuthError(401, "missing_token"); }
    if (user.sub) { const u = await o.limiter.hit(`user:${user.sub}`, lim.perUser, lim.windowMs); if (!u.allowed) return json(res, 429, { error: "rate_limited" }, { "retry-after": String(u.retryAfterSec) }); }
    if (path.startsWith("/admin/") && user.role !== "admin") { await noteFailure(ip); throw new AuthError(403, "forbidden"); }

    // --- CSRF: cookie-authenticated unsafe requests need a matching double-submit token (bearer-only requests are CSRF-immune)
    if (unsafe && req.headers.cookie && !authz) {
      const cookieTok = /(?:^|;\s*)csrf=([^;]+)/.exec(req.headers.cookie)?.[1];
      if (!cookieTok || req.headers["x-csrf-token"] !== cookieTok) return json(res, 403, { error: "csrf_failed" });
    }

    // --- input limits
    const isWebhook = path === "/webhooks/payment";
    const maxBody = isWebhook ? 256_000 : 100_000;
    if (unsafe && !isWebhook && Number(req.headers["content-length"] ?? 0) > 0 && !String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "unsupported_media_type" });
    if (Number(req.headers["content-length"] ?? 0) > maxBody) return json(res, 413, { error: "payload_too_large" });

    // --- route mapping
    const analytics = path.startsWith("/admin/analytics/");
    const target = analytics ? o.upstreams.analytics : o.upstreams.api;
    const upPath = analytics ? path.replace("/admin/analytics", "/stats") : path;

    // --- mint a fresh single-use service token; strip anything identity-like from the client
    const token = await signServiceToken(o.serviceKey, { iss: "gateway", aud: analytics ? "analytics" : "api", scope: analytics ? "analytics:read" : "api:invoke", correlationId: cid, userId: user.sub, role: user.role, mfa: user.mfa, now: clock() });
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, [CORRELATION_HEADER]: cid };
    for (const h of ["content-type", "idempotency-key", "stripe-signature", "x-razorpay-signature"]) { const v = req.headers[h]; if (typeof v === "string") headers[h] = v; }

    const chunks: Buffer[] = []; let n = 0;
    if (unsafe) for await (const ch of req) { n += (ch as Buffer).length; if (n > maxBody) return json(res, 413, { error: "payload_too_large" }); chunks.push(ch as Buffer); }
    const body = Buffer.concat(chunks);
    if (unsafe) headers["content-length"] = String(body.length);

    const sse = path.endsWith("/events");
    await new Promise<void>((resolve, reject) => {
      const u = new URL(upPath + url.search, target);
      const up = http.request(u, { method, headers, timeout: sse ? 0 : 10_000 }, (r) => {
        const out: Record<string, string | string[]> = { ...SECURITY_HEADERS };
        for (const h of ["content-type", "x-correlation-id"]) if (r.headers[h]) out[h] = r.headers[h] as string;
        if (sse) { out["cache-control"] = "no-cache"; delete out["content-security-policy"]; }
        res.writeHead(r.statusCode ?? 502, out);
        r.pipe(res); r.on("end", resolve); r.on("error", reject);
        res.on("close", () => { up.destroy(); resolve(); });
      });
      up.on("timeout", () => up.destroy(new Error("upstream timeout")));
      up.on("error", reject);
      up.end(unsafe ? body : undefined);
    });
  }

  async function noteFailure(ip: string) {
    const n = (bad401.get(ip) ?? 0) + 1; bad401.set(ip, n);
    if (n === 20) o.alert?.({ kind: "repeated_401_403", detail: `ip ${ip}` });
    if (bad401.size > 10_000) bad401.clear();
  }

  return { handler: handle, listen(port: number) { const s = http.createServer(handle); s.listen(port, "0.0.0.0"); return s; } };
}
