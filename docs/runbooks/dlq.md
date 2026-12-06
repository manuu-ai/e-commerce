# Dead-letter queue

**Alert:** DlqNotEmpty / DlqDepthHigh

## Triage
List with GET /admin/dlq/:topic. Read the 'error' field: malformed_json, schema, signature, handler error.

## Fix
Handler errors from a dependency outage: restore dependency then POST /admin/dlq/:topic/replay. Schema/signature errors: do NOT replay; investigate the producer (possible compromise).

## Verify
DLQ depth stops growing; replayed events produce exactly one effect (consumers are idempotent).
