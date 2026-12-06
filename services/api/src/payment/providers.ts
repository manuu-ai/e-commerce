import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError, CircuitBreaker } from "@platform/kit";

export interface ProviderEvent { id: string; type: "succeeded" | "failed"; providerRef: string; amountCents: number; currency: string; createdAt: Date }
export interface ProviderPayment { providerRef: string; status: "succeeded" | "failed" | "pending" | "canceled"; amountCents: number; currency: string; refundedCents: number }

/** Swappable payment provider. The app never sees card data: the client confirms the intent directly with the provider (Elements / hosted checkout). */
export interface PaymentProvider {
  readonly name: string;
  createIntent(i: { amountCents: number; currency: string; orderId: string; idempotencyKey: string }): Promise<{ providerRef: string; clientSecret: string }>;
  cancelIntent(providerRef: string): Promise<void>;
  /** Verifies the signature over the RAW body and the timestamp tolerance. Throws HttpError(400) on any failure. */
  parseWebhook(raw: Buffer, signatureHeader: string | undefined, now: Date): ProviderEvent;
  refund(i: { providerRef: string; amountCents: number; idempotencyKey: string }): Promise<{ refundRef: string }>;
  listPayments(since: Date): Promise<ProviderPayment[]>;
}

export const WEBHOOK_TOLERANCE_SEC = 300;

/** Stripe-style scheme: header `t=<unix>,v1=<hmac_sha256(t + "." + raw)>`. */
export function verifyStripeSignature(raw: Buffer, header: string | undefined, secret: string, now: Date) {
  if (!header) throw new HttpError(400, "missing_signature");
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t), v1 = parts.v1;
  if (!t || !v1) throw new HttpError(400, "invalid_signature");
  const expected = createHmac("sha256", secret).update(`${t}.`).update(raw).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(v1);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(400, "invalid_signature");
  if (Math.abs(now.getTime() / 1000 - t) > WEBHOOK_TOLERANCE_SEC) throw new HttpError(400, "stale_timestamp");
}
export const signStripeStyle = (raw: string, secret: string, t: number) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;

function mapStripeEvent(raw: Buffer): ProviderEvent {
  const j = JSON.parse(raw.toString("utf8")) as { id: string; type: string; created: number; data: { object: { id: string; amount: number; currency: string } } };
  const type = j.type === "payment_intent.succeeded" ? "succeeded" : j.type === "payment_intent.payment_failed" ? "failed" : null;
  if (!type) throw new HttpError(202, "ignored_event_type");
  return { id: j.id, type, providerRef: j.data.object.id, amountCents: j.data.object.amount, currency: j.data.object.currency.toUpperCase(), createdAt: new Date(j.created * 1000) };
}

/** Stripe over REST (no SDK needed; hosted Elements on the client). Outbound calls have timeout + circuit breaker. */
export class StripeProvider implements PaymentProvider {
  readonly name = "stripe";
  private cb = new CircuitBreaker();
  constructor(private secretKey: string, private webhookSecret: string, private fetchImpl: typeof fetch = fetch) {}
  private async call(path: string, body: Record<string, string>, idem?: string, method = "POST") {
    return this.cb.call(async (signal) => {
      const r = await this.fetchImpl(`https://api.stripe.com/v1${path}`, { method, signal, headers: { authorization: `Bearer ${this.secretKey}`, "content-type": "application/x-www-form-urlencoded", ...(idem ? { "idempotency-key": idem } : {}) }, body: method === "GET" ? undefined : new URLSearchParams(body) });
      if (!r.ok) throw new Error(`stripe ${r.status}`);
      return (await r.json()) as Record<string, unknown>;
    });
  }
  async createIntent(i: { amountCents: number; currency: string; orderId: string; idempotencyKey: string }) {
    const r = await this.call("/payment_intents", { amount: String(i.amountCents), currency: i.currency.toLowerCase(), "metadata[orderId]": i.orderId, "automatic_payment_methods[enabled]": "true" }, i.idempotencyKey);
    return { providerRef: String(r.id), clientSecret: String(r.client_secret) };
  }
  async cancelIntent(ref: string) { await this.call(`/payment_intents/${ref}/cancel`, {}); }
  parseWebhook(raw: Buffer, header: string | undefined, now: Date) { verifyStripeSignature(raw, header, this.webhookSecret, now); return mapStripeEvent(raw); }
  async refund(i: { providerRef: string; amountCents: number; idempotencyKey: string }) {
    const r = await this.call("/refunds", { payment_intent: i.providerRef, amount: String(i.amountCents) }, i.idempotencyKey); return { refundRef: String(r.id) };
  }
  async listPayments(since: Date) {
    const r = (await this.call(`/payment_intents?limit=100&created[gte]=${Math.floor(since.getTime() / 1000)}`, {}, undefined, "GET")) as { data: { id: string; status: string; amount: number; currency: string; amount_received: number }[] };
    return r.data.map((p) => ({ providerRef: p.id, status: (p.status === "succeeded" ? "succeeded" : p.status === "canceled" ? "canceled" : "pending") as ProviderPayment["status"], amountCents: p.amount, currency: p.currency.toUpperCase(), refundedCents: 0 }));
  }
}

/** Razorpay adapter proving the provider seam is swappable (HMAC-SHA256 over raw body in x-razorpay-signature). */
export class RazorpayProvider implements PaymentProvider {
  readonly name = "razorpay";
  constructor(private keyId: string, private keySecret: string, private webhookSecret: string, private fetchImpl: typeof fetch = fetch) {}
  private auth() { return "Basic " + Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64"); }
  async createIntent(i: { amountCents: number; currency: string; orderId: string; idempotencyKey: string }) {
    const r = await this.fetchImpl("https://api.razorpay.com/v1/orders", { method: "POST", headers: { authorization: this.auth(), "content-type": "application/json" }, body: JSON.stringify({ amount: i.amountCents, currency: i.currency, receipt: i.orderId }), signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`razorpay ${r.status}`);
    const j = (await r.json()) as { id: string }; return { providerRef: j.id, clientSecret: j.id };
  }
  async cancelIntent() { /* Razorpay orders expire on their own */ }
  parseWebhook(raw: Buffer, header: string | undefined, now: Date): ProviderEvent {
    if (!header) throw new HttpError(400, "missing_signature");
    const exp = Buffer.from(createHmac("sha256", this.webhookSecret).update(raw).digest("hex")), got = Buffer.from(header);
    if (exp.length !== got.length || !timingSafeEqual(exp, got)) throw new HttpError(400, "invalid_signature");
    const j = JSON.parse(raw.toString("utf8")) as { event: string; created_at: number; payload: { payment: { entity: { id: string; order_id: string; amount: number; currency: string } } } };
    if (Math.abs(now.getTime() / 1000 - j.created_at) > WEBHOOK_TOLERANCE_SEC) throw new HttpError(400, "stale_timestamp");
    const type = j.event === "payment.captured" ? "succeeded" : j.event === "payment.failed" ? "failed" : null;
    if (!type) throw new HttpError(202, "ignored_event_type");
    const e = j.payload.payment.entity; return { id: `${j.event}:${e.id}`, type, providerRef: e.order_id, amountCents: e.amount, currency: e.currency, createdAt: new Date(j.created_at * 1000) };
  }
  async refund(i: { providerRef: string; amountCents: number }) {
    const r = await this.fetchImpl(`https://api.razorpay.com/v1/payments/${i.providerRef}/refund`, { method: "POST", headers: { authorization: this.auth(), "content-type": "application/json" }, body: JSON.stringify({ amount: i.amountCents }), signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`razorpay ${r.status}`); return { refundRef: String(((await r.json()) as { id: string }).id) };
  }
  async listPayments() { return [] as ProviderPayment[]; }
}

/** In-memory provider for tests / local dev. Uses the Stripe signature scheme; `charge()` simulates the customer paying. */
export class FakeProvider implements PaymentProvider {
  readonly name = "fake";
  intents = new Map<string, { amountCents: number; currency: string; status: ProviderPayment["status"]; orderId: string; refunded: number; idem: string }>();
  refundsByKey = new Map<string, string>();
  failRefunds = false;
  private seq = 0;
  constructor(public webhookSecret = "whsec_test", private clock: () => Date = () => new Date()) {}
  async createIntent(i: { amountCents: number; currency: string; orderId: string; idempotencyKey: string }) {
    for (const [ref, v] of this.intents) if (v.idem === i.idempotencyKey) return { providerRef: ref, clientSecret: `${ref}_secret` };
    const ref = `pi_${++this.seq}_${Math.random().toString(36).slice(2, 8)}`;
    this.intents.set(ref, { amountCents: i.amountCents, currency: i.currency, status: "pending", orderId: i.orderId, refunded: 0, idem: i.idempotencyKey });
    return { providerRef: ref, clientSecret: `${ref}_secret` };
  }
  async cancelIntent(ref: string) { const v = this.intents.get(ref); if (v && v.status === "pending") v.status = "canceled"; }
  parseWebhook(raw: Buffer, header: string | undefined, now: Date) { verifyStripeSignature(raw, header, this.webhookSecret, now); return mapStripeEvent(raw); }
  async refund(i: { providerRef: string; amountCents: number; idempotencyKey: string }) {
    if (this.failRefunds) throw new Error("provider down");
    const ex = this.refundsByKey.get(i.idempotencyKey); if (ex) return { refundRef: ex };
    const v = this.intents.get(i.providerRef); if (!v) throw new Error("unknown intent");
    v.refunded += i.amountCents; const ref = `re_${++this.seq}`; this.refundsByKey.set(i.idempotencyKey, ref); return { refundRef: ref };
  }
  async listPayments() { return [...this.intents].map(([providerRef, v]) => ({ providerRef, status: v.status, amountCents: v.amountCents, currency: v.currency, refundedCents: v.refunded })); }

  /** Test helper: builds a signed webhook (raw body + header) as the provider would send. */
  webhook(type: "succeeded" | "failed", providerRef: string, o: { id?: string; amountCents?: number; at?: Date } = {}) {
    const v = this.intents.get(providerRef); const at = o.at ?? this.clock();
    if (v && type === "succeeded") v.status = "succeeded"; if (v && type === "failed") v.status = "failed";
    const raw = JSON.stringify({ id: o.id ?? `evt_${++this.seq}`, type: type === "succeeded" ? "payment_intent.succeeded" : "payment_intent.payment_failed", created: Math.floor(at.getTime() / 1000),
      data: { object: { id: providerRef, amount: o.amountCents ?? v?.amountCents ?? 0, currency: (v?.currency ?? "USD").toLowerCase() } } });
    return { raw: Buffer.from(raw), signature: signStripeStyle(raw, this.webhookSecret, Math.floor(at.getTime() / 1000)) };
  }
}
