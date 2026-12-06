import { createLogger, loadEnv } from "@platform/config";
import { limiterAndCart, loadPrivate, loadPublic, need, onShutdown, initObservability } from "@platform/kit";
import { createGateway } from "./gateway";

const env = loadEnv({});
const logger = createLogger("gateway", env.LOG_LEVEL);
const stopObs = initObservability("gateway"); // tracing + Sentry only when OTEL_EXPORTER_OTLP_ENDPOINT / SENTRY_DSN are set
const { limiter } = limiterAndCart();
const gw = createGateway({
  accessPublicKey: await loadPublic(need("KEY_IDENTITY_PUBLIC")), serviceKey: await loadPrivate(need("KEY_GATEWAY_PRIVATE")), logger, limiter,
  upstreams: { api: process.env.API_URL ?? "http://127.0.0.1:4001", analytics: process.env.ANALYTICS_URL ?? "http://127.0.0.1:4003" },
  allowedOrigins: need("ALLOWED_ORIGINS").split(","), alert: (a) => logger.error("security_alert", a as never), trustProxy: process.env.TRUST_PROXY === "true",
});
import http from "node:http";
const server = http.createServer(gw.handler).listen(Number(process.env.PORT ?? 4000), "0.0.0.0");
logger.info("gateway started");
onShutdown(async () => { await stopObs(); server.close(); });
