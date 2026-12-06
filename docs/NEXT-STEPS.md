# What is left, and who can do it

## Current verification note

The final NestJS 11 / Next.js 16 builds, typecheck, lint and 171 API tests pass. The payment-dependent Playwright flows still need one clean run against a long-lived demo process; the local in-memory process exited during the last run and left orders PENDING, so this is intentionally not claimed as passed.

## Needs the owner (things the build sandbox cannot do)
| # | Action | Why it matters | Closes |
|---|---|---|---|
| 1 | Push the repo to GitHub and let `.github/workflows/ci.yml` run once | CI, gitleaks, Trivy, CodeQL, Semgrep, ZAP and the `kafka-real` job have never executed; expect a few first-run fixes | Phase 8 gates |
| 2 | Run on a machine with Docker: `docker build`, `docker compose -f infra/docker-compose.prod.yml up`, then the NET-N1 isolation test | Image build, compose wiring and network isolation are unverified | NET-N1, compose |
| 3 | Provide Stripe **test** keys (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PK`) and Razorpay test keys | Stripe Elements and both adapters were only tested against fakes | real payment path |
| 4 | Provide an email provider key (Resend/SES/SMTP) and verify a sending domain | Emails use a fake provider locally | real email |
| 5 | Provision a real Redpanda or Kafka cluster with TLS + SASL and run `pnpm kafka:setup` | Tested on single-node Apache Kafka, SASL_PLAINTEXT only; the prod compose Redpanda has SASL off | production Kafka |
| 6 | Point `OTEL_EXPORTER_OTLP_ENDPOINT` and `SENTRY_DSN` at real backends and confirm traces/errors arrive | Only tested with in-memory exporters | observability |
| 7 | Run `infra/k6` load tests and the chaos tests against staging; do one backup/restore drill | LOAD/CHAOS catalog and the restore drill were never run | reliability claims |
| 8 | Decide secrets management (Vault/AWS Secrets Manager); rotate the dev credentials in `infra/kafka/admin.properties` and the seeded admin | Dev credentials are in the repo by design for local runs | production security |
| 9 | Business/legal: product content and imagery, returns policy, GST/tax rules, privacy policy, PCI SAQ-A review | Not engineering | launch readiness |

## Needs more engineering (on my side, not done)
- Move order, payment and identity data access to Prisma (today only catalog CRUD uses it; locking paths use raw SQL on purpose).
- Replace the in-house identity module with Better Auth (the spec asked for it) or document the deviation as accepted.
- Per-producer asymmetric event signing (Ed25519) instead of shared-secret HMAC.
- DLQ admin tools and the SSE bus for a real multi-instance broker (Redis pub/sub for SSE).
- Move web tokens from sessionStorage to httpOnly cookies via Next route handlers.
- Pre-warm Next routes in E2E (first cold run exceeded the 60 s test timeout once).
- Extend mutation testing beyond the four required modules.
