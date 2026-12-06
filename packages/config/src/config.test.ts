import { describe, it, expect } from "vitest";
import { z } from "zod";
import { loadEnv, createLogger, runWithCorrelation, healthHandler } from "./index";

describe("config", () => {
  it("loads env with defaults", () => expect(loadEnv({}, {}).PORT).toBe(3000));
  it("N: throws on invalid env", () => expect(() => loadEnv({ DATABASE_URL: z.string().url() }, {})).toThrow(/DATABASE_URL/));
  it("logs JSON with correlationId and redacts secrets", () => {
    const lines: string[] = [];
    const log = createLogger("t", "info", (s) => lines.push(s));
    runWithCorrelation("abc", () => log.info("hi", { password: "x", ok: 1 }));
    const j = JSON.parse(lines[0]!);
    expect(j).toMatchObject({ correlationId: "abc", service: "t", password: "[REDACTED]", ok: 1 });
  });
  it("readyz returns 503 when a dependency fails, healthz stays 200", async () => {
    const h = healthHandler("s", { db: async () => { throw new Error("x"); } });
    expect((await h("/readyz"))?.status).toBe(503);
    expect((await h("/healthz"))?.status).toBe(200);
    expect(await h("/other")).toBeNull();
  });
});
