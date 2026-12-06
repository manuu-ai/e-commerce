import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import { BatchSpanProcessor, SimpleSpanProcessor, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import * as Sentry from "@sentry/node";

export interface ObservabilityOpts {
  /** Test seam: spans go here synchronously instead of OTLP. */
  exporter?: SpanExporter;
  otlpEndpoint?: string; sentryDsn?: string; release?: string; environment?: string;
}
let provider: NodeTracerProvider | undefined; let sentryOn = false;

/** Turns on tracing (OTLP/HTTP) and error reporting (Sentry) when configured. With neither configured it does nothing. Returns a shutdown fn. */
export function initObservability(service: string, o: ObservabilityOpts = {}) {
  const endpoint = o.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const dsn = o.sentryDsn ?? process.env.SENTRY_DSN;
  if (o.exporter || endpoint) {
    const processor = o.exporter ? new SimpleSpanProcessor(o.exporter) : new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint!.replace(/\/$/, "")}/v1/traces` }));
    provider = new NodeTracerProvider({ resource: resourceFromAttributes({ "service.name": service, "deployment.environment": o.environment ?? process.env.NODE_ENV ?? "development" }), spanProcessors: [processor] });
    provider.register();
    if (!o.exporter) new HttpInstrumentation({ ignoreIncomingRequestHook: (r) => /^\/(healthz|readyz|metrics)/.test(r.url ?? "") }).enable();
  }
  if (dsn) {
    Sentry.init({
      dsn, release: o.release ?? process.env.GIT_SHA, environment: o.environment ?? process.env.NODE_ENV, tracesSampleRate: 0,
      beforeSend(ev) { // never ship credentials, cookies or request bodies
        if (ev.request) { delete ev.request.cookies; delete ev.request.data; if (ev.request.headers) { delete ev.request.headers.authorization; delete ev.request.headers.cookie; } }
        return ev;
      },
    });
    sentryOn = true;
  }
  return async () => { await provider?.shutdown(); provider = undefined; if (sentryOn) { await Sentry.close(2000); sentryOn = false; } };
}
/** Runs fn inside a span (no-op overhead when tracing is off). Errors mark the span and propagate. */
export async function withSpan<T>(name: string, attrs: Attributes, fn: () => Promise<T>): Promise<T> {
  return trace.getTracer("platform").startActiveSpan(name, { attributes: attrs }, async (span) => {
    try { return await fn(); }
    catch (e) { span.recordException(e as Error); span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message }); throw e; }
    finally { span.end(); }
  });
}
/** Report an unexpected (5xx-class) error. No-op unless Sentry is configured. */
export function captureError(e: unknown, ctx: Record<string, string | undefined> = {}) { if (sentryOn) Sentry.withScope((s) => { s.setTags(ctx as Record<string, string>); Sentry.captureException(e); }); }
export const observabilityEnabled = () => ({ tracing: !!provider, sentry: sentryOn });
export { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"; // test seam
