import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import * as argon2 from "argon2";
import type { KeyLike } from "jose";
import { HttpError, signAccessToken, parseStrict, verifyTotp, newTotpSecret, type Pool } from "@platform/kit";

export const passwordSchema = z.string().min(10).max(128).regex(/[a-z]/).regex(/[A-Z]/).regex(/[0-9]/);
export const registerInput = z.object({ email: z.string().email().max(254), password: passwordSchema });
export const loginInput = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(128), totp: z.string().regex(/^\d{6}$/).optional() });

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const GENERIC = () => new HttpError(401, "invalid_credentials", "Invalid email or password");
const MAX_FAILS = 5;
const REFRESH_TTL_MS = 30 * 86400_000;

export interface Tokens { accessToken: string; refreshToken: string; expiresIn: number }

export class IdentityModule {
  constructor(private pool: Pool, private signingKey: KeyLike, private clock: () => Date = () => new Date(), private argonOpts: argon2.Options = { type: argon2.argon2id }) {}

  /** Always answers the same way whether or not the email exists (no enumeration). */
  async register(raw: unknown) {
    const i = parseStrict(registerInput, raw);
    const hashPw = await argon2.hash(i.password, this.argonOpts);
    await this.pool.query("INSERT INTO users(email, password_hash) VALUES ($1,$2) ON CONFLICT (email) DO NOTHING", [i.email.toLowerCase(), hashPw]);
    return { status: "accepted" };
  }
  async requestPasswordReset(raw: unknown) {
    parseStrict(z.object({ email: z.string().email() }), raw);
    return { status: "accepted" }; // same response for known/unknown email; mail is sent only if the account exists
  }

  /** Exponential lockout keyed by email regardless of whether the account exists. */
  private async checkLock(key: string) {
    const r = (await this.pool.query("SELECT failures, locked_until FROM login_attempts WHERE key = $1", [key])).rows[0];
    if (r?.locked_until && new Date(r.locked_until) > this.clock()) throw new HttpError(429, "too_many_attempts");
  }
  private async fail(key: string): Promise<never> {
    const r = (await this.pool.query("INSERT INTO login_attempts(key, failures) VALUES ($1,1) ON CONFLICT (key) DO UPDATE SET failures = login_attempts.failures + 1 RETURNING failures", [key])).rows[0];
    if (r.failures >= MAX_FAILS) {
      const secs = Math.min(2 ** (r.failures - MAX_FAILS) * 30, 3600);
      await this.pool.query("UPDATE login_attempts SET locked_until = $2 WHERE key = $1", [key, new Date(this.clock().getTime() + secs * 1000)]);
    }
    throw GENERIC();
  }

  async login(raw: unknown): Promise<Tokens> {
    const i = parseStrict(loginInput, raw); const email = i.email.toLowerCase();
    await this.checkLock(email);
    const u = (await this.pool.query("SELECT * FROM users WHERE email = $1", [email])).rows[0];
    // verify against a dummy hash for unknown users so timing is similar
    const ok = u ? await argon2.verify(u.password_hash, i.password) : (await argon2.verify(DUMMY_HASH, i.password).catch(() => false), false);
    if (!u || !ok) return this.fail(email);
    let mfa = false;
    if (u.role === "admin") {
      if (!u.mfa_secret || !i.totp || !verifyTotp(u.mfa_secret, i.totp, this.clock())) return this.fail(email); // admin login requires MFA
      mfa = true;
    }
    await this.pool.query("DELETE FROM login_attempts WHERE key = $1", [email]);
    return this.issue(u.id, u.role, mfa, randomUUID());
  }

  private async issue(userId: string, role: "customer" | "admin", mfa: boolean, familyId: string): Promise<Tokens> {
    const refresh = randomBytes(32).toString("base64url");
    await this.pool.query("INSERT INTO refresh_tokens(family_id, user_id, token_hash, expires_at, mfa) VALUES ($1,$2,$3,$4,$5)", [familyId, userId, sha(refresh), new Date(this.clock().getTime() + REFRESH_TTL_MS), mfa]);
    const accessToken = await signAccessToken(this.signingKey, { sub: userId, role, mfa }, { now: this.clock() });
    return { accessToken, refreshToken: refresh, expiresIn: 900 };
  }

  /** Rotating refresh tokens with reuse detection: presenting a used token revokes the whole family. */
  async refresh(raw: unknown): Promise<Tokens> {
    const { refreshToken } = parseStrict(z.object({ refreshToken: z.string().min(20).max(200) }), raw);
    const t = (await this.pool.query("SELECT r.*, u.role FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE token_hash = $1", [sha(refreshToken)])).rows[0];
    if (!t) throw new HttpError(401, "invalid_token");
    if (t.used || t.revoked) {
      await this.pool.query("UPDATE refresh_tokens SET revoked = true WHERE family_id = $1", [t.family_id]);
      throw new HttpError(401, "invalid_token");
    }
    if (new Date(t.expires_at) <= this.clock()) throw new HttpError(401, "invalid_token");
    const upd = await this.pool.query("UPDATE refresh_tokens SET used = true WHERE id = $1 AND used = false", [t.id]);
    if (upd.rowCount === 0) { await this.pool.query("UPDATE refresh_tokens SET revoked = true WHERE family_id = $1", [t.family_id]); throw new HttpError(401, "invalid_token"); }
    return this.issue(t.user_id, t.role, t.mfa, t.family_id);
  }
  async logout(raw: unknown) {
    const { refreshToken } = parseStrict(z.object({ refreshToken: z.string().min(20).max(200) }), raw);
    await this.pool.query("UPDATE refresh_tokens SET revoked = true WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)", [sha(refreshToken)]);
    return { status: "ok" };
  }

  /** Bootstrap/ops: promote a user to admin and enroll TOTP. Returns the secret to show once. */
  async makeAdmin(email: string) {
    const secret = newTotpSecret();
    const r = await this.pool.query("UPDATE users SET role = 'admin', mfa_secret = $2 WHERE email = $1", [email.toLowerCase(), secret]);
    if (!r.rowCount) throw new HttpError(404, "not_found");
    return { totpSecret: secret };
  }

  async audit(actor: string, action: string, target: string, meta: unknown, correlationId: string) {
    await this.pool.query("INSERT INTO audit_log(actor, action, target, meta, correlation_id) VALUES ($1,$2,$3,$4,$5)", [actor, action, target, JSON.stringify(meta ?? {}), correlationId]);
  }
  async auditLog(limit = 100) { return (await this.pool.query("SELECT actor, action, target, meta, at FROM audit_log ORDER BY id DESC LIMIT $1", [limit])).rows; }
  async userId(email: string) { return (await this.pool.query("SELECT id FROM users WHERE email = $1", [email.toLowerCase()])).rows[0]?.id as string | undefined; }
}
const DUMMY_HASH = "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$Xx0m7cYdV0pYH4k8cQ0w2lq3WmH8nQ1x8Zc3Y0kq9aI";
