import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { totp } from "@platform/kit";
import { createWorld, type World } from "./world";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 60_000);
afterAll(async () => { await w?.close(); });
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

describe("AUTH", () => {
  it("AUTH-P1 register valid user (argon2id hash stored)", async () => {
    const r = await w.req("POST", "/auth/register", { body: { email: "p1@example.com", password: "Passw0rd!long" } });
    expect(r.status).toBe(200);
    const row = (await w.pools.identity.query("SELECT password_hash, role FROM users WHERE email = 'p1@example.com'")).rows[0];
    expect(row.password_hash.startsWith("$argon2id$")).toBe(true); expect(row.role).toBe("customer");
  });
  it("AUTH-P2 login valid", async () => {
    const u = await w.signup();
    expect(u.token.split(".")).toHaveLength(3); expect(u.refresh.length).toBeGreaterThan(20);
    expect((await w.req("GET", "/orders", { token: u.token })).status).toBe(200);
  });
  it("AUTH-P3 refresh token rotates", async () => {
    const u = await w.signup();
    const r = await w.req("POST", "/auth/refresh", { body: { refreshToken: u.refresh } });
    expect(r.status).toBe(200); expect(r.body.refreshToken).not.toBe(u.refresh);
    expect((await w.req("POST", "/auth/refresh", { body: { refreshToken: u.refresh } })).status).toBe(401);
  });
  it("AUTH-P4 admin login requires MFA (and works with it)", async () => {
    const a = await w.admin();
    const noMfa = await w.req("POST", "/auth/login", { body: { email: a.email, password: a.password } });
    expect(noMfa.status).toBe(401); expect(noMfa.body.accessToken).toBeUndefined();
    const wrong = await w.req("POST", "/auth/login", { body: { email: a.email, password: a.password, totp: "000000" } });
    expect(wrong.status).toBe(401);
    const ok = await w.req("POST", "/auth/login", { body: { email: a.email, password: a.password, totp: totp(a.totpSecret, w.clock()) } });
    expect(ok.status).toBe(200);
    expect((await w.req("GET", "/admin/audit", { token: ok.body.accessToken })).status).toBe(200);
  });
  it("AUTH-N1 wrong password gives generic error identical to unknown email", async () => {
    const u = await w.signup();
    const a = await w.req("POST", "/auth/login", { body: { email: u.email, password: "WrongPassw0rd!" } });
    const b = await w.req("POST", "/auth/login", { body: { email: "nobody@example.com", password: "WrongPassw0rd!" } });
    expect(a.status).toBe(401); expect(b.status).toBe(401); expect(a.body).toEqual(b.body);
  });
  it("AUTH-N2 lockout with backoff after repeated failures, even with the right password; unlocks later", async () => {
    const u = await w.signup();
    for (let i = 0; i < 5; i++) expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: "BadPassw0rd!" } })).status).toBe(401);
    expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(429);
    w.state.now += 31_000;
    expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(200);
  });
  it("AUTH-N3 expired token 401", async () => {
    const u = await w.signup();
    w.state.now += 16 * 60_000;
    expect((await w.req("GET", "/orders", { token: u.token })).status).toBe(401);
  });
  it("AUTH-N4 tampered JWT 401", async () => {
    const u = await w.signup(); const [h, p, s] = u.token.split(".");
    const forged = b64({ ...JSON.parse(Buffer.from(p!, "base64url").toString()), role: "admin" });
    expect((await w.req("GET", "/orders", { token: `${h}.${forged}.${s}` })).status).toBe(401);
    expect((await w.req("GET", "/orders", { token: `${h}.${p}.${s!.slice(0, -2)}AA` })).status).toBe(401);
  });
  it("AUTH-N5 alg=none token rejected", async () => {
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "x", role: "admin", mfa: true, iss: "identity", aud: "web", exp: 9999999999 })}.`;
    expect((await w.req("GET", "/admin/orders", { token: none })).status).toBe(401);
  });
  it("AUTH-N6 refresh token reuse revokes the whole token family", async () => {
    const u = await w.signup();
    const r1 = await w.req("POST", "/auth/refresh", { body: { refreshToken: u.refresh } });
    const r2 = await w.req("POST", "/auth/refresh", { body: { refreshToken: r1.body.refreshToken } });
    expect(r2.status).toBe(200);
    expect((await w.req("POST", "/auth/refresh", { body: { refreshToken: u.refresh } })).status).toBe(401); // reuse of the first token
    expect((await w.req("POST", "/auth/refresh", { body: { refreshToken: r2.body.refreshToken } })).status).toBe(401); // newest is now dead too
  });
  it("AUTH-N7 customer calling admin route 403", async () => {
    const u = await w.signup();
    for (const [m, p] of [["GET", "/admin/orders"], ["GET", "/admin/audit"], ["POST", "/admin/coupons"]] as const)
      expect((await w.req(m, p, { token: u.token, body: m === "POST" ? {} : undefined })).status).toBe(403);
  });
  it("AUTH-N8 duplicate email does not create a second account nor change the password", async () => {
    const u = await w.signup();
    await w.req("POST", "/auth/register", { body: { email: u.email, password: "Another1Passw0rd" } });
    expect((await w.pools.identity.query("SELECT count(*) FROM users WHERE email = $1", [u.email])).rows[0].count).toBe("1");
    expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: "Another1Passw0rd" } })).status).toBe(401);
    expect((await w.req("POST", "/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(200);
  });
  it("AUTH-N9 weak password rejected", async () => {
    for (const pw of ["short1A", "alllowercase123", "NoDigitsHereAtAll", "12345678901234"])
      expect((await w.req("POST", "/auth/register", { body: { email: "weak@example.com", password: pw } })).status).toBe(400);
    expect((await w.pools.identity.query("SELECT count(*) FROM users WHERE email = 'weak@example.com'")).rows[0].count).toBe("0");
  });
  it("AUTH-N10 SQL injection strings in login have no effect", async () => {
    const u = await w.signup();
    const r1 = await w.req("POST", "/auth/login", { body: { email: u.email, password: "' OR '1'='1" } });
    const r2 = await w.req("POST", "/auth/login", { body: { email: "' OR 1=1 --", password: "x" } });
    const r3 = await w.req("POST", "/auth/login", { body: { email: "a'; DROP TABLE users;--@example.com", password: "x" } });
    expect(r1.status).toBe(401); expect([400, 401]).toContain(r2.status); expect([400, 401]).toContain(r3.status);
    expect(r1.body.accessToken).toBeUndefined();
    expect(Number((await w.pools.identity.query("SELECT count(*) FROM users")).rows[0].count)).toBeGreaterThan(0);
  });
  it("AUTH-N11 no user enumeration via register / reset responses", async () => {
    const u = await w.signup();
    const a = await w.req("POST", "/auth/register", { body: { email: u.email, password: "Passw0rd!long" } });
    const b = await w.req("POST", "/auth/register", { body: { email: "brandnew@example.com", password: "Passw0rd!long" } });
    expect(a.status).toBe(b.status); expect(a.body).toEqual(b.body);
    const c = await w.req("POST", "/auth/password-reset", { body: { email: u.email } });
    const d = await w.req("POST", "/auth/password-reset", { body: { email: "ghost@example.com" } });
    expect(c.status).toBe(d.status); expect(c.body).toEqual(d.body);
  });
});
