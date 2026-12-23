/**
 * The D1 migrations in `migrations/`, applied to a SQLite database the way Wrangler applies them to D1: in name
 * order, each once, each in its own transaction, recorded in a `d1_migrations` table with the same columns
 * Wrangler uses, so a database can move between the two.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteD1 } from "./sqlite-d1";

export interface Migration {
  name: string;
  sql: string;
}

export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter(name => name.endsWith(".sql"))
    .sort()
    .map(name => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

/** Applies what [db] hasn't had yet; returns the names it applied. */
export function migrate(db: SqliteD1, migrations: Migration[]): string[] {
  const sqlite = db.sqlite;
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
  );
  const done = new Set((sqlite.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]).map(r => r.name));
  const applied: string[] = [];
  for (const { name, sql } of migrations) {
    if (done.has(name)) continue;
    sqlite.exec("BEGIN");
    try {
      sqlite.exec(sql);
      sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
      sqlite.exec("COMMIT");
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw new Error(`migration ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    applied.push(name);
  }
  return applied;
}
