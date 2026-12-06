# Atelier - clothing e-commerce platform

pnpm + Turborepo monorepo. Event-driven modular monolith (catalog / order / payment / identity), separate email and analytics consumers, a gateway, a storefront and an admin app.

## Layout
- `apps/web` Next.js storefront (home, shop, product with size guide, bag, checkout, login, orders with live SSE status)
- `apps/admin` Next.js admin (orders and state advance, analytics, DLQ replay, audit log, reconciliation)
- `services/gateway` edge: CORS, CSRF, JWT verify, rate limits, mints per-request service tokens
- `services/api` NestJS modular monolith (`src/http` controllers/guards, `src/catalog` (Prisma), `src/order`, `src/payment`, `src/identity`)
- `services/email`, `services/analytics` Kafka consumers
- `packages/contracts` event schemas/routing - `packages/kit` signing, tokens, outbox, consumer runtime, broker adapters - `packages/config`
- `infra/` schema SQL, compose, Kafka local broker + ACL tooling (`infra/kafka`), Prometheus/Grafana, k6, Terraform, backup scripts - `docs/` report, matrix, threat model, runbooks

## Run the whole thing locally (no Docker needed)
```bash
pnpm install --frozen-lockfile
# postinstall automatically runs Prisma generate
# needs a local Postgres 16 (the included Compose setup uses app/app on 5432)
pnpm dev:all                     # gateway :4000 + api + email + analytics, in-memory broker, fake payments, seeded catalog
pnpm --filter @platform/web dev  # http://localhost:3000
pnpm --filter @platform/admin dev # http://localhost:3001  (demo credentials: curl localhost:4000/dev/admin-totp)
```
## Tests
```bash
pnpm -r test            # contracts + integration (start PostgreSQL first)
pnpm coverage           # coverage with thresholds
npx playwright install chromium  # one-time browser install
npx playwright test     # browser e2e (needs dev:all + web running)
cd services/api && npx stryker run stryker.config.json   # mutation testing
```
## Production-shaped run
`pnpm gen:env && pnpm migrate`, then `docker compose -f infra/docker-compose.prod.yml up` (then `pnpm kafka:setup` for topics + ACLs; NOTE the prod compose Redpanda service has SASL disabled and is a placeholder: enable SASL/TLS before real use, see docs/RUNNING-KAFKA-TESTS.md). See `docs/REPORT.md` for what is and is not verified.

## Fresh local setup from the zip

The archive contains the complete source, infrastructure, migrations, tests and configuration. It intentionally excludes `node_modules`, `.next`, coverage output and the git metadata; `pnpm install --frozen-lockfile` restores dependencies and automatically generates the Prisma client.

You need Node.js 22, pnpm 12.15.0, PostgreSQL 16 and Java/Apache Kafka only if running the real-broker tests. Copy `.env.example` to `.env`, set the database URLs, then run `pnpm migrate` before `pnpm dev:all`. The local demo uses an in-memory broker and fake payments. Email defaults to a local fake provider; set `RESEND_API_KEY` and `EMAIL_FROM` to use the existing Resend transactional-email adapter (Resend has a free plan, subject to its current daily/monthly limits and sender-domain rules). The full production-shaped compose environment additionally requires Docker.

Before tests, ensure PostgreSQL 16 is running on `127.0.0.1:5432` and the configured test user can create databases; the API harness creates an isolated database per test file. For browser tests, install Chromium once with `npx playwright install chromium` (use `--with-deps` on Linux when system libraries are missing). Use `pnpm --filter @platform/api exec vitest run` for API tests; real Kafka tests additionally require `KAFKA_TEST_BROKERS`. The `packages/kit` package is a shared library with no test files, so its test script intentionally uses Vitest `--passWithNoTests` rather than reporting a false failure.

### If `pnpm install` reports registry tunnel timeouts

Messages such as `tunnel error`, `tcp connect error`, or `Failed to fetch https://registry.npmjs.org/...` are network/proxy failures while downloading packages; they are not lockfile or application errors. The repository includes `.npmrc` with five retries, a 120-second fetch timeout and lower concurrency. Retry with:

```bash
pnpm install --frozen-lockfile
```

If the machine uses a corporate proxy or VPN, configure `HTTPS_PROXY`/`HTTP_PROXY` (and `NO_PROXY` as appropriate), or temporarily use a working network. Check connectivity with `pnpm ping` and `curl -I https://registry.npmjs.org/magic-string`. Do not delete `pnpm-lock.yaml` or use `--no-frozen-lockfile`; that would change the verified dependency graph. If only a partial install was interrupted, rerunning the same command resumes from the pnpm store.


///

vasuki@manoj:~/e-commerce/clothing-platform$ cd ~/e-commerce/clothing-platform

unset DATABASE_URL
unset ADMIN_DATABASE_URL

ADMIN_DATABASE_URL='postgresql://app:app@127.0.0.1:5432/app' pnpm migrate


then 

pnpm run dev
