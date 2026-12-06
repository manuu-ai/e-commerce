import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, "../../../infra/db");

/** Applies infra/db/*.sql with the MIGRATION role (superuser/owner URL). Applications never run this. */
export async function migrate(adminUrl: string) {
  const lockUrl = new URL(adminUrl); lockUrl.pathname = "/postgres"; // advisory locks are per-database; roles are cluster-wide
  const lock = new pg.Client({ connectionString: lockUrl.toString() }); await lock.connect();
  await lock.query("SELECT pg_advisory_lock(777)");
  const c = new pg.Client({ connectionString: adminUrl }); await c.connect();
  try {
    // Tracked + idempotent: each file runs once, in order, in its own transaction; edited files that were already applied are refused.
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    const hadTable = (await c.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t !== null;
    await c.query("CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const legacy = !hadTable && (await c.query("SELECT 1 FROM information_schema.schemata WHERE schema_name='catalog'")).rowCount === 1; // DB built before tracking existed
    const done = new Map((await c.query("SELECT name, checksum FROM public.schema_migrations")).rows.map((r) => [r.name as string, r.checksum as string]));
    for (const f of files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"); const sum = createHash("sha256").update(sql).digest("hex");
      if (done.has(f)) { if (done.get(f) !== sum) throw new Error(`migration ${f} was modified after being applied`); continue; }
      if (legacy) { await c.query("INSERT INTO public.schema_migrations(name, checksum) VALUES ($1,$2)", [f, sum]); continue; }
      await c.query("BEGIN");
      try { await c.query(sql); await c.query("INSERT INTO public.schema_migrations(name, checksum) VALUES ($1,$2)", [f, sum]); await c.query("COMMIT"); }
      catch (e) { await c.query("ROLLBACK"); throw e; }
    }
  } finally { await c.end(); await lock.end(); }
}

export type SvcRole = "catalog" | "orders" | "payments" | "identity" | "email" | "analytics";
export function roleUrl(baseUrl: string, role: SvcRole) {
  const u = new URL(baseUrl); u.username = `${role}_svc`; u.password = process.env[`DB_PASSWORD_${role.toUpperCase()}`] ?? `dev_${role}_svc`; return u.toString();
}

/** Creates an isolated, fully migrated database (used by integration tests; parallel-safe). */
export async function createTestDatabase(admin = process.env.TEST_ADMIN_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/postgres") {
  const name = "t_" + randomBytes(6).toString("hex");
  const c = new pg.Client({ connectionString: admin }); await c.connect();
  try { await c.query(`CREATE DATABASE ${name}`); } finally { await c.end(); }
  const u = new URL(admin); u.pathname = "/" + name; const url = u.toString();
  await migrate(url);
  return { url, name, drop: async () => { const d = new pg.Client({ connectionString: admin }); await d.connect(); await d.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await d.end(); } };
}
