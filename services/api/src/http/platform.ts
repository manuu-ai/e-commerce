import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ArgumentsHost, CallHandler, CanActivate, Catch, ExceptionFilter, ExecutionContext, Inject, Injectable, NestInterceptor, NotFoundException, SetMetadata, HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ZodError } from "zod";
import { map, type Observable } from "rxjs";
import { CORRELATION_HEADER, runWithCorrelation, type Logger } from "@platform/config";
import { AuthError, HttpError, captureError, ServiceAuth, counters, registry, send } from "@platform/kit";
import type { UserCtx } from "../common";

export type Level = "none" | "public" | "user" | "admin";
export const LEVEL = "access-level";
/** Access level for a route. A route WITHOUT this decorator is treated as admin-only (fail closed). */
export const Access = (l: Level) => SetMetadata(LEVEL, l);
export const T_SERVICE_AUTH = Symbol("SERVICE_AUTH"); export const T_LOGGER = Symbol("LOGGER");

export interface ApiRequest extends IncomingMessage { body?: unknown; rawBody: Buffer; correlationId: string; user: UserCtx; route?: { path: string }; query: Record<string, unknown>; params: Record<string, string> }

/** The ONLY accepted identity is a verified, short-lived, single-use service token minted by the gateway. X-User-* headers are ignored. */
@Injectable()
export class ServiceTokenGuard implements CanActivate {
  constructor(@Inject(Reflector) private reflector: Reflector, @Inject(T_SERVICE_AUTH) private auth: ServiceAuth) {}
  async canActivate(ctx: ExecutionContext) {
    const level = this.reflector.getAllAndOverride<Level | undefined>(LEVEL, [ctx.getHandler(), ctx.getClass()]) ?? "admin";
    if (level === "none") return true;
    const req = ctx.switchToHttp().getRequest<ApiRequest>();
    const h = req.headers.authorization;
    const claims = await this.auth.verify(h?.startsWith("Bearer ") ? h.slice(7) : undefined, { aud: "api", scope: "api:invoke", iss: ["gateway"] });
    const u: UserCtx = { userId: claims.userId, role: claims.role, mfa: claims.mfa, correlationId: claims.correlationId };
    req.user = u;
    if (level === "user" && (u.role === "anonymous" || !u.userId)) throw new AuthError(401, "login_required");
    if (level === "admin") { if (u.role !== "admin") throw new AuthError(403, "forbidden"); if (!u.mfa) throw new AuthError(403, "mfa_required"); }
    return true;
  }
}
/** Handlers returning nothing answer {ok:true}. */
@Injectable()
export class OkInterceptor implements NestInterceptor {
  intercept(_c: ExecutionContext, next: CallHandler): Observable<unknown> { return next.handle().pipe(map((v) => v ?? { ok: true })); }
}
export function fail(res: ServerResponse, err: unknown, logger: Logger) {
  if (res.headersSent) { res.end(); return; }
  if (err instanceof ZodError) return send(res, 400, { error: "validation_failed", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
  if (err instanceof HttpError) return send(res, err.status, { error: err.code, message: err.status < 500 ? err.message : undefined });
  if (err instanceof AuthError) { counters.authFailures.inc({ code: err.code }); return send(res, err.status, { error: err.code }); }
  if (err instanceof NotFoundException) return send(res, 404, { error: "not_found", message: "route not found" });
  if (err instanceof HttpException && err.getStatus() < 500) return send(res, err.getStatus(), { error: "bad_request" });
  captureError(err, { service: "api" });
  logger.error("unhandled error", { error: (err as Error)?.message, stack: (err as Error)?.stack }); // never leak stack traces, SQL or hostnames
  send(res, 500, { error: "internal_error" });
}
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(@Inject(T_LOGGER) private logger: Logger) {}
  catch(err: unknown, host: ArgumentsHost) { fail(host.switchToHttp().getResponse<ServerResponse>(), err, this.logger); }
}

/** Express-level middleware: correlation id, metrics and strict body reading (size limit, JSON-only, raw bytes kept for webhook signatures). */
export function edgeMiddleware(logger: Logger, o: { maxBodyBytes?: number; rawRoutes?: Record<string, number> } = {}) {
  const rawRoutes = o.rawRoutes ?? {};
  return (req: ApiRequest, res: ServerResponse, next: (e?: unknown) => void) => {
    const cid = (req.headers[CORRELATION_HEADER] as string | undefined)?.slice(0, 64) || randomUUID();
    res.setHeader(CORRELATION_HEADER, cid); req.correlationId = cid;
    const started = process.hrtime.bigint();
    res.on("finish", () => counters.http.observe({ method: req.method ?? "", route: req.route?.path ?? "unmatched", status: String(res.statusCode) }, Number(process.hrtime.bigint() - started) / 1e9));
    void runWithCorrelation(cid, async () => {
      try {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path === "/metrics" && req.method === "GET") { res.setHeader("content-type", registry.contentType); res.end(await registry.metrics()); return; }
        req.rawBody = Buffer.alloc(0);
        if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
          const isRaw = path in rawRoutes; const limit = rawRoutes[path] ?? o.maxBodyBytes ?? 100_000;
          const chunks: Buffer[] = []; let n = 0;
          for await (const ch of req) { n += (ch as Buffer).length; if (n > limit) throw new HttpError(413, "payload_too_large"); chunks.push(ch as Buffer); }
          req.rawBody = Buffer.concat(chunks);
          if (!isRaw && req.rawBody.length) {
            if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "unsupported_media_type");
            try { req.body = JSON.parse(req.rawBody.toString("utf8")); } catch { throw new HttpError(400, "invalid_json"); }
          }
        }
        next();
      } catch (e) { fail(res, e, logger); }
    });
  };
}
