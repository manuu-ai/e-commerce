import argon2 from "argon2";
import { createLogger, loadEnv } from "@platform/config";
import { MemoryJtiStore, RedisJtiStore, ServiceAuth, brokerFromEnv, limiterAndCart, loadPrivate, loadPublic, makePool, need, onShutdown, roleUrl, initObservability } from "@platform/kit";
import { createApi } from "./app";
import { prismaFor } from "./prisma";
import { FakeProvider, RazorpayProvider, StripeProvider } from "./payment/providers";

const env = loadEnv({});
const logger = createLogger("api", env.LOG_LEVEL);
const stopObs = initObservability("api"); // tracing + Sentry only when OTEL_EXPORTER_OTLP_ENDPOINT / SENTRY_DSN are set
const base = need("DATABASE_URL");
const pools = { catalog: makePool(roleUrl(base, "catalog")), orders: makePool(roleUrl(base, "orders")), payments: makePool(roleUrl(base, "payments")), identity: makePool(roleUrl(base, "identity")) };
const { redis, cart } = limiterAndCart();
const serviceAuth = new ServiceAuth({ gateway: await loadPublic(need("KEY_GATEWAY_PUBLIC")), order: await loadPublic(need("KEY_ORDER_PUBLIC")), payment: await loadPublic(need("KEY_PAYMENT_PUBLIC")), catalog: await loadPublic(need("KEY_CATALOG_PUBLIC")) }, redis ? new RedisJtiStore(redis as never) : new MemoryJtiStore());
const kind = process.env.PAYMENT_PROVIDER ?? "stripe";
const provider = kind === "fake" ? new FakeProvider(need("STRIPE_WEBHOOK_SECRET")) : kind === "razorpay" ? new RazorpayProvider(need("RAZORPAY_KEY_ID"), need("RAZORPAY_KEY_SECRET"), need("RAZORPAY_WEBHOOK_SECRET")) : new StripeProvider(need("STRIPE_SECRET_KEY"), need("STRIPE_WEBHOOK_SECRET"));
if (kind === "fake" && process.env.NODE_ENV === "production") throw new Error("fake payment provider is forbidden in production");
const api = await createApi({
  pools, prisma: { catalog: prismaFor(roleUrl(base, "catalog")) }, broker: brokerFromEnv("api"), logger, serviceAuth, cart, provider,
  privateKeys: { order: await loadPrivate(need("KEY_ORDER_PRIVATE")), payment: await loadPrivate(need("KEY_PAYMENT_PRIVATE")), catalog: await loadPrivate(need("KEY_CATALOG_PRIVATE")) },
  identityKey: await loadPrivate(need("KEY_IDENTITY_PRIVATE")),
  eventKeys: { order: need("EVENT_KEY_ORDER"), payment: need("EVENT_KEY_PAYMENT"), catalog: need("EVENT_KEY_CATALOG"), email: need("EVENT_KEY_EMAIL"), analytics: need("EVENT_KEY_ANALYTICS") },
  alert: (a) => logger.error("security_alert", a as never), argonOpts: { type: argon2.argon2id },
});
const port = Number(process.env.PORT ?? 4001);
const server = api.app.listen(port); await api.start();
logger.info("api started", { port });
onShutdown(async () => { await stopObs(); server.close(); await api.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });
