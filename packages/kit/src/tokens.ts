import { SignJWT, jwtVerify, generateKeyPair, exportSPKI, importSPKI, type KeyLike } from "jose";
import { randomUUID } from "node:crypto";

export type Role = "customer" | "admin" | "anonymous" | "system";
export interface ServiceClaims { iss: string; aud: string; scope: string; jti: string; correlationId: string; userId?: string; role: Role; mfa?: boolean }
export class AuthError extends Error { constructor(public status: 401 | 403, public code: string) { super(code); } }

export async function generateServiceKey() {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  return { privateKey, publicKey, publicPem: await exportSPKI(publicKey) };
}
export const importPublic = (pem: string) => importSPKI(pem, "ES256");

export interface SignInput { iss: string; aud: string; scope: string; correlationId: string; userId?: string; role?: Role; mfa?: boolean; ttlSeconds?: number; now?: Date }

/** Short-lived (<=60s) asymmetric service token. */
export async function signServiceToken(privateKey: KeyLike, i: SignInput): Promise<string> {
  const ttl = Math.min(i.ttlSeconds ?? 30, 60);
  const nowS = Math.floor((i.now?.getTime() ?? Date.now()) / 1000);
  return new SignJWT({ scope: i.scope, correlationId: i.correlationId, userId: i.userId, role: i.role ?? "system", mfa: i.mfa })
    .setProtectedHeader({ alg: "ES256" }).setIssuer(i.iss).setAudience(i.aud).setJti(randomUUID()).setIssuedAt(nowS).setExpirationTime(nowS + ttl).sign(privateKey);
}

export interface JtiStore { markUsed(jti: string, ttlSeconds: number): Promise<boolean> }
export class MemoryJtiStore implements JtiStore {
  private seen = new Map<string, number>();
  async markUsed(jti: string, ttl: number) {
    const now = Date.now();
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, now + ttl * 1000); return true;
  }
}
export class RedisJtiStore implements JtiStore {
  constructor(private redis: { set(...a: unknown[]): Promise<unknown> }) {}
  async markUsed(jti: string, ttl: number) { return (await this.redis.set(`jti:${jti}`, "1", "EX", ttl, "NX")) === "OK"; }
}

export class ServiceAuth {
  constructor(private publicKeys: Record<string, KeyLike>, private jti: JtiStore, private now: () => Date = () => new Date()) {}
  /** Verifies signature, algorithm, audience, expiry, scope and rejects replayed jti. Never trusts headers. */
  async verify(token: string | undefined, o: { aud: string; scope?: string; iss?: string[] }): Promise<ServiceClaims> {
    if (!token) throw new AuthError(401, "missing_token");
    // peek issuer to choose key (unverified, only used for key lookup; signature check follows)
    let iss: string | undefined;
    try { iss = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).iss; } catch { throw new AuthError(401, "invalid_token"); }
    const key = iss ? this.publicKeys[iss] : undefined;
    if (!key || (o.iss && !o.iss.includes(iss!))) throw new AuthError(401, "invalid_token");
    try {
      const { payload } = await jwtVerify(token, key, { algorithms: ["ES256"], audience: o.aud, issuer: iss, currentDate: this.now() });
      if (!payload.jti || !payload.exp || !payload.iat || payload.exp - payload.iat > 60) throw new AuthError(401, "invalid_token");
      if (o.scope && payload.scope !== o.scope) throw new AuthError(403, "insufficient_scope");
      if (!(await this.jti.markUsed(payload.jti, Math.max(1, payload.exp - Math.floor(this.now().getTime() / 1000))))) throw new AuthError(401, "token_replayed");
      return payload as unknown as ServiceClaims;
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(401, "invalid_token");
    }
  }
}

/** User access tokens (ES256, 15 min), verified at the gateway. */
export interface UserClaims { sub: string; role: Role; mfa: boolean }
export async function signAccessToken(privateKey: KeyLike, c: UserClaims, o: { now?: Date; ttlSeconds?: number } = {}) {
  const nowS = Math.floor((o.now?.getTime() ?? Date.now()) / 1000);
  return new SignJWT({ role: c.role, mfa: c.mfa }).setProtectedHeader({ alg: "ES256" }).setSubject(c.sub).setIssuer("identity").setAudience("web")
    .setIssuedAt(nowS).setExpirationTime(nowS + (o.ttlSeconds ?? 900)).sign(privateKey);
}
export async function verifyAccessToken(publicKey: KeyLike, token: string, now: Date = new Date()): Promise<UserClaims> {
  try {
    const { payload } = await jwtVerify(token, publicKey, { algorithms: ["ES256"], issuer: "identity", audience: "web", currentDate: now });
    if (!payload.sub || (payload.role !== "customer" && payload.role !== "admin")) throw new Error("claims");
    return { sub: payload.sub, role: payload.role, mfa: payload.mfa === true };
  } catch { throw new AuthError(401, "invalid_token"); }
}
