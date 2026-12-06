import type { KeyLike } from "jose";
import http from "node:http";
import "reflect-metadata";
import type { PrismaClient } from "@prisma/client";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Logger } from "@platform/config";
import {
  DlqTool, OutboxRelay, ServiceAuth, runConsumer,
  type Broker, type CartStore, type EventKeys, type Pool, type SecurityAlert, type Subscription, type MemoryBroker,
} from "@platform/kit";
import { CatalogModule } from "./catalog/catalog.module";
import { OrderModule } from "./order/order.module";
import { PaymentModule } from "./payment/payment.module";
import { IdentityModule } from "./identity/identity.module";
import type { PaymentProvider } from "./payment/providers";
import { makeIssuer, type ModuleDeps } from "./common";
import { ApiHttpModule } from "./http/controllers";
import { edgeMiddleware } from "./http/platform";

export interface ApiDeps {
  /** Prisma client connected as the catalog DB role (least privilege). */
  prisma: { catalog: PrismaClient };
  pools: { catalog: Pool; orders: Pool; payments: Pool; identity: Pool };
  broker: Broker;
  logger: Logger;
  clock?: () => Date;
  /** private keys per issuer: gateway, catalog, order, payment (service tokens) and identity (user access tokens). */
  privateKeys: Record<"order" | "payment" | "catalog", KeyLike>;
  serviceAuth: ServiceAuth;
  identityKey: KeyLike;
  eventKeys: Required<Pick<EventKeys, "order" | "payment" | "catalog" | "email" | "analytics">>;
  provider: PaymentProvider;
  cart: CartStore;
  alert?: (a: SecurityAlert) => void;
  consumerBackoffMs?: number;
  argonOpts?: import("argon2").Options;
}

export async function createApi(deps: ApiDeps) {
  const clock = deps.clock ?? (() => new Date());
  const alerts: SecurityAlert[] = [];
  const alert = (a: SecurityAlert) => { alerts.push(a); deps.logger.warn("security_alert", { ...a }); deps.alert?.(a); };
  const mk = (name: "order" | "payment" | "catalog", eventKey: string): ModuleDeps => ({
    clock, logger: deps.logger, auth: deps.serviceAuth, alert, eventKey, issue: makeIssuer(name, deps.privateKeys[name], clock),
  });

  const identity = new IdentityModule(deps.pools.identity, deps.identityKey, clock, deps.argonOpts);
  const catalog = new CatalogModule(deps.pools.catalog, mk("catalog", deps.eventKeys.catalog), deps.prisma.catalog);
  // late-bound: Payment needs Order's lookup and Order needs Payment's API (both go through token-guarded interfaces)
  let orderRef!: OrderModule; // eslint-disable-line prefer-const -- assigned after construction (circular wiring)
  const payment = new PaymentModule(deps.pools.payments, mk("payment", deps.eventKeys.payment), deps.provider, { getPayable: (t, id) => orderRef.getPayable(t, id) });
  const order = new OrderModule(deps.pools.orders, mk("order", deps.eventKeys.order), catalog, payment, deps.cart, (a, b, c, d, e) => identity.audit(a, b, c, d, e));
  orderRef = order;

  const relays = [
    new OutboxRelay(deps.pools.catalog, deps.broker, "catalog", deps.logger),
    new OutboxRelay(deps.pools.orders, deps.broker, "order", deps.logger),
    new OutboxRelay(deps.pools.payments, deps.broker, "payment", deps.logger),
  ];

  /* ---------------- HTTP (NestJS on Express; DI, guard, filter, interceptor) ---------------- */
  const dlq = new DlqTool(deps.broker as MemoryBroker, (t) => (deps.broker as MemoryBroker).read?.(t) ?? []);
  const nest = await NestFactory.create<NestExpressApplication>(ApiHttpModule.register({
    catalog, order, payment, identity, serviceAuth: deps.serviceAuth, logger: deps.logger, pools: deps.pools, issueOrder: makeIssuer("order", deps.privateKeys.order, clock), dlq, clock, broker: deps.broker as MemoryBroker,
  }), { logger: false, bodyParser: false });
  nest.disable("x-powered-by"); nest.set("etag", false);
  nest.use(edgeMiddleware(deps.logger, { rawRoutes: { "/webhooks/payment": 256_000 } }));
  await nest.init();
  const express = nest.getHttpAdapter().getInstance() as (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void;
  const app = { handler: express, listen: (port: number) => { const s = http.createServer(express); s.listen(port, "0.0.0.0"); return s; } };

  /* ---------------- consumers + jobs ---------------- */
  const subs: Subscription[] = [];
  let timers: NodeJS.Timeout[] = [];
  const base = { broker: deps.broker, keys: deps.eventKeys as EventKeys, logger: deps.logger, onSecurityAlert: alert, backoffMs: deps.consumerBackoffMs ?? 200 };
  async function start(o: { jobs?: boolean } = {}) {
    subs.push(await runConsumer({ ...base, service: "catalog", topics: ["order.cancelled", "refund.succeeded"], handler: (e) => catalog.handle(e) }));
    subs.push(await runConsumer({ ...base, service: "order", topics: ["payment.success", "payment.failed", "refund.succeeded"], handler: (e) => order.handle(e) }));
    subs.push(await runConsumer({ ...base, service: "payment", topics: ["refund.requested", "order.cancelled"], handler: (e) => payment.handle(e) }));
    for (const r of relays) r.start(100);
    if (o.jobs !== false) {
      timers.push(setInterval(() => { void catalog.expireDue().catch(() => undefined); void order.expirePending().catch(() => undefined); }, 30_000));
      timers.push(setInterval(() => { void payment.reconcile(new Date(Date.now() - 86400_000)).catch(() => undefined); }, 24 * 3600_000)); // nightly (use a cron in prod)
    }
  }
  /** Graceful shutdown: stop consuming (in-flight finishes, offsets committed), then drain the outbox. */
  async function stop() {
    timers.forEach(clearInterval); timers = [];
    await nest.close(); await deps.prisma.catalog.$disconnect();
    for (const s of subs.splice(0)) await s.stop();
    for (const r of relays) { await r.stop(); await r.tick(); }
  }
  return { app, catalog, order, payment, identity, relays, alerts, start, stop };
}
export type Api = Awaited<ReturnType<typeof createApi>>;
