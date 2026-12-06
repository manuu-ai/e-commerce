# Build notes (Manus task: clothing platform)
Repo: /home/ubuntu/clothing-platform (pnpm+turbo). Local PG16 + redis running in sandbox (sudo pg_ctlcluster 16 main start; redis-server --daemonize yes). No Docker in sandbox.
User asked: complete phases 2-8 of spec (/home/ubuntu/upload/pasted_content*.txt), and tell where code/folder is in Manus.

## Done (all typechecked, tests passing)
- packages/contracts (events, routing, restock field, out_of_stock reason), packages/config, packages/kit (signing, tokens, db/outbox, broker Memory+Kafka, runtime consumer/relay/DlqTool, http App, limiter, cart, metrics, totp, migrate)
- infra/db/001_schema.sql (6 schemas + per-service roles)
- services/api: catalog/order/payment/identity modules, app.ts routes (createApi), providers (Stripe/Razorpay/Fake)
- services/email (service.ts, templates.tsx), services/analytics (service.ts), services/gateway (gateway.ts)
- services/api/test: world.ts harness, flow/auth/catalog/order/payment tests all PASS (1+15+12+17+24)
- Deviations to disclose: no NestJS (plain Node micro-framework in kit), no Prisma (pg + SQL migrations), HMAC event signing (shared secret), MemoryBroker used in tests (Kafka adapter untested, no Docker), DLQ tool reads MemoryBroker only, no Better Auth/Auth.js (own identity module), mTLS/Kafka ACL/network isolation = config only not verified.

## TODO
1. tests: lifecycle (refunds/returns/expiry/E2E N1-N5), kafka (P1-3,N1-8), network/gateway (N2-N5,N7,N8,N10,N12,N13, SSE), analytics, db role isolation
2. main.ts entrypoints for api/gateway/email/analytics (env-wired), Dockerfiles, compose with internal networks, redpanda ACL script
3. Phase 7: OTel note, prometheus/grafana alerts yaml, runbooks, GH Actions CI, IaC (terraform skeleton), backup script, k6 scripts
4. apps/web storefront + apps/admin minimal (Next, Tailwind) using gateway
5. Phase 8 report docs/REPORT.md: catalog ID -> test file -> pass/fail, STRIDE, not-implemented list
6. Final: run all tests + coverage, answer user with folder location in Manus (/home/ubuntu/clothing-platform) + zip deliverable

## Progress 20:25
- Done: gateway/api/email/analytics mains, dev-all demo stack (pnpm dev:all), web storefront + admin, Playwright e2e (6 pass), infra (Dockerfile, prod compose, ACL script, prometheus alerts, grafana, k6, terraform, backup), CI workflow, runbooks, THREAT-MODEL.md, README, scripts/gen-report.mjs
- Stryker (in-place, services/api/stryker.*.json): state-machine 88%; catalog 69.5 (before extra tests); identity 68.8; payment 59.9 (70 covered). Added test/catalog.module.test.ts + identity.module.test.ts to raise. TODO: rerun catalog+identity, add payment tests, rerun payment.
- TODO: vitest json reporter -> services/api/reports/vitest.json, node scripts/gen-report.mjs, write docs/REPORT.md, git commit, final answer (location /home/ubuntu/clothing-platform). dev stack + web dev may still be running on 4000/3000.
- NOTE: Don't run vitest/edit src while stryker runs (in-place).

## Progress 21:40 (rebuild toward 9/10)
DONE+VERIFIED: (1) API HTTP layer ported to NestJS (services/api/src/http/{platform,controllers}.ts; createApi now async) 158 tests pass.
(2) Prisma: schema introspected (services/api/prisma/schema.prisma, multiSchema), client used for catalog CRUD/reads as catalog_svc role (src/prisma.ts). Orders/payments/identity still raw pg (locks/FOR UPDATE).
(3) OpenTelemetry+Sentry: packages/kit/src/observability.ts, wired in all mains, test/observability.test.ts (3 pass). NOTE sandbox env has SENTRY_DSN/OTEL_EXPORTER_OTLP_ENDPOINT set by Manus: tests pass sentryDsn:"" to isolate.
(4) Real Kafka: Apache Kafka 3.7.1 KRaft+SASL/SCRAM+ACLs at /tmp/kafka_2.13-3.7.1 (cfg /tmp/kraft/server.properties, admin/admin-secret, users svc-<x>/pw-<x>); test/kafka-real.test.ts 7 pass with KAFKA_TEST_BROKERS=127.0.0.1:9092. aclPlan() in contracts; setupKafka in kit; KafkaBroker per-principal creds; subscribe now fails fast on ACL denial. ACL propagation lag after setup was seen once (first run).
(5) Stripe Elements component apps/web/app/checkout/StripePay.tsx (needs NEXT_PUBLIC_STRIPE_PK; untested against Stripe). CSP updated.
(6) Fixed bug: pnpm migrate/gen:env were broken (TLA in cjs) -> renamed .mts.
TODO: restart dev-all + web, rerun full vitest+coverage, playwright, mutation rerun (catalog changed to prisma!, http), update ci.yml (prisma generate, kafka job), Dockerfile prisma generate, docs/REPORT.md, THREAT-MODEL, README, TEST-MATRIX (add KR/OBS), commit, zip. Docker still unavailable.
