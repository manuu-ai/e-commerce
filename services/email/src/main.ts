import { createLogger, loadEnv } from "@platform/config";
import { brokerFromEnv, makePool, need, onShutdown, roleUrl, initObservability } from "@platform/kit";
import { createEmailService, FakeEmailProvider, ResendProvider } from "./service";

const env = loadEnv({});
const logger = createLogger("email", env.LOG_LEVEL);
const stopObs = initObservability("email"); // tracing + Sentry only when OTEL_EXPORTER_OTLP_ENDPOINT / SENTRY_DSN are set
const pool = makePool(roleUrl(need("DATABASE_URL"), "email"), 10);
const provider = process.env.RESEND_API_KEY ? new ResendProvider(process.env.RESEND_API_KEY, need("EMAIL_FROM")) : new FakeEmailProvider();
if (!process.env.RESEND_API_KEY) logger.warn("RESEND_API_KEY unset: using FakeEmailProvider (emails are not sent)");
const svc = createEmailService({ pool, broker: brokerFromEnv("email"), provider, keys: { order: need("EVENT_KEY_ORDER"), payment: need("EVENT_KEY_PAYMENT"), catalog: need("EVENT_KEY_CATALOG"), email: need("EVENT_KEY_EMAIL"), analytics: need("EVENT_KEY_ANALYTICS") }, eventKey: need("EVENT_KEY_EMAIL"), logger, adminEmail: need("ADMIN_ALERT_EMAIL") });
await svc.start();
const server = svc.app.listen(Number(process.env.PORT ?? 4002));
logger.info("email started");
onShutdown(async () => { await stopObs(); server.close(); await svc.stop(); await pool.end(); });
