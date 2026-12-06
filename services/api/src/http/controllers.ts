import { Body, Controller, Delete, Get, HttpCode, Inject, Module, Param, Post, Put, Req, Res, applyDecorators, type DynamicModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { z } from "zod";
import type { ServerResponse } from "node:http";
import { DlqTool, parseStrict, type MemoryBroker, type Pool } from "@platform/kit";
import type { Logger } from "@platform/config";
import type { ServiceAuth } from "@platform/kit";
import { CatalogModule } from "../catalog/catalog.module";
import { OrderModule } from "../order/order.module";
import { PaymentModule } from "../payment/payment.module";
import { IdentityModule } from "../identity/identity.module";
import { makeIssuer, type UserCtx } from "../common";
import { Access, AllExceptionsFilter, OkInterceptor, ServiceTokenGuard, T_LOGGER, T_SERVICE_AUTH, type ApiRequest } from "./platform";

export const T_ISSUE_ORDER = Symbol("ISSUE_ORDER"); export const T_DLQ = Symbol("DLQ"); export const T_POOLS = Symbol("POOLS"); export const T_CLOCK = Symbol("CLOCK");
const P200 = (path: string) => applyDecorators(Post(path), HttpCode(200)); // the API answers 200 to every successful POST
const idem = (r: ApiRequest) => { const v = r.headers["idempotency-key"]; return Array.isArray(v) ? v[0] : v; };
const first = (v: unknown) => (Array.isArray(v) ? String(v[0]) : typeof v === "string" ? v : undefined);

@Controller()
export class HealthController {
  constructor(@Inject(T_POOLS) private pools: Record<string, Pool>) {}
  @Get("healthz") @Access("none") live() { return { status: "ok", service: "api" }; }
  @Get("readyz") @Access("none") async ready(@Res() res: ServerResponse) {
    const checks: Record<string, string> = {};
    for (const [k, p] of Object.entries(this.pools)) checks[k] = await p.query("SELECT 1").then(() => "ok", () => "fail");
    const ok = Object.values(checks).every((v) => v === "ok");
    res.statusCode = ok ? 200 : 503; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ status: ok ? "ready" : "not_ready", service: "api", checks }));
  }
}
@Controller("auth") @Access("public")
export class AuthController {
  constructor(@Inject(IdentityModule) private identity: IdentityModule) {}
  @P200("register") register(@Body() b: unknown) { return this.identity.register(b); }
  @P200("login") login(@Body() b: unknown) { return this.identity.login(b); }
  @P200("refresh") refresh(@Body() b: unknown) { return this.identity.refresh(b); }
  @P200("logout") logout(@Body() b: unknown) { return this.identity.logout(b); }
  @P200("password-reset") reset(@Body() b: unknown) { return this.identity.requestPasswordReset(b); }
}
@Controller("catalog") @Access("public")
export class CatalogController {
  constructor(@Inject(CatalogModule) private catalog: CatalogModule) {}
  @Get("products") products(@Req() r: ApiRequest) { return this.catalog.listProducts(first(r.query.collection)); }
  @Get("collections") collections() { return this.catalog.listCollections(); }
  @Get("products/:slug") product(@Param("slug") slug: string) { return this.catalog.getProduct(slug); }
}
@Controller("webhooks") @Access("public")
export class WebhookController {
  constructor(@Inject(PaymentModule) private payment: PaymentModule) {}
  /** Public route, protected by the provider signature over the RAW body (raw bytes come from the edge middleware). */
  @P200("payment") hook(@Req() r: ApiRequest) { return this.payment.handleWebhook(r.rawBody, (r.headers["stripe-signature"] ?? r.headers["x-razorpay-signature"]) as string | undefined, r.correlationId); }
}
@Controller() @Access("user")
export class ShopController {
  constructor(@Inject(OrderModule) private order: OrderModule, @Inject(PaymentModule) private payment: PaymentModule, @Inject(IdentityModule) private identity: IdentityModule, @Inject(T_ISSUE_ORDER) private issue: ReturnType<typeof makeIssuer>) {}
  @Get("cart") cart(@Req() r: ApiRequest) { return this.order.getCart(r.user); }
  @Put("cart") setCart(@Req() r: ApiRequest) { return this.order.setCart(r.user, r.body); }
  @P200("checkout") checkout(@Req() r: ApiRequest) { return this.order.checkout(r.user, idem(r), r.body); }
  @Get("orders") orders(@Req() r: ApiRequest) { return this.order.listOrders(r.user); }
  @Get("orders/:id") one(@Req() r: ApiRequest, @Param("id") id: string) { return this.order.getOrder(r.user, id); }
  @P200("orders/:id/cancel") cancel(@Req() r: ApiRequest, @Param("id") id: string) { return this.order.cancel(r.user, id); }
  @P200("orders/:id/return") ret(@Req() r: ApiRequest, @Param("id") id: string) { return this.order.requestReturn(r.user, id); }
  @Get("orders/:id/events") async events(@Req() r: ApiRequest, @Res() res: ServerResponse, @Param("id") id: string) {
    const w = await this.order.watch(r.user, id, (s) => res.write(`event: status\ndata: ${JSON.stringify({ status: s })}\n\n`));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`event: status\ndata: ${JSON.stringify({ status: w.initial })}\n\n`);
    const hb = setInterval(() => res.write(": hb\n\n"), 15000);
    r.on("close", () => { clearInterval(hb); w.close(); });
  }
  @P200("payments/:id/refunds") async refund(@Req() r: ApiRequest, @Param("id") id: string) {
    const body = parseStrict(z.object({ amountCents: z.number().int().positive() }), r.body);
    const out = await this.payment.refund(await this.issue("payment", "payment:refund", r.user), { paymentId: id, amountCents: body.amountCents }, idem(r), { restock: false });
    if (r.user.role === "admin") await this.identity.audit(r.user.userId ?? "admin", "payment.refund", id, body, r.correlationId);
    return out;
  }
}
@Controller("admin") @Access("admin")
export class AdminController {
  constructor(@Inject(CatalogModule) private catalog: CatalogModule, @Inject(OrderModule) private order: OrderModule, @Inject(PaymentModule) private payment: PaymentModule, @Inject(IdentityModule) private identity: IdentityModule,
    @Inject(T_DLQ) private dlq: DlqTool, @Inject(T_CLOCK) private clock: () => Date) {}
  private aud(r: ApiRequest, action: string, target: string, meta: unknown) { return this.identity.audit(r.user.userId ?? "admin", action, target, meta, r.correlationId); }
  @P200("collections") async collection(@Req() r: ApiRequest) { const i = parseStrict(z.object({ name: z.string().min(1), slug: z.string().min(1) }), r.body); const out = await this.catalog.createCollection(i.name, i.slug); await this.aud(r, "collection.create", i.slug, i); return out; }
  @P200("products") async product(@Req() r: ApiRequest) {
    const i = parseStrict(z.object({ name: z.string().min(1).max(200), slug: z.string().regex(/^[a-z0-9-]+$/), description: z.string().max(5000).optional(), collectionId: z.string().uuid().optional(), imageUrl: z.string().url().optional() }), r.body);
    const out = await this.catalog.createProduct(i); await this.aud(r, "product.create", out.id, i); return out;
  }
  @P200("variants") async variant(@Req() r: ApiRequest) {
    const i = parseStrict(z.object({ productId: z.string().uuid(), sku: z.string().min(1).max(64), size: z.string().min(1).max(16), colour: z.string().min(1).max(32), priceCents: z.number().int().min(0).max(10_000_000), currency: z.string().length(3).optional(), stock: z.number().int().min(0).max(100000), lowThreshold: z.number().int().min(0).optional() }), r.body);
    const out = await this.catalog.createVariant(i); await this.aud(r, "variant.create", out.id, i); return out;
  }
  @Put("variants/:id/stock") async stock(@Req() r: ApiRequest, @Param("id") id: string) { const i = parseStrict(z.object({ onHand: z.number().int().min(0) }), r.body); await this.catalog.setStock(id, i.onHand); await this.aud(r, "stock.set", id, i); return { ok: true }; }
  @P200("coupons") coupon(@Req() r: ApiRequest) { return this.order.createCoupon(r.user, parseStrict(z.object({ code: z.string().min(2).max(40), percentOff: z.number().int().min(1).max(100), maxUses: z.number().int().min(1), expiresAt: z.string().datetime().optional() }), r.body)); }
  @Get("orders") orders(@Req() r: ApiRequest) { return this.order.listOrders(r.user); }
  @P200("orders/:id/advance") advance(@Req() r: ApiRequest, @Param("id") id: string) { return this.order.adminAdvance(r.user, id, parseStrict(z.object({ to: z.string() }), r.body).to); }
  @P200("orders/:id/approve-return") approve(@Req() r: ApiRequest, @Param("id") id: string) { return this.order.approveReturn(r.user, id, parseStrict(z.object({ itemReceived: z.boolean() }), r.body).itemReceived); }
  @Get("audit") audit() { return this.identity.auditLog(); }
  @Get("dlq/:topic") dlqList(@Param("topic") t: string) { return this.dlq.list(t); }
  @P200("dlq/:topic/replay") async replay(@Req() r: ApiRequest, @Param("topic") t: string) { const n = await this.dlq.replay(t, (r.body as { offsets?: number[] } | undefined)?.offsets); await this.aud(r, "dlq.replay", t, { n }); return { replayed: n }; }
  @P200("reconcile") async reconcile(@Req() r: ApiRequest) { const out = await this.payment.reconcile(new Date(this.clock().getTime() - 86400_000)); await this.aud(r, "reconcile.run", "payments", { mismatches: out.mismatches.length }); return out; }
}
export interface ApiGraph {
  catalog: CatalogModule; order: OrderModule; payment: PaymentModule; identity: IdentityModule; serviceAuth: ServiceAuth; logger: Logger;
  pools: Record<string, Pool>; issueOrder: ReturnType<typeof makeIssuer>; dlq: DlqTool; clock: () => Date; broker: MemoryBroker;
}
@Module({})
export class ApiHttpModule {
  static register(g: ApiGraph): DynamicModule {
    return {
      module: ApiHttpModule,
      controllers: [HealthController, AuthController, CatalogController, WebhookController, ShopController, AdminController],
      providers: [
        { provide: CatalogModule, useValue: g.catalog }, { provide: OrderModule, useValue: g.order }, { provide: PaymentModule, useValue: g.payment }, { provide: IdentityModule, useValue: g.identity },
        { provide: T_SERVICE_AUTH, useValue: g.serviceAuth }, { provide: T_LOGGER, useValue: g.logger }, { provide: T_POOLS, useValue: g.pools }, { provide: T_ISSUE_ORDER, useValue: g.issueOrder },
        { provide: T_DLQ, useValue: g.dlq }, { provide: T_CLOCK, useValue: g.clock },
        { provide: APP_GUARD, useClass: ServiceTokenGuard }, { provide: APP_INTERCEPTOR, useClass: OkInterceptor }, { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    };
  }
}
export type { UserCtx };
void Delete;
