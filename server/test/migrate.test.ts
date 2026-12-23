import { describe, expect, it } from "vitest";
import { migrate } from "../migrate";
import { SqliteD1 } from "../sqlite-d1";

describe("migrations on SQLite", () => {
  it("apply in order, once each, and record their names as Wrangler does", () => {
    const db = new SqliteD1(":memory:");
    const list = [
      { name: "0001_a.sql", sql: "CREATE TABLE a (x TEXT);" },
      { name: "0002_b.sql", sql: "ALTER TABLE a ADD COLUMN y TEXT;" },
    ];
    expect(migrate(db, list)).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect(migrate(db, list)).toEqual([]);
    expect(db.sqlite.prepare("SELECT name FROM d1_migrations ORDER BY id").all()).toEqual([{ name: "0001_a.sql" }, { name: "0002_b.sql" }]);
  });

  it("leave nothing half applied when one fails", () => {
    const db = new SqliteD1(":memory:");
    expect(() => migrate(db, [{ name: "0001_bad.sql", sql: "CREATE TABLE a (x TEXT); NOT SQL;" }])).toThrow(/0001_bad\.sql/);
    expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeUndefined();
  });
});
