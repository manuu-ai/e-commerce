import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import http from "node:http";

/* ---------- env validation ---------- */
const baseEnv = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  PORT: z.coerce.number().int().positive().default(3000),
});
/** Validate process.env at boot; crash with a readable message if invalid. */
export function loadEnv<S extends z.ZodRawShape>(extra: S = {} as S, source: NodeJS.ProcessEnv = process.env) {
  const r = baseEnv.extend(extra).safeParse(source);
  if (!r.success) throw new Error("Invalid environment: " + r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

/* ---------- correlation id + structured logging ---------- */
const als = new AsyncLocalStorage<{ correlationId: string }>();
export const CORRELATION_HEADER = "x-correlation-id";
export const runWithCorrelation = <T>(correlationId: string | undefined, fn: () => T) =>
  als.run({ correlationId: correlationId || randomUUID() }, fn);
export const currentCorrelationId = () => als.getStore()?.correlationId;

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const REDACT = /(authorization|password|token|secret|cookie|card)/i;
const redact = (v: unknown): unknown =>
  v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, REDACT.test(k) ? "[REDACTED]" : redact(x)]))
    : v;

export function createLogger(service: string, level: keyof typeof LEVELS = "info", write: (s: string) => void = (s) => process.stdout.write(s + "\n")) {
  const log = (lvl: keyof typeof LEVELS, msg: string, extra?: Record<string, unknown>) => {
    if (LEVELS[lvl] < LEVELS[level]) return;
    write(JSON.stringify({ time: new Date().toISOString(), level: lvl, service, correlationId: currentCorrelationId(), msg, ...(redact(extra) as object) }));
  };
  return { debug: (m: string, e?: Record<string, unknown>) => log("debug", m, e), info: (m: string, e?: Record<string, unknown>) => log("info", m, e),
    warn: (m: string, e?: Record<string, unknown>) => log("warn", m, e), error: (m: string, e?: Record<string, unknown>) => log("error", m, e) };
}
export type Logger = ReturnType<typeof createLogger>;

/* ---------- health pattern: /healthz (liveness) and /readyz (dependency checks) ---------- */
export type ReadinessCheck = () => Promise<void>;
export function healthHandler(service: string, checks: Record<string, ReadinessCheck> = {}) {
  return async (url: string) => {
    if (url === "/healthz") return { status: 200, body: { status: "ok", service } };
    if (url === "/readyz") {
      const results: Record<string, string> = {};
      let ok = true;
      for (const [name, check] of Object.entries(checks)) {
        try { await Promise.race([check(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000))]); results[name] = "ok"; }
        catch { results[name] = "fail"; ok = false; }
      }
      return { status: ok ? 200 : 503, body: { status: ok ? "ready" : "not_ready", service, checks: results } };
    }
    return null;
  };
}

/** Minimal HTTP server exposing health + correlation handling; Nest apps reuse healthHandler in Phase 2. */
export function startHealthServer(service: string, port: number, checks: Record<string, ReadinessCheck> = {}, logger?: Logger) {
  const handle = healthHandler(service, checks);
  const server = http.createServer(async (req, res) => {
    const cid = (req.headers[CORRELATION_HEADER] as string) || randomUUID();
    res.setHeader(CORRELATION_HEADER, cid);
    await runWithCorrelation(cid, async () => {
      const r = await handle(req.url ?? "/");
      res.statusCode = r?.status ?? 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(r?.body ?? { error: "not_found" }));
      logger?.debug("request", { method: req.method, url: req.url, status: res.statusCode });
    });
  });
  server.listen(port, "0.0.0.0");
  const shutdown = () => { logger?.info("shutting down"); server.close(() => process.exit(0)); };
  process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
  return server;
}
