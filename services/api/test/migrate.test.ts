import { describe, expect, it } from "vitest";
import pg from "pg";
import { createTestDatabase, migrate } from "@platform/kit";

describe("MIGRATIONS", () => {
  it("MIG-1 re-running migrate is a no-op and records each file once", async () => {
    const db = await createTestDatabase();
    try {
      await migrate(db.url); await migrate(db.url);
      const c = new pg.Client({ connectionString: db.url }); await c.connect();
      const r = await c.query("SELECT name FROM public.schema_migrations"); await c.end();
      expect(r.rows.map((x) => x.name)).toEqual(["001_schema.sql"]);
    } finally { await db.drop(); }
  });
  it("MIG-2 a database built before tracking existed is baselined, not re-applied", async () => {
    const db = await createTestDatabase();
    try {
      const c = new pg.Client({ connectionString: db.url }); await c.connect();
      await c.query("DROP TABLE public.schema_migrations");
      await migrate(db.url);
      expect((await c.query("SELECT count(*)::int AS n FROM public.schema_migrations")).rows[0].n).toBe(1);
      await c.end();
    } finally { await db.drop(); }
  });
  it("MIG-3 an already-applied migration that was edited is refused", async () => {
    const db = await createTestDatabase();
    try {
      const c = new pg.Client({ connectionString: db.url }); await c.connect();
      await c.query("UPDATE public.schema_migrations SET checksum='tampered'"); await c.end();
      await expect(migrate(db.url)).rejects.toThrow(/modified after being applied/);
    } finally { await db.drop(); }
  });
});
