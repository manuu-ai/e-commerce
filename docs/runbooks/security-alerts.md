# Security alerts

**Alert:** WebhookSignatureFailures / QuarantinedEvents / AuthFailureSpike

## Triage
Gather correlationId from logs; identify source IP and affected principal.

## Fix
Invalid event signature: rotate that producer's EVENT_KEY_* and ACL password, treat as incident. Webhook forgery: block IP at the edge. Credential stuffing: tighten gateway limits, force reset on affected accounts.

## Verify
Alerts clear; audit log reviewed (GET /admin/audit).
