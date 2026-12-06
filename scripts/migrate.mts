// Applies infra/db/*.sql using the owner URL. Usage: ADMIN_DATABASE_URL=... pnpm migrate
import pg from "pg";
import { migrate } from "@platform/kit";
const url = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgresql://app:app@127.0.0.1:5432/app";
const u = new URL(url); const db = u.pathname.slice(1); u.pathname = "/postgres";
const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
if (!(await c.query("SELECT 1 FROM pg_database WHERE datname=$1", [db])).rowCount) await c.query(`CREATE DATABASE ${db.replace(/[^a-z0-9_]/gi, "")}`);
await c.end(); await migrate(url); console.log("migrated", db);
