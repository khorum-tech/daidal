/**
 * A D1 database on SQLite, for running Daidal outside Cloudflare (the Docker image, `server/main.ts`).
 *
 * The Worker only ever talks to D1 through `prepare(...).bind(...)` and `first`, `all`, `run`, `raw`, `batch` and
 * `exec`, so this is that part of D1's interface over Node's built-in `node:sqlite`: the same SQL and the same
 * migrations run on both, and the Worker's code doesn't know which one it has. `batch` runs in one transaction and
 * rolls back on any error, as D1's does.
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

type Value = SQLInputValue;

/** A value D1 accepts in `bind`, as SQLite takes it: booleans as 0 and 1, and binary data as bytes. */
function sqlValue(value: unknown, index: number): Value {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  // D1 refuses undefined (and anything else) too, rather than writing NULL by mistake.
  throw new TypeError(`D1_TYPE_ERROR: type '${typeof value}' not supported for value at index ${index}`);
}

/** A row as D1 hands it back: binary columns as plain number arrays. */
function rowOut(row: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(row)) if (value instanceof Uint8Array) row[key] = [...value];
  return row;
}

const meta = (changes = 0, lastRowId = 0, duration = 0) => ({
  duration,
  size_after: 0,
  rows_read: 0,
  rows_written: changes,
  last_row_id: lastRowId,
  changed_db: changes > 0,
  changes,
});

/** Runs [work] now and hands back its result as D1 does, as a promise that rejects rather than a throw. */
function settle<T>(work: () => T): Promise<T> {
  try {
    return Promise.resolve(work());
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

class Statement {
  constructor(
    private readonly db: SqliteD1,
    readonly sql: string,
    readonly params: Value[] = [],
  ) {}

  bind(...values: unknown[]): Statement {
    return new Statement(this.db, this.sql, values.map((value, index) => sqlValue(value, index)));
  }

  private statement(): StatementSync {
    return this.db.sqlite.prepare(this.sql);
  }

  first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    return settle(() => {
      const row = this.statement().get(...this.params) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (column === undefined) return rowOut(row) as T;
      if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
      return rowOut(row)[column] as T;
    });
  }

  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: ReturnType<typeof meta> }> {
    return settle(() => {
      const started = performance.now();
      const rows = this.statement().all(...this.params) as Record<string, unknown>[];
      return { results: rows.map(row => rowOut(row)) as T[], success: true as const, meta: meta(0, 0, performance.now() - started) };
    });
  }

  run<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: ReturnType<typeof meta> }> {
    return settle(() => this.runNow<T>());
  }

  /** `run` without the promise, for `batch`, which has to stay inside one synchronous transaction. */
  runNow<T>(): { results: T[]; success: true; meta: ReturnType<typeof meta> } {
    const started = performance.now();
    const statement = this.statement();
    // A statement that returns rows (SELECT, or a write with RETURNING) gives them back, as D1's run does.
    if (statement.columns().length > 0) {
      const rows = statement.all(...this.params) as Record<string, unknown>[];
      return { results: rows.map(row => rowOut(row)) as T[], success: true, meta: meta(0, 0, performance.now() - started) };
    }
    const { changes, lastInsertRowid } = statement.run(...this.params);
    return { results: [], success: true, meta: meta(Number(changes), Number(lastInsertRowid), performance.now() - started) };
  }

  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    return settle(() => {
      const statement = this.statement();
      const names = statement.columns().map(c => c.name);
      const rows = (statement.all(...this.params) as Record<string, unknown>[]).map(row => names.map(n => rowOut(row)[n]));
      return (options?.columnNames ? [names, ...rows] : rows) as T[];
    });
  }
}

export class SqliteD1 {
  readonly sqlite: DatabaseSync;

  /** [path] is a file, or ":memory:". */
  constructor(path: string) {
    this.sqlite = new DatabaseSync(path);
    // D1 enforces foreign keys; SQLite leaves them off unless asked.
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
  }

  prepare(sql: string): Statement {
    return new Statement(this, sql);
  }

  /** Every statement, or none: one transaction, rolled back on the first error. */
  batch<T = Record<string, unknown>>(statements: Statement[]) {
    return settle(() => {
      this.sqlite.exec("BEGIN");
      try {
        const out = statements.map(s => s.runNow<T>());
        this.sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        this.sqlite.exec("ROLLBACK");
        throw e;
      }
    });
  }

  exec(sql: string): Promise<{ count: number; duration: number }> {
    return settle(() => {
      const started = performance.now();
      this.sqlite.exec(sql);
      return { count: sql.split(";").filter(s => s.trim()).length, duration: performance.now() - started };
    });
  }

  close(): void {
    this.sqlite.close();
  }

  /** As the Worker sees it. */
  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}
