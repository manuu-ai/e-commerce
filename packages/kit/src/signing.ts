import { createHmac, timingSafeEqual } from "node:crypto";
import { parseEvent, topicRouting, type AnyEvent, type ServiceName } from "@platform/contracts";

/** Deterministic JSON (sorted keys) so signatures survive parse/stringify round trips. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return "{" + Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(v);
}
const mac = (secret: string, body: unknown) => createHmac("sha256", secret).update(canonical(body)).digest("hex");

export type EventKeys = Partial<Record<ServiceName, string>>;

export function signEvent<E extends object>(event: E, secret: string): E & { signature: string } {
  const { signature: _drop, ...rest } = event as E & { signature?: string };
  void _drop;
  return { ...(rest as E), signature: mac(secret, rest) };
}

export type VerifyResult = { ok: true; event: AnyEvent } | { ok: false; reason: "malformed" | "schema" | "unsigned" | "bad_signature" | "unknown_producer"; error?: string };

/** Schema check + signature check against the key of the topic's ONLY legitimate producer. */
export function verifyEvent(raw: unknown, keys: EventKeys): VerifyResult {
  const parsed = parseEvent(raw);
  if (!parsed.ok) return { ok: false, reason: "schema", error: parsed.error };
  const ev = parsed.event as AnyEvent & { signature?: string };
  if (!ev.signature) return { ok: false, reason: "unsigned" };
  const secret = keys[topicRouting[ev.topic].producer];
  if (!secret) return { ok: false, reason: "unknown_producer" };
  const { signature, ...rest } = ev;
  const expected = Buffer.from(mac(secret, rest)); const got = Buffer.from(signature);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return { ok: false, reason: "bad_signature" };
  return { ok: true, event: ev };
}
