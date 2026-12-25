/**
 * What the Worker's tests import from "cloudflare:test", for running them on SQLite in Node
 * (vitest.sqlite.config.ts): an `env` whose DB is the SQLite driver (server/sqlite-d1.ts), fresh and in memory for
 * each test file, as D1 is in the Workers pool.
 */
import { join } from "node:path";
import { migrate, readMigrations, type Migration } from "../migrate";
import { SqliteD1 } from "../sqlite-d1";

export type D1Migration = { name: string; queries: string[] };

const migrations = readMigrations(join(process.cwd(), "migrations"));
const db = new SqliteD1(":memory:");

export const env = {
  DB: db.asD1(),
  ACCESS_TEAM_DOMAIN: "https://test-team.cloudflareaccess.com",
  ACCESS_AUD: "test-aud",
  TEST_MIGRATIONS: migrations.map(m => ({ name: m.name, queries: [m.sql] })),
  ASSETS: { fetch: () => Promise.resolve(new Response("not found", { status: 404 })) },
} as unknown as Cloudflare.Env;

export function applyD1Migrations(target: D1Database, list: D1Migration[]): Promise<void> {
  const own: Migration[] = list.map(m => ({ name: m.name, sql: m.queries.join(";\n") }));
  migrate(target as unknown as SqliteD1, own);
  return Promise.resolve();
}
