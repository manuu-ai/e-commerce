import { createLogger, loadEnv } from "@platform/config";
import { MemoryJtiStore, ServiceAuth, brokerFromEnv, loadPublic, makePool, need, onShutdown, roleUrl, initObservability } from "@platform/kit";
import { createAnalyticsService } from "./service";

const env = loadEnv({});
const logger = createLogger("analytics", env.LOG_LEVEL);
const stopObs = initObservability("analytics"); // tracing + Sentry only when OTEL_EXPORTER_OTLP_ENDPOINT / SENTRY_DSN are set
const pool = makePool(roleUrl(need("DATABASE_URL"), "analytics"), 10);
const auth = new ServiceAuth({ gateway: await loadPublic(need("KEY_GATEWAY_PUBLIC")) }, new MemoryJtiStore());
const svc = createAnalyticsService({ pool, broker: brokerFromEnv("analytics"), auth, logger, keys: { order: need("EVENT_KEY_ORDER"), payment: need("EVENT_KEY_PAYMENT"), catalog: need("EVENT_KEY_CATALOG"), email: need("EVENT_KEY_EMAIL"), analytics: need("EVENT_KEY_ANALYTICS") } });
await svc.start();
const server = svc.app.listen(Number(process.env.PORT ?? 4003));
logger.info("analytics started");
onShutdown(async () => { await stopObs(); server.close(); await svc.stop(); await pool.end(); });
