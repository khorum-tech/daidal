/**
 * Sync with another Daidal instance (issue #105, docs/sync.md): a self-hosted instance keeps a workspace in step with a
 * workspace on another instance, the hosted one or another self-hosted one, through that instance's ordinary REST
 * API and an access token made there. The remote needs nothing new.
 *
 * Off unless the instance sets `DAIDAL_SYNC_KEY`: the key seals the remote's token at rest, and without it every
 * `/api/sync` route is a 404. Only the person signed in to the app manages sync; an access token can't.
 *
 * - A **remote** is a base URL and a token. The token is checked against the remote when it's added, sealed with
 *   AES-GCM under a key derived from `DAIDAL_SYNC_KEY`, never sent back and never logged.
 * - A **link** pairs a workspace here with one there and says which way changes go: `push`, `pull` or `both`.
 * - A **sync** runs one link and answers with each diagram's result: synced (pushed, pulled or created), skipped
 *   (unchanged, or changed only on the side this link doesn't take changes from) or conflict (changed on both sides
 *   since the last sync, or saved there in the meantime). A conflict changes neither side.
 *
 * Each diagram that has been synced is remembered with the revision each side had then, so a side whose revision has
 * moved since has changed. Saves on both sides go through the revision check (a 409 when it moved), so a sync never
 * overwrites a save it didn't see.
 */
import { ensureUserStatements } from "./db";
import { createDiagram, getDiagram, listDiagrams, saveDiagram } from "./diagrams";
import type { Env } from "./env";
import { HttpError, isPlainObject, json, noContent, readJson } from "./http";
import { requireMember } from "./workspaces";

const MAX_BODY = 16 * 1024;
const MAX_REMOTES = 20;
const MAX_LIST = 200;
const TOKEN = /^skt_[A-Za-z0-9_-]{43}$/;
const DIRECTIONS = ["push", "pull", "both"] as const;
type Direction = (typeof DIRECTIONS)[number];

export const SYNC_PATH = /^\/api\/sync\/remotes(?:\/([^/]+)(?:\/links(?:\/([^/]+)(?:\/(run))?)?)?)?$/;

/** How sync reaches a remote: the platform's fetch. Tests swap in another instance's handler. */
let remoteFetch: (request: Request) => Promise<Response> = request => fetch(request);
export function setRemoteFetch(f: typeof remoteFetch): void {
  remoteFetch = f;
}

export const syncEnabled = (env: Env): boolean => (env.DAIDAL_SYNC_KEY ?? "").trim().length >= 32;

// --- the token at rest ---------------------------------------------------------------------------------------------

const b64 = (bytes: Uint8Array) => btoa(String.fromCodePoint(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), c => c.codePointAt(0) ?? 0);

async function sealingKey(env: Env): Promise<CryptoKey> {
  const secret = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.DAIDAL_SYNC_KEY?.trim()), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("daidal-sync"), info: new TextEncoder().encode("remote-token") },
    secret,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(env: Env, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(env), new TextEncoder().encode(token)));
  return `${b64(iv)}.${b64(sealed)}`;
}

async function unseal(env: Env, text: string): Promise<string> {
  const [iv, sealed] = text.split(".");
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await sealingKey(env), unb64(sealed));
    return new TextDecoder().decode(plain);
  } catch {
    throw new HttpError(409, "this remote's token can't be read: DAIDAL_SYNC_KEY changed since it was added; add the remote again");
  }
}

// --- talking to the remote -----------------------------------------------------------------------------------------

interface Remote {
  base: string;
  token: string;
}

/** A remote's answer that wasn't a success: its status, and its error text when it gave one. */
class RemoteError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> | null = null,
  ) {
    super(message);
  }
}

/** The base URL as given, checked: https (http only where DAIDAL_SYNC_ALLOW_HTTP is on), no credentials, no query. */
function baseUrl(env: Env, raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new HttpError(400, "url is required: the other instance's address");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "url must be an address like https://daidal.example.com");
  }
  const http = url.protocol === "http:" && env.DAIDAL_SYNC_ALLOW_HTTP === "true";
  if (url.protocol !== "https:" && !http) throw new HttpError(400, "url must start with https://");
  if (url.username || url.password || url.search || url.hash) throw new HttpError(400, "url must be the instance's address alone");
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  return `${url.origin}${path}`;
}

async function call(remote: Remote, method: string, path: string, body?: unknown): Promise<Record<string, unknown> | Record<string, unknown>[]> {
  const headers = new Headers({ authorization: `Bearer ${remote.token}`, accept: "application/json" });
  if (body !== undefined) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await remoteFetch(
      new Request(`${remote.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // A redirect could carry the token somewhere else: it is an error instead.
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      }),
    );
  } catch {
    throw new RemoteError(502, "the remote didn't answer");
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: a sign-in page or a proxy's error, not the Daidal API.
  }
  if (response.ok && parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
  const error = isPlainObject(parsed) && typeof parsed.error === "string" ? parsed.error : null;
  if (response.status >= 300 && response.status < 400) throw new RemoteError(502, "the remote answered with a redirect, not the Daidal API");
  if (response.ok) throw new RemoteError(502, "the remote's answer wasn't the Daidal API");
  if (response.status === 401 || response.status === 403) {
    throw new RemoteError(response.status, error ?? "the remote refused the token (or something in front of it, like Cloudflare Access, did)");
  }
  throw new RemoteError(response.status, error ?? `the remote answered ${response.status}`, isPlainObject(parsed) ? parsed : null);
}

// --- local calls, through the same functions the API uses -----------------------------------------------------------

const local = (method: string, body?: unknown) =>
  new Request("https://local/", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

async function asJson<T>(response: Promise<Response>): Promise<T> {
  return (await (await response).json()) as T;
}

interface Listed {
  id: string;
  name: string;
  rev: number;
  ownerEmail: string;
}

interface Full extends Listed {
  doc: unknown;
}

async function localList(db: D1Database, email: string, workspace: string): Promise<Listed[]> {
  const out: Listed[] = [];
  for (let offset = 0; ; offset += MAX_LIST) {
    const url = new URL(`https://local/api/diagrams?workspace=${encodeURIComponent(workspace)}&limit=${MAX_LIST}&offset=${offset}`);
    const page = await asJson<Listed[]>(listDiagrams(db, email, url));
    out.push(...page);
    if (page.length < MAX_LIST) return out;
  }
}

async function remoteList(remote: Remote, workspace: string): Promise<Listed[]> {
  const out: Listed[] = [];
  for (let offset = 0; ; offset += MAX_LIST) {
    const page = (await call(remote, "GET", `/api/diagrams?workspace=${encodeURIComponent(workspace)}&limit=${MAX_LIST}&offset=${offset}`)) as unknown as Listed[];
    if (!Array.isArray(page)) throw new RemoteError(502, "the remote's diagram list wasn't a list");
    out.push(...page);
    if (page.length < MAX_LIST) return out;
  }
}

// --- the routes ----------------------------------------------------------------------------------------------------

interface RemoteRow {
  id: string;
  name: string;
  base_url: string;
  token_sealed: string;
  token_hint: string;
  created_at: number;
}

interface LinkRow {
  id: string;
  remote_id: string;
  workspace_id: string;
  remote_workspace_id: string;
  direction: Direction;
  last_synced_at: number | null;
  created_at: number;
}

const linkOut = (l: LinkRow) => ({
  id: l.id,
  workspace: l.workspace_id,
  remoteWorkspace: l.remote_workspace_id,
  direction: l.direction,
  lastSyncedAt: l.last_synced_at === null ? null : new Date(l.last_synced_at).toISOString(),
});

async function ownRemote(db: D1Database, id: string, email: string): Promise<RemoteRow> {
  const row = await db
    .prepare("SELECT id, name, base_url, token_sealed, token_hint, created_at FROM sync_remotes WHERE id = ? AND owner_email = ?")
    .bind(id, email)
    .first<RemoteRow>();
  if (!row) throw new HttpError(404, "not found");
  return row;
}

async function listRemotes(db: D1Database, email: string): Promise<Response> {
  const { results: remotes } = await db
    .prepare("SELECT id, name, base_url, token_sealed, token_hint, created_at FROM sync_remotes WHERE owner_email = ? ORDER BY created_at, id")
    .bind(email)
    .all<RemoteRow>();
  const { results: links } = await db
    .prepare(
      "SELECT l.* FROM sync_links l JOIN sync_remotes r ON r.id = l.remote_id WHERE r.owner_email = ? ORDER BY l.created_at, l.id",
    )
    .bind(email)
    .all<LinkRow>();
  return json(
    remotes.map(r => ({
      id: r.id,
      name: r.name,
      url: r.base_url,
      tokenHint: r.token_hint,
      createdAt: new Date(r.created_at).toISOString(),
      links: links.filter(l => l.remote_id === r.id).map(linkOut),
    })),
  );
}

/** `{name?, url, token}`: checks the token against the remote first, so a wrong one is never kept. */
async function addRemote(env: Env, email: string, request: Request, now: number): Promise<Response> {
  const body = await readJson(request, MAX_BODY);
  if (!isPlainObject(body)) throw new HttpError(400, "body must be a JSON object");
  const base = baseUrl(env, body.url);
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!TOKEN.test(token)) throw new HttpError(400, "token must be an access token made on the other instance (skt_…)");
  const name = (typeof body.name === "string" && body.name.trim() ? body.name.trim() : new URL(base).host).slice(0, 80);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_remotes WHERE owner_email = ?").bind(email).first<number>("n");
  if ((count ?? 0) >= MAX_REMOTES) throw new HttpError(409, `at most ${MAX_REMOTES} remotes`);
  try {
    await call({ base, token }, "GET", "/api/me");
  } catch (e) {
    if (e instanceof RemoteError) throw new HttpError(502, `couldn't use that token there: ${e.message}`);
    throw e;
  }
  const id = crypto.randomUUID();
  await env.DB.batch([
    ...ensureUserStatements(env.DB, email, now),
    env.DB.prepare("INSERT INTO sync_remotes (id, owner_email, name, base_url, token_sealed, token_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      id,
      email,
      name,
      base,
      await seal(env, token),
      token.slice(-4),
      now,
    ),
  ]);
  return json({ id, name, url: base, tokenHint: token.slice(-4), createdAt: new Date(now).toISOString(), links: [] }, 201);
}

/** `{workspace, remoteWorkspace, direction}`: both workspaces must be ones the two people can see. */
async function addLink(env: Env, remote: RemoteRow, email: string, request: Request, now: number): Promise<Response> {
  const body = await readJson(request, MAX_BODY);
  if (!isPlainObject(body)) throw new HttpError(400, "body must be a JSON object");
  const workspace = typeof body.workspace === "string" ? body.workspace : "";
  const remoteWorkspace = typeof body.remoteWorkspace === "string" ? body.remoteWorkspace : "";
  if (!workspace || !remoteWorkspace) throw new HttpError(400, "workspace and remoteWorkspace are required");
  const direction = DIRECTIONS.find(d => d === body.direction);
  if (!direction) throw new HttpError(400, "direction must be push, pull or both");
  await requireMember(env.DB, workspace, email);
  try {
    await remoteList({ base: remote.base_url, token: await unseal(env, remote.token_sealed) }, remoteWorkspace);
  } catch (e) {
    if (e instanceof RemoteError) throw new HttpError(e.status === 404 ? 404 : 502, `that workspace isn't reachable on the remote: ${e.message}`);
    throw e;
  }
  const id = crypto.randomUUID();
  const added = await env.DB.prepare(
    "INSERT OR IGNORE INTO sync_links (id, remote_id, workspace_id, remote_workspace_id, direction, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, remote.id, workspace, remoteWorkspace, direction, now)
    .run();
  if (!added.meta.changes) throw new HttpError(409, "those two workspaces are already linked");
  const row = await env.DB.prepare("SELECT * FROM sync_links WHERE id = ?").bind(id).first<LinkRow>();
  return json(linkOut(row as LinkRow), 201);
}

export type Outcome =
  | { diagram: string; name: string; result: "synced"; action: "pushed" | "pulled" | "created here" | "created there" }
  | { diagram: string; name: string; result: "skipped"; reason: string }
  | { diagram: string; name: string; result: "conflict"; reason: string }
  | { diagram: string; name: string; result: "failed"; reason: string };

interface ItemRow {
  diagram_id: string;
  remote_diagram_id: string;
  local_rev: number;
  remote_rev: number;
}

/** What one sync needs as it goes through the diagrams. */
interface SyncRun {
  db: D1Database;
  remote: Remote;
  link: LinkRow;
  email: string;
  now: number;
  push: boolean;
  pull: boolean;
}

/** Remembers the revisions each side had when they last matched. */
function remember(run: SyncRun, diagram: string, remoteDiagram: string, localRev: number, remoteRev: number) {
  return run.db
    .prepare(
      "INSERT INTO sync_items (link_id, diagram_id, remote_diagram_id, local_rev, remote_rev) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (link_id, diagram_id) DO UPDATE SET remote_diagram_id = excluded.remote_diagram_id, local_rev = excluded.local_rev, remote_rev = excluded.remote_rev",
    )
    .bind(run.link.id, diagram, remoteDiagram, localRev, remoteRev)
    .run();
}

/** Runs one diagram's step; a refusal from either side becomes that diagram's result instead of stopping the sync. */
async function attempt(diagram: string, name: string, step: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await step();
  } catch (e) {
    if (e instanceof RemoteError && e.status === 409) return { diagram, name, result: "conflict", reason: "it was saved on the remote during the sync" };
    if (e instanceof HttpError && e.status === 409) return { diagram, name, result: "conflict", reason: "it was saved here during the sync" };
    if (e instanceof RemoteError || e instanceof HttpError) return { diagram, name, result: "failed", reason: e.message };
    throw e;
  }
}

/** Why a diagram synced before is left alone this time, or null when one side's change should be copied across. */
function holdBack(run: SyncRun, changedHere: boolean, changedThere: boolean): string | null {
  if (!changedHere && !changedThere) return "unchanged";
  if (changedHere && changedThere) return "conflict";
  if (changedHere && !run.push) return "changed here; this link only pulls";
  if (changedThere && !run.pull) return "changed on the remote; this link only pushes";
  return null;
}

async function pushChange(run: SyncRun, item: ItemRow, mine: Listed, there: Listed): Promise<Outcome> {
  const full = await asJson<Full>(getDiagram(run.db, mine.id, run.email));
  const saved = (await call(run.remote, "PUT", `/api/diagrams/${encodeURIComponent(there.id)}`, { rev: item.remote_rev, doc: full.doc, name: full.name })) as unknown as Listed;
  await remember(run, mine.id, there.id, full.rev, saved.rev);
  return { diagram: mine.id, name: mine.name, result: "synced", action: "pushed" };
}

async function pullChange(run: SyncRun, item: ItemRow, mine: Listed, there: Listed): Promise<Outcome> {
  if (mine.ownerEmail !== run.email) return { diagram: mine.id, name: mine.name, result: "skipped", reason: "only its owner can save it here" };
  const full = (await call(run.remote, "GET", `/api/diagrams/${encodeURIComponent(there.id)}`)) as unknown as Full;
  const saved = await saveDiagram(run.db, mine.id, run.email, local("PUT", { rev: item.local_rev, doc: full.doc, name: full.name }), run.now);
  if (!saved.ok) throw new HttpError(saved.status, "couldn't save it here");
  await remember(run, mine.id, there.id, ((await saved.json()) as Listed).rev, full.rev);
  return { diagram: mine.id, name: full.name, result: "synced", action: "pulled" };
}

/** A diagram synced before: copy across whichever side changed, if the link takes changes from that side. */
async function syncKnown(run: SyncRun, item: ItemRow, mine: Listed | undefined, there: Listed | undefined): Promise<Outcome> {
  const name = mine?.name ?? there?.name ?? item.diagram_id;
  if (!mine || !there) {
    return { diagram: item.diagram_id, name, result: "skipped", reason: mine ? "it's gone from the remote workspace" : "it's gone from this workspace" };
  }
  const changedHere = mine.rev !== item.local_rev;
  const reason = holdBack(run, changedHere, there.rev !== item.remote_rev);
  if (reason === "conflict") return { diagram: mine.id, name, result: "conflict", reason: "it changed on both sides since the last sync" };
  if (reason) return { diagram: mine.id, name, result: "skipped", reason };
  return attempt(mine.id, name, () => (changedHere ? pushChange(run, item, mine, there) : pullChange(run, item, mine, there)));
}

/** New here: made on the remote when this link pushes. */
async function createThere(run: SyncRun, mine: Listed): Promise<Outcome> {
  if (!run.push) return { diagram: mine.id, name: mine.name, result: "skipped", reason: "only here; this link only pulls" };
  return attempt(mine.id, mine.name, async () => {
    const full = await asJson<Full>(getDiagram(run.db, mine.id, run.email));
    const made = (await call(run.remote, "POST", "/api/diagrams", { workspace: run.link.remote_workspace_id, name: full.name, doc: full.doc })) as unknown as Listed;
    await remember(run, mine.id, made.id, full.rev, made.rev);
    return { diagram: mine.id, name: mine.name, result: "synced", action: "created there" };
  });
}

/** New on the remote: made here when this link pulls. */
async function createHere(run: SyncRun, there: Listed): Promise<Outcome> {
  if (!run.pull) return { diagram: there.id, name: there.name, result: "skipped", reason: "only on the remote; this link only pushes" };
  return attempt(there.id, there.name, async () => {
    const full = (await call(run.remote, "GET", `/api/diagrams/${encodeURIComponent(there.id)}`)) as unknown as Full;
    const made = await createDiagram(run.db, run.email, local("POST", { workspace: run.link.workspace_id, name: full.name, doc: full.doc }), run.now);
    const row = (await made.json()) as Listed;
    await remember(run, row.id, there.id, row.rev, full.rev);
    return { diagram: row.id, name: full.name, result: "synced", action: "created here" };
  });
}

/** Runs one link: every diagram on either side, each with its own result. One diagram failing doesn't stop the rest. */
async function runLink(env: Env, remote: RemoteRow, link: LinkRow, email: string, now: number): Promise<Response> {
  const db = env.DB;
  await requireMember(db, link.workspace_id, email);
  const run: SyncRun = {
    db,
    remote: { base: remote.base_url, token: await unseal(env, remote.token_sealed) },
    link,
    email,
    now,
    push: link.direction !== "pull",
    pull: link.direction !== "push",
  };
  let theirs: Listed[];
  try {
    theirs = await remoteList(run.remote, link.remote_workspace_id);
  } catch (e) {
    if (e instanceof RemoteError) throw new HttpError(502, `couldn't read the remote workspace: ${e.message}`);
    throw e;
  }
  const ours = await localList(db, email, link.workspace_id);
  const { results: items } = await db
    .prepare("SELECT diagram_id, remote_diagram_id, local_rev, remote_rev FROM sync_items WHERE link_id = ?")
    .bind(link.id)
    .all<ItemRow>();
  const oursById = new Map(ours.map(d => [d.id, d]));
  const theirsById = new Map(theirs.map(d => [d.id, d]));
  const results: Outcome[] = [];
  for (const item of items) {
    const mine = oursById.get(item.diagram_id);
    const there = theirsById.get(item.remote_diagram_id);
    oursById.delete(item.diagram_id);
    theirsById.delete(item.remote_diagram_id);
    results.push(await syncKnown(run, item, mine, there));
  }
  for (const mine of oursById.values()) results.push(await createThere(run, mine));
  for (const there of theirsById.values()) results.push(await createHere(run, there));

  await db.prepare("UPDATE sync_links SET last_synced_at = ? WHERE id = ?").bind(now, link.id).run();
  const count = (result: Outcome["result"]) => results.filter(o => o.result === result).length;
  return json({
    link: link.id,
    syncedAt: new Date(now).toISOString(),
    counts: { synced: count("synced"), skipped: count("skipped"), conflict: count("conflict"), failed: count("failed") },
    results,
  });
}

function notAllowed(): never {
  throw new HttpError(405, "method not allowed");
}

/** `/api/sync/remotes/:id/links[/:link[/run]]`. */
async function linkRoute(env: Env, remote: RemoteRow, email: string, request: Request, linkId: string | undefined, run: string | undefined, now: number): Promise<Response> {
  const method = request.method;
  if (!linkId) return method === "POST" ? addLink(env, remote, email, request, now) : notAllowed();
  const link = await env.DB.prepare("SELECT * FROM sync_links WHERE id = ? AND remote_id = ?").bind(linkId, remote.id).first<LinkRow>();
  if (!link) throw new HttpError(404, "not found");
  if (run) return method === "POST" ? runLink(env, remote, link, email, now) : notAllowed();
  if (method !== "DELETE") return notAllowed();
  await env.DB.prepare("DELETE FROM sync_links WHERE id = ?").bind(link.id).run();
  return noContent();
}

/** `/api/sync/remotes[/:id[/links[/:link[/run]]]]`, for the person signed in to the app. */
export async function syncRoute(env: Env, email: string, request: Request, match: RegExpExecArray, now: number): Promise<Response> {
  if (!syncEnabled(env)) throw new HttpError(404, "not found");
  const [remoteId, linkId, run] = [match[1], match[2], match[3]].map(s => (s === undefined ? undefined : decodeURIComponent(s)));
  const method = request.method;
  if (!remoteId) {
    if (method === "GET") return listRemotes(env.DB, email);
    if (method === "POST") return addRemote(env, email, request, now);
    return notAllowed();
  }
  const remote = await ownRemote(env.DB, remoteId, email);
  if (match[0].includes("/links")) return linkRoute(env, remote, email, request, linkId, run, now);
  if (method !== "DELETE") return notAllowed();
  await env.DB.prepare("DELETE FROM sync_remotes WHERE id = ?").bind(remote.id).run();
  return noContent();
}
