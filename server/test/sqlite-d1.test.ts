import { describe, expect, it } from "vitest";
import { SqliteD1 } from "../sqlite-d1";

function fresh() {
  const db = new SqliteD1(":memory:");
  db.sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, on_ INTEGER, data BLOB)");
  return db;
}

describe("the SQLite driver answers as D1 does", () => {
  it("binds values, and reads a row, a column and every row", async () => {
    const db = fresh();
    await db.prepare("INSERT INTO t (name, on_) VALUES (?, ?)").bind("a", true).run();
    await db.prepare("INSERT INTO t (name, on_) VALUES (?1, ?2)").bind("b", false).run();
    expect(await db.prepare("SELECT name, on_ FROM t WHERE name = ?").bind("a").first()).toEqual({ name: "a", on_: 1 });
    expect(await db.prepare("SELECT name FROM t WHERE on_ = 0").first("name")).toBe("b");
    expect(await db.prepare("SELECT name FROM t WHERE name = 'none'").first()).toBeNull();
    const { results, success } = await db.prepare("SELECT name FROM t ORDER BY name").all();
    expect(success).toBe(true);
    expect(results).toEqual([{ name: "a" }, { name: "b" }]);
    expect(await db.prepare("SELECT name, on_ FROM t ORDER BY name").raw()).toEqual([["a", 1], ["b", 0]]);
  });

  it("says how many rows a write changed, and gives back RETURNING rows", async () => {
    const db = fresh();
    const insert = await db.prepare("INSERT INTO t (name) VALUES (?)").bind("a").run();
    expect(insert.meta.changes).toBe(1);
    expect(insert.meta.last_row_id).toBe(1);
    expect((await db.prepare("DELETE FROM t WHERE name = ?").bind("none").run()).meta.changes).toBe(0);
    expect(await db.prepare("UPDATE t SET on_ = 5 WHERE name = 'a' RETURNING on_").first("on_")).toBe(5);
  });

  it("runs a batch as one transaction, rolled back on an error", async () => {
    const db = fresh();
    await db.batch([db.prepare("INSERT INTO t (name) VALUES (?)").bind("a"), db.prepare("INSERT INTO t (name) VALUES (?)").bind("b")]);
    await expect(
      db.batch([db.prepare("INSERT INTO t (name) VALUES (?)").bind("c"), db.prepare("INSERT INTO t (name) VALUES (?)").bind("a")]),
    ).rejects.toThrow(/UNIQUE/);
    expect((await db.prepare("SELECT name FROM t ORDER BY name").all()).results).toEqual([{ name: "a" }, { name: "b" }]);
  });

  it("refuses undefined rather than writing NULL, and hands binary back as numbers", async () => {
    const db = fresh();
    expect(() => db.prepare("INSERT INTO t (name) VALUES (?)").bind(undefined)).toThrow(/D1_TYPE_ERROR/);
    await db.prepare("INSERT INTO t (name, data) VALUES (?, ?)").bind("bin", new Uint8Array([1, 2, 3]).buffer).run();
    expect(await db.prepare("SELECT data FROM t").first("data")).toEqual([1, 2, 3]);
  });

  it("keeps foreign keys on, as D1 does", async () => {
    const db = new SqliteD1(":memory:");
    db.sqlite.exec("CREATE TABLE p (id TEXT PRIMARY KEY); CREATE TABLE c (p TEXT REFERENCES p(id))");
    await expect(db.prepare("INSERT INTO c (p) VALUES ('x')").run()).rejects.toThrow(/FOREIGN KEY/);
  });
});
