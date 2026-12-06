// @ts-nocheck
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { totp, verifyAccessToken } from "@platform/kit";
import { createWorld, type World } from "./world";
let w: World; let id: World["api"]["identity"];
beforeAll(async () => { w = await createWorld(); id = w.api.identity; }, 60_000);
afterAll(async () => { await w?.close(); });
const mail = () => `idm_${randomUUID().slice(0, 8)}@example.com`; const PW = "Passw0rd!long";
const mk = async () => { const e = mail(); await id.register({ email: e, password: PW }); return e; };
const lockedUntil = async (e: string) => new Date((await w.pools.identity.query("SELECT locked_until FROM login_attempts WHERE key=$1", [e])).rows[0].locked_until).getTime();

describe("IDENTITY module internals (mutation hardening)", () => {
  it("AUTH-X1 wrong password and unknown user give the identical generic error", async () => {
    const e = await mk();
    const a = await id.login({ email: e, password: "Wrong-pass-1" }).catch((x) => x); const b = await id.login({ email: mail(), password: "Wrong-pass-1" }).catch((x) => x);
    for (const x of [a, b]) expect(x).toMatchObject({ status: 401, code: "invalid_credentials", message: "Invalid email or password" });
  });
  it("AUTH-X2 register/reset return 'accepted'; duplicate keeps the original password; reset validates input", async () => {
    const e = mail(); expect(await id.register({ email: e, password: PW })).toEqual({ status: "accepted" });
    expect(await id.register({ email: e.toUpperCase(), password: "Different1Pass!" })).toEqual({ status: "accepted" });
    await expect(id.login({ email: e, password: "Different1Pass!" })).rejects.toMatchObject({ status: 401 }); expect((await id.login({ email: e, password: PW })).accessToken).toBeTruthy();
    expect(await id.requestPasswordReset({ email: e })).toEqual({ status: "accepted" }); expect(await id.requestPasswordReset({ email: mail() })).toEqual({ status: "accepted" });
    await expect(id.requestPasswordReset({ email: "not-an-email" })).rejects.toThrow(); await expect(id.requestPasswordReset({})).rejects.toThrow();
  });
  it("AUTH-X3 password policy: length 10 boundary, needs lower, upper and digit", async () => {
    for (const bad of ["Abcdefgh1", "alllowercase1", "ALLUPPERCASE1", "NoDigitsHereAtAll", "PASSWORD12", "12345678AB"]) await expect(id.register({ email: mail(), password: bad })).rejects.toThrow();
    expect(await id.register({ email: mail(), password: "Abcdefghi1" })).toEqual({ status: "accepted" });
    await expect(id.register({ email: mail(), password: "Aa1" + "x".repeat(126) })).rejects.toThrow();
  });
  it("AUTH-X4 totp must be exactly six digits (anchored)", async () => {
    const e = await mk();
    for (const t of ["123456x", "x123456", "12345", "1234567"]) await expect(id.login({ email: e, password: PW, totp: t })).rejects.toThrow();
  });
  it("AUTH-X5 lockout: locks at the threshold, doubles (30s, 60s, ...), caps at 1h, boundary is exclusive, success clears counters", async () => {
    const e = await mk(); let n = 0;
    for (; n < 20; n++) { const r = await id.login({ email: e, password: "Wrong-pass-1" }).catch((x) => x); if (r.status === 429) break; }
    expect(n).toBeGreaterThan(2); const firstLock = await lockedUntil(e); expect(firstLock - w.state.now).toBe(30_000);
    await expect(id.login({ email: e, password: PW })).rejects.toMatchObject({ status: 429, code: "too_many_attempts" }); // even the right password is refused while locked
    w.state.now = firstLock - 1; await expect(id.login({ email: e, password: PW })).rejects.toMatchObject({ status: 429 });
    w.state.now = firstLock; await expect(id.login({ email: e, password: "Wrong-pass-1" })).rejects.toMatchObject({ status: 401 }); // exactly at locked_until: attempt allowed
    expect(await lockedUntil(e) - w.state.now).toBe(60_000);
    await w.pools.identity.query("UPDATE login_attempts SET failures = 30 WHERE key=$1", [e]); w.state.now = await lockedUntil(e);
    await expect(id.login({ email: e, password: "Wrong-pass-1" })).rejects.toMatchObject({ status: 401 }); expect(await lockedUntil(e) - w.state.now).toBe(3_600_000);
    w.state.now = await lockedUntil(e); expect((await id.login({ email: e, password: PW })).accessToken).toBeTruthy();
    expect((await w.pools.identity.query("SELECT count(*) FROM login_attempts WHERE key=$1", [e])).rows[0].count).toBe("0");
    const e2 = await mk(); await id.login({ email: e2, password: "Wrong-pass-1" }).catch(() => 0); await id.login({ email: e2, password: PW });
    expect((await w.pools.identity.query("SELECT count(*) FROM login_attempts WHERE key=$1", [e2])).rows[0].count).toBe("0");
  });
  it("AUTH-X6 lockout applies to unknown emails too (no enumeration by lock behaviour)", async () => {
    const e = mail(); let locked = 0; for (let i = 0; i < 12; i++) { const r = await id.login({ email: e, password: "Wrong-pass-1" }).catch((x) => x); if (r.status === 429) { locked = i; break; } }
    expect(locked).toBeGreaterThan(2);
  });
  it("AUTH-X7 admin login: needs a valid TOTP; token carries mfa=true; customers get mfa=false", async () => {
    const e = await mk(); const { totpSecret } = await id.makeAdmin(e);
    for (const t of [undefined, "000000"]) { await expect(id.login({ email: e, password: PW, ...(t ? { totp: t } : {}) })).rejects.toMatchObject({ status: 401, code: "invalid_credentials" }); }
    await w.pools.identity.query("DELETE FROM login_attempts WHERE key=$1", [e]);
    const t = await id.login({ email: e, password: PW, totp: totp(totpSecret, w.clock()) }); const c = await verifyAccessToken(w.keys.identity.publicKey, t.accessToken, w.clock());
    expect(c).toMatchObject({ role: "admin", mfa: true });
    const cu = await mk(); const ct = await id.login({ email: cu, password: PW }); expect(await verifyAccessToken(w.keys.identity.publicKey, ct.accessToken, w.clock())).toMatchObject({ role: "customer", mfa: false });
    const noSecret = await mk(); await w.pools.identity.query("UPDATE users SET role='admin' WHERE email=$1", [noSecret]);
    await expect(id.login({ email: noSecret, password: PW, totp: "123456" })).rejects.toMatchObject({ status: 401 }); // admin without enrolled MFA cannot log in
  });
  it("AUTH-X8 refresh: rotates, rejects unknown/short, expires at exactly expires_at, reuse revokes the family", async () => {
    const e = await mk(); const t1 = await id.login({ email: e, password: PW });
    await expect(id.refresh({ refreshToken: "x".repeat(25) })).rejects.toMatchObject({ status: 401, code: "invalid_token" });
    await expect(id.refresh({ refreshToken: "short" })).rejects.toThrow(); await expect(id.refresh({ refreshToken: "x".repeat(201) })).rejects.toThrow();
    const t2 = await id.refresh({ refreshToken: t1.refreshToken }); expect(t2.refreshToken).not.toBe(t1.refreshToken); expect(t2.expiresIn).toBe(900);
    await expect(id.refresh({ refreshToken: t1.refreshToken })).rejects.toMatchObject({ status: 401 }); await expect(id.refresh({ refreshToken: t2.refreshToken })).rejects.toMatchObject({ status: 401 });
    const t4 = await id.login({ email: e, password: PW });
    const exp4 = new Date((await w.pools.identity.query("SELECT expires_at FROM refresh_tokens ORDER BY expires_at DESC LIMIT 1")).rows[0].expires_at).getTime();
    w.state.now = exp4 - 1; const alive = await id.refresh({ refreshToken: t4.refreshToken }); expect(alive.accessToken).toBeTruthy(); // just before expiry still works
    const t5 = await id.login({ email: e, password: PW }); const exp5 = new Date((await w.pools.identity.query("SELECT expires_at FROM refresh_tokens ORDER BY expires_at DESC LIMIT 1")).rows[0].expires_at).getTime();
    w.state.now = exp5; await expect(id.refresh({ refreshToken: t5.refreshToken })).rejects.toMatchObject({ status: 401, code: "invalid_token" }); // exactly at expiry is expired
  });
  it("AUTH-X9 parallel use of one refresh token: exactly one winner, and the family is revoked afterwards", async () => {
    const e = await mk(); const t = await id.login({ email: e, password: PW });
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => id.refresh({ refreshToken: t.refreshToken })));
    const won = rs.filter((r) => r.status === "fulfilled"); expect(won).toHaveLength(1);
    await expect(id.refresh({ refreshToken: won[0].value.refreshToken })).rejects.toMatchObject({ status: 401 });
  });
  it("AUTH-X10 logout revokes the token family and validates input", async () => {
    const e = await mk(); const t = await id.login({ email: e, password: PW });
    expect(await id.logout({ refreshToken: t.refreshToken })).toEqual({ status: "ok" });
    await expect(id.refresh({ refreshToken: t.refreshToken })).rejects.toMatchObject({ status: 401 });
    await expect(id.logout({ refreshToken: "short" })).rejects.toThrow(); await expect(id.logout({ refreshToken: t.refreshToken, extra: 1 })).rejects.toThrow();
    expect(await id.logout({ refreshToken: "z".repeat(43) })).toEqual({ status: "ok" }); // unknown token: no information leak
  });
  it("AUTH-X11 makeAdmin: returns a secret, 404 for unknown account; userId lookup", async () => {
    const e = await mk(); expect((await id.makeAdmin(e)).totpSecret.length).toBeGreaterThan(10);
    await expect(id.makeAdmin(mail())).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(await id.userId(e.toUpperCase())).toMatch(/^[0-9a-f-]{36}$/); expect(await id.userId(mail())).toBeUndefined();
  });
  it("AUTH-X12 audit log: newest first, stores meta (default {}), honours limit", async () => {
    const tag = randomUUID(); await id.audit("a1", "test.one", tag, { k: 1 }, "c1"); await id.audit("a2", "test.two", tag, undefined, "c2");
    const log = await id.auditLog(2); expect(log).toHaveLength(2); expect(log[0]).toMatchObject({ actor: "a2", action: "test.two", target: tag, meta: {} }); expect(log[1]).toMatchObject({ actor: "a1", meta: { k: 1 } });
    expect((await id.auditLog(1))).toHaveLength(1); expect((await id.auditLog()).length).toBeGreaterThan(1);
  });
});
