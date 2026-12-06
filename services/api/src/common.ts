import { createEvent, type Topic, type ServiceName, type AnyEvent } from "@platform/contracts";
import { enqueue, signEvent, signServiceToken, type Role, type Tx, type ServiceAuth, type SecurityAlert } from "@platform/kit";
import type { Logger } from "@platform/config";
import type { z } from "zod";
import type { payloads } from "@platform/contracts";
import type { KeyLike } from "jose";

/** Authenticated caller identity, always derived from a VERIFIED token, never from headers. */
export interface UserCtx { userId?: string; role: Role; mfa?: boolean; correlationId: string }

export interface ModuleDeps {
  clock: () => Date;
  logger: Logger;
  auth: ServiceAuth;
  alert: (a: SecurityAlert) => void;
  eventKey: string;
  /** mint a <=60s service token for calling another module (iss is bound to the calling module). */
  issue: (aud: string, scope: string, ctx: UserCtx) => Promise<string>;
}

export function makeIssuer(iss: string, key: KeyLike, now: () => Date) {
  return (aud: string, scope: string, ctx: UserCtx) =>
    signServiceToken(key, { iss, aud, scope, correlationId: ctx.correlationId, userId: ctx.userId, role: ctx.role, mfa: ctx.mfa, now: now() });
}

/** Create, sign and enqueue an event in the caller's transaction (transactional outbox). */
export async function emit<T extends Topic>(c: Tx, service: ServiceName, secret: string, topic: T, a: { orderId: string; correlationId: string; payload: z.input<(typeof payloads)[T]>; now?: Date }) {
  const ev = signEvent(createEvent(topic, { orderId: a.orderId, correlationId: a.correlationId, payload: a.payload, occurredAt: a.now }), secret);
  await enqueue(c, ev as unknown as AnyEvent);
  return ev;
}

export class Forbidden extends Error { constructor(m = "forbidden") { super(m); } }
