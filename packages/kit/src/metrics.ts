import client from "prom-client";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const counters = {
  dlq: new client.Counter({ name: "dlq_messages_total", help: "Messages dead-lettered", labelNames: ["topic"], registers: [registry] }),
  consumed: new client.Counter({ name: "events_consumed_total", help: "Events processed", labelNames: ["topic", "service"], registers: [registry] }),
  paymentFailures: new client.Counter({ name: "payment_failed_total", help: "payment.failed events", registers: [registry] }),
  paymentSuccess: new client.Counter({ name: "payment_success_total", help: "payment.success events", registers: [registry] }),
  sigFailures: new client.Counter({ name: "webhook_signature_failures_total", help: "Rejected webhooks", registers: [registry] }),
  quarantined: new client.Counter({ name: "quarantined_events_total", help: "Quarantined money events", registers: [registry] }),
  authFailures: new client.Counter({ name: "auth_failures_total", help: "401/403 responses", labelNames: ["code"], registers: [registry] }),
  http: new client.Histogram({ name: "http_request_duration_seconds", help: "HTTP latency", labelNames: ["method", "route", "status"], buckets: [0.01, 0.05, 0.1, 0.3, 1, 3], registers: [registry] }),
  paidNotPaid: new client.Gauge({ name: "paid_but_order_not_paid", help: "Captured payments whose order is not PAID (reconcile)", registers: [registry] }),
  refunds: new client.Counter({ name: "refunds_total", help: "Refunds executed", registers: [registry] }),
};
