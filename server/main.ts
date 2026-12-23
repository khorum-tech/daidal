/**
 * Daidal outside Cloudflare: the Worker's own `handleRequest` behind a Node HTTP server, with SQLite on disk in
 * place of D1 (server/sqlite-d1.ts) and the built site from `dist/` in place of the assets binding
 * (server/assets.ts). This is what the Docker image runs; the hosted site still runs on Workers, D1 and Access.
 *
 * Settings come from the environment (docs/self-host.md): `PORT` (8080), `DAIDAL_DATA` (the folder for the
 * database, /data), `DAIDAL_PUBLIC_URL`, the `DAIDAL_AUTH_*` sign-in settings, `DAIDAL_SYNC_KEY`, and
 * `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` for anyone who still puts Cloudflare Access in front.
 */
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { handleRequest } from "../worker/src/app";
import { remoteKeys } from "../worker/src/auth";
import type { Env } from "../worker/src/env";
import { assetsFrom } from "./assets";
import { migrate, readMigrations } from "./migrate";
import { SqliteD1 } from "./sqlite-d1";

/** The largest request body taken, past which the answer is 413. Larger than any one the API accepts. */
const MAX_REQUEST = 64 * 1024 * 1024;

/** Headers about the connection itself, which don't carry over to the request the Worker sees. */
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "host"]);

export interface ServerOptions {
  port: number;
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  vars: Record<string, string | undefined>;
}

export function optionsFromEnv(environment: NodeJS.ProcessEnv = process.env, root = process.cwd()): ServerOptions {
  return {
    port: Number(environment.PORT ?? 8080),
    dataDir: resolve(environment.DAIDAL_DATA ?? "/data"),
    assetsDir: resolve(root, environment.DAIDAL_ASSETS ?? "dist"),
    migrationsDir: resolve(root, environment.DAIDAL_MIGRATIONS ?? "migrations"),
    vars: environment,
  };
}

/** The Worker's environment: every Daidal setting, plus the Access ones when they are set. */
export function workerEnv(db: SqliteD1, options: ServerOptions): Env {
  const vars: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options.vars)) {
    if (value !== undefined && (key.startsWith("DAIDAL_") || key === "DEV_USER_EMAIL")) vars[key] = value;
  }
  return {
    ...vars,
    DB: db.asD1(),
    ASSETS: assetsFrom(options.assetsDir) as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: options.vars.ACCESS_TEAM_DOMAIN ?? "",
    ACCESS_AUD: options.vars.ACCESS_AUD ?? "",
  } as Env;
}

async function readBody(req: IncomingMessage): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The request as the Worker would get it, with `CF-Connecting-IP` set from the socket, never from the client. */
export function toRequest(req: IncomingMessage, body: Uint8Array | null, publicUrl: string | undefined): Request {
  const base = publicUrl?.trim().replace(/\/$/, "") || `http://${req.headers.host ?? "localhost"}`;
  const url = new URL(req.url ?? "/", `${base}/`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP.has(name) || name === "cf-connecting-ip") continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const address = req.socket.remoteAddress?.replace(/^::ffff:/, "");
  if (address) headers.set("CF-Connecting-IP", address);
  const method = req.method ?? "GET";
  return new Request(url, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body });
}

async function send(res: ServerResponse, response: Response, head: boolean): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  res.end(head || !response.body ? undefined : Buffer.from(await response.arrayBuffer()));
}

/** A handler for Node's HTTP server: static files first, as Cloudflare serves them, then the Worker. */
export function makeHandler(env: Env, publicUrl?: string) {
  const isApp = (path: string) => path.startsWith("/api/") || path.startsWith("/auth/") || path === "/mcp";
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = req.method === "GET" || req.method === "HEAD" ? null : await readBody(req);
      if (body === null && req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "request too large" }));
        return;
      }
      const request = toRequest(req, body, publicUrl);
      const path = new URL(request.url).pathname;
      if (!isApp(path)) {
        const file = await env.ASSETS.fetch(request.clone());
        if (file.status !== 404) return await send(res, file, req.method === "HEAD");
      }
      await send(res, await handleRequest(request, env, () => remoteKeys(env)), req.method === "HEAD");
    } catch (e) {
      console.error("request failed:", e instanceof Error ? e.name : typeof e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    }
  };
}

export function start(options: ServerOptions) {
  mkdirSync(options.dataDir, { recursive: true });
  const db = new SqliteD1(join(options.dataDir, "daidal.db"));
  const applied = migrate(db, readMigrations(options.migrationsDir));
  if (applied.length) console.log(`applied migrations: ${applied.join(", ")}`);
  const env = workerEnv(db, options);
  const server = createServer(makeHandler(env, options.vars.DAIDAL_PUBLIC_URL));
  server.listen(options.port, () => console.log(`Daidal is listening on port ${options.port}`));
  const stop = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return { server, db };
}

