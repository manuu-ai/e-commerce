import http from "node:http";
import { randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import { CORRELATION_HEADER, runWithCorrelation, type Logger } from "@platform/config";
import { AuthError } from "./tokens";
import { counters, registry } from "./metrics";
import { captureError } from "./observability";

export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) { super(message ?? code); }
}
export const notFound = (what = "resource") => new HttpError(404, "not_found", `${what} not found`);

export interface Ctx<B = unknown> {
  req: http.IncomingMessage; res: http.ServerResponse; params: Record<string, string>; query: URLSearchParams;
  body: B; raw: Buffer; correlationId: string; headers: http.IncomingHttpHeaders;
}
type Handler = (c: Ctx) => Promise<unknown> | unknown;
interface Route { method: string; re: RegExp; keys: string[]; handler: Handler; raw: boolean; pattern: string; maxBody?: number }

/** Strict parse: unknown fields are rejected (no mass assignment). */
export function parseStrict<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const s = schema instanceof z.ZodObject ? schema.strict() : schema;
  return s.parse(data) as z.infer<S>;
}

export interface AppOpts { logger: Logger; maxBodyBytes?: number; health?: () => Promise<Record<string, string>>; service: string }

export class App {
  private routes: Route[] = [];
  /** runs before every route (auth etc.). Throwing short-circuits. */
  before?: (c: Ctx, route: string) => Promise<void>;
  constructor(private o: AppOpts) {}

  route(method: string, path: string, handler: Handler, opts: { raw?: boolean; maxBody?: number } = {}) {
    const keys: string[] = [];
    const re = new RegExp("^" + path.replace(/:([a-zA-Z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$");
    this.routes.push({ method, re, keys, handler, raw: !!opts.raw, pattern: path, maxBody: opts.maxBody });
  }
  get(p: string, h: Handler) { this.route("GET", p, h); }
  post(p: string, h: Handler, opts?: { raw?: boolean; maxBody?: number }) { this.route("POST", p, h, opts); }
  put(p: string, h: Handler) { this.route("PUT", p, h); }
  delete(p: string, h: Handler) { this.route("DELETE", p, h); }

  private async readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let n = 0;
    for await (const ch of req) { n += (ch as Buffer).length; if (n > limit) throw new HttpError(413, "payload_too_large"); chunks.push(ch as Buffer); }
    return Buffer.concat(chunks);
  }

  handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const cid = (req.headers[CORRELATION_HEADER] as string | undefined)?.slice(0, 64) || randomUUID();
    res.setHeader(CORRELATION_HEADER, cid);
    const started = process.hrtime.bigint();
    let routeName = "unmatched";
    await runWithCorrelation(cid, async () => {
      try {
        const url = new URL(req.url ?? "/", "http://x");
        if (url.pathname === "/healthz") return send(res, 200, { status: "ok", service: this.o.service });
        if (url.pathname === "/readyz") {
          const checks = this.o.health ? await this.o.health().catch(() => ({ self: "fail" })) : {};
          const ok = Object.values(checks).every((v) => v === "ok");
          return send(res, ok ? 200 : 503, { status: ok ? "ready" : "not_ready", service: this.o.service, checks });
        }
        if (url.pathname === "/metrics" && req.method === "GET") { res.setHeader("content-type", registry.contentType); res.end(await registry.metrics()); return; }
        const route = this.routes.find((r) => r.method === req.method && r.re.test(url.pathname));
        if (!route) throw notFound("route");
        routeName = route.pattern;
        const m = url.pathname.match(route.re)!;
        const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
        let raw: Buffer = Buffer.alloc(0), body: unknown = undefined;
        if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
          raw = await this.readBody(req, route.maxBody ?? this.o.maxBodyBytes ?? 100_000);
          if (!route.raw && raw.length) {
            if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type");
            try { body = JSON.parse(raw.toString("utf8")); } catch { throw new HttpError(400, "invalid_json"); }
          }
        }
        const ctx: Ctx = { req, res, params, query: url.searchParams, body, raw, correlationId: cid, headers: req.headers };
        if (this.before) await this.before(ctx, route.pattern);
        const out = await route.handler(ctx);
        if (!res.headersSent && !res.writableEnded) send(res, 200, out ?? { ok: true });
      } catch (err) {
        this.fail(res, err);
      } finally {
        counters.http.observe({ method: req.method ?? "", route: routeName, status: String(res.statusCode) }, Number(process.hrtime.bigint() - started) / 1e9);
      }
    });
  };

  private fail(res: http.ServerResponse, err: unknown) {
    if (res.headersSent) { res.end(); return; }
    if (err instanceof ZodError) return send(res, 400, { error: "validation_failed", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    if (err instanceof HttpError) return send(res, err.status, { error: err.code, message: err.status < 500 ? err.message : undefined });
    if (err instanceof AuthError) { counters.authFailures.inc({ code: err.code }); return send(res, err.status, { error: err.code }); }
    // never leak stack traces, SQL or hostnames
    captureError(err, { service: this.o.service });
    this.o.logger.error("unhandled error", { error: (err as Error)?.message, stack: (err as Error)?.stack });
    send(res, 500, { error: "internal_error" });
  }

  listen(port: number) {
    const server = http.createServer(this.handler);
    server.listen(port, "0.0.0.0");
    return server;
  }
}

export function send(res: http.ServerResponse, status: number, body: unknown) {
  res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body));
}

/** Rate limiting: fixed window counter. Memory impl for tests / single node, Redis impl for production. */
export interface Limiter { hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterSec: number }> }
export class MemoryLimiter implements Limiter {
  private w = new Map<string, { n: number; reset: number }>();
  constructor(private now: () => number = Date.now) {}
  async hit(key: string, limit: number, windowMs: number) {
    const t = this.now(); let e = this.w.get(key);
    if (!e || e.reset <= t) { e = { n: 0, reset: t + windowMs }; this.w.set(key, e); }
    e.n++;
    return { allowed: e.n <= limit, retryAfterSec: Math.ceil((e.reset - t) / 1000) };
  }
}
export class RedisLimiter implements Limiter {
  constructor(private r: { incr(k: string): Promise<number>; pexpire(k: string, ms: number): Promise<unknown>; pttl(k: string): Promise<number> }) {}
  async hit(key: string, limit: number, windowMs: number) {
    const k = `rl:${key}`; const n = await this.r.incr(k);
    if (n === 1) await this.r.pexpire(k, windowMs);
    return { allowed: n <= limit, retryAfterSec: Math.max(1, Math.ceil((await this.r.pttl(k)) / 1000)) };
  }
}

/** Circuit breaker + timeout for outbound calls. */
export class CircuitBreaker {
  private fails = 0; private openUntil = 0;
  constructor(private threshold = 5, private cooldownMs = 10_000, private now: () => number = Date.now) {}
  async call<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs = 5000): Promise<T> {
    if (this.now() < this.openUntil) throw new HttpError(503, "circuit_open");
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    try { const r = await fn(ac.signal); this.fails = 0; return r; }
    catch (e) { if (++this.fails >= this.threshold) this.openUntil = this.now() + this.cooldownMs; throw e; }
    finally { clearTimeout(t); }
  }
}

/** Cart store (Redis in prod, memory in tests). */
export interface CartItem { variantId: string; qty: number }
export interface CartStore { get(userId: string): Promise<CartItem[]>; set(userId: string, items: CartItem[]): Promise<void>; clear(userId: string): Promise<void> }
export class MemoryCartStore implements CartStore {
  private m = new Map<string, CartItem[]>();
  async get(u: string) { return this.m.get(u) ?? []; }
  async set(u: string, i: CartItem[]) { this.m.set(u, i); }
  async clear(u: string) { this.m.delete(u); }
}
export class RedisCartStore implements CartStore {
  constructor(private r: { get(k: string): Promise<string | null>; set(k: string, v: string, ex: "EX", s: number): Promise<unknown>; del(k: string): Promise<unknown> }) {}
  async get(u: string) { const v = await this.r.get(`cart:${u}`); return v ? (JSON.parse(v) as CartItem[]) : []; }
  async set(u: string, i: CartItem[]) { await this.r.set(`cart:${u}`, JSON.stringify(i), "EX", 7 * 86400); }
  async clear(u: string) { await this.r.del(`cart:${u}`); }
}
