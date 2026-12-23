import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleRequest } from "../src/app";
import { setRemoteFetch } from "../src/sync";
import { api, doc, type Signer } from "./helpers";
import { makeSigner } from "./tokens";

/**
 * Sync between two instances. The "remote" here is this same instance reached over its API with another person's
 * access token, which is exactly what a real remote sees: the ordinary REST API and a bearer token.
 */
let signer: Signer;
let call: ReturnType<typeof api>;
const KEY = "a-test-sync-key-that-is-long-enough-1234";
const REMOTE = "https://remote.example";
const seen: Request[] = [];

beforeAll(async () => {
  signer = await makeSigner();
  call = api(signer);
  (env as { DAIDAL_SYNC_KEY?: string }).DAIDAL_SYNC_KEY = KEY;
  setRemoteFetch(async request => {
    seen.push(request.clone());
    if (new URL(request.url).origin !== REMOTE) throw new Error("unreachable");
    return handleRequest(request, env, signer.getKeys);
  });
});

afterAll(() => {
  (env as { DAIDAL_SYNC_KEY?: string }).DAIDAL_SYNC_KEY = undefined;
  setRemoteFetch(request => fetch(request));
});

async function remoteToken(email: string, scope = "write") {
  const res = await call.post(email, "/api/me/tokens", { name: "sync", scope });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

/** The remote's person working on their own instance, through their token. */
async function asRemote(token: string, method: string, path: string, body?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  const res = await handleRequest(new Request(`${REMOTE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, signer.getKeys);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** A local person with a remote, a link between their personal workspace and the remote person's, and a sync. */
async function setUp(me: string, them: string, direction = "both") {
  const token = await remoteToken(them);
  const remote = await call.post(me, "/api/sync/remotes", { name: "Hosted", url: REMOTE, token });
  expect(remote.status).toBe(201);
  const link = await call.post(me, `/api/sync/remotes/${remote.body.id}/links`, { workspace: `personal:${me}`, remoteWorkspace: `personal:${them}`, direction });
  expect(link.status).toBe(201);
  const run = () => call.post(me, `/api/sync/remotes/${remote.body.id}/links/${link.body.id}/run`, {});
  return { token, remote: remote.body, link: link.body, run };
}

const byName = (results: { name: string }[]) => Object.fromEntries(results.map(r => [r.name, r]));

describe("sync with another instance", () => {
  it("copies each side's new diagrams to the other, then leaves unchanged ones alone", async () => {
    const me = "sync-new@example.com";
    const them = "sync-new-remote@example.com";
    await call.post(me, "/api/diagrams", { workspace: `personal:${me}`, name: "mine", doc: doc("mine") });
    const { token, run } = await setUp(me, them);
    await asRemote(token, "POST", "/api/diagrams", { workspace: `personal:${them}`, name: "theirs", doc: doc("theirs") });

    const first = await run();
    expect(first.status).toBe(200);
    expect(first.body.counts).toEqual({ synced: 2, skipped: 0, conflict: 0, failed: 0 });
    expect(byName(first.body.results)).toMatchObject({ mine: { result: "synced", action: "created there" }, theirs: { result: "synced", action: "created here" } });
    const there = await asRemote(token, "GET", `/api/diagrams?workspace=${encodeURIComponent(`personal:${them}`)}`);
    expect(there.body.map((d: { name: string }) => d.name).sort()).toEqual(["mine", "theirs"]);
    const here = await call.get(me, `/api/diagrams?workspace=${encodeURIComponent(`personal:${me}`)}`);
    expect(here.body.map((d: { name: string }) => d.name).sort()).toEqual(["mine", "theirs"]);

    const again = await run();
    expect(again.body.counts).toEqual({ synced: 0, skipped: 2, conflict: 0, failed: 0 });
    expect(again.body.results.every((r: { reason: string }) => r.reason === "unchanged")).toBe(true);
  });

  it("pushes a change made here, pulls one made there, and changes neither side when both changed", async () => {
    const me = "sync-edit@example.com";
    const them = "sync-edit-remote@example.com";
    const made = await call.post(me, "/api/diagrams", { workspace: `personal:${me}`, name: "shared", doc: doc("shared") });
    const { token, run } = await setUp(me, them);
    await run();
    const remoteId = (await asRemote(token, "GET", `/api/diagrams?workspace=${encodeURIComponent(`personal:${them}`)}`)).body[0].id;

    // Changed here: pushed.
    let local = (await call.get(me, `/api/diagrams/${made.body.id}`)).body;
    await call.put(me, `/api/diagrams/${made.body.id}`, { rev: local.rev, doc: doc("shared", { nodes: [] }) });
    expect(byName((await run()).body.results).shared).toMatchObject({ result: "synced", action: "pushed" });
    expect((await asRemote(token, "GET", `/api/diagrams/${remoteId}`)).body.doc.nodes).toEqual([]);

    // Changed there: pulled.
    let remote = (await asRemote(token, "GET", `/api/diagrams/${remoteId}`)).body;
    await asRemote(token, "PUT", `/api/diagrams/${remoteId}`, { rev: remote.rev, name: "renamed there" });
    expect(byName((await run()).body.results)["renamed there"]).toMatchObject({ result: "synced", action: "pulled" });
    expect((await call.get(me, `/api/diagrams/${made.body.id}`)).body.name).toBe("renamed there");

    // Changed on both: a conflict, and both keep their own.
    local = (await call.get(me, `/api/diagrams/${made.body.id}`)).body;
    await call.put(me, `/api/diagrams/${made.body.id}`, { rev: local.rev, name: "here" });
    remote = (await asRemote(token, "GET", `/api/diagrams/${remoteId}`)).body;
    await asRemote(token, "PUT", `/api/diagrams/${remoteId}`, { rev: remote.rev, name: "there" });
    const conflict = await run();
    expect(conflict.body.counts.conflict).toBe(1);
    expect(conflict.body.results[0]).toMatchObject({ result: "conflict", reason: "it changed on both sides since the last sync" });
    expect((await call.get(me, `/api/diagrams/${made.body.id}`)).body.name).toBe("here");
    expect((await asRemote(token, "GET", `/api/diagrams/${remoteId}`)).body.name).toBe("there");
  });

  it("takes changes one way only when the link says so", async () => {
    const me = "sync-push@example.com";
    const them = "sync-push-remote@example.com";
    await call.post(me, "/api/diagrams", { workspace: `personal:${me}`, name: "outgoing", doc: doc("outgoing") });
    const { token, run } = await setUp(me, them, "push");
    await asRemote(token, "POST", `/api/diagrams`, { workspace: `personal:${them}`, name: "stays there", doc: doc("stays") });
    const out = byName((await run()).body.results);
    expect(out.outgoing).toMatchObject({ result: "synced", action: "created there" });
    expect(out["stays there"]).toMatchObject({ result: "skipped", reason: "only on the remote; this link only pushes" });
    const here = await call.get(me, `/api/diagrams?workspace=${encodeURIComponent(`personal:${me}`)}`);
    expect(here.body.map((d: { name: string }) => d.name)).toEqual(["outgoing"]);
  });

  it("keeps the token to itself: sealed at rest, never sent back, and only to the remote", async () => {
    const me = "sync-token@example.com";
    const { token, remote } = await setUp(me, "sync-token-remote@example.com");
    const listed = await call.get(me, "/api/sync/remotes");
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0]).toMatchObject({ name: "Hosted", url: REMOTE, tokenHint: token.slice(-4) });
    expect(JSON.stringify(listed.body)).not.toContain(token);
    const row = await env.DB.prepare("SELECT token_sealed FROM sync_remotes WHERE id = ?").bind(remote.id).first<string>("token_sealed");
    expect(row).not.toContain(token);
    expect(seen.every(r => new URL(r.url).origin === REMOTE)).toBe(true);
    expect(seen.every(r => r.redirect === "manual")).toBe(true);
    const exported = await call.get(me, "/api/me/export");
    expect(exported.body.syncRemotes).toEqual([{ name: "Hosted", url: REMOTE, tokenHint: token.slice(-4), addedAt: expect.any(String) }]);
    expect(JSON.stringify(exported.body)).not.toContain(token);
  });

  it("goes with the account when its person deletes it", async () => {
    const me = "sync-gone@example.com";
    await setUp(me, "sync-gone-remote@example.com");
        const gone = await handleRequest(
      new Request("https://skope.khorum-oss.org/api/me", {
        method: "DELETE",
        headers: { "Cf-Access-Jwt-Assertion": await signer.sign({ email: me }), "content-type": "application/json" },
        body: JSON.stringify({ confirm: me }),
      }),
      env,
      signer.getKeys,
    );
    expect(gone.status).toBe(204);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_remotes WHERE owner_email = ?").bind(me).first("n")).toBe(0);
  });

  it("refuses a token the remote refuses, an address that isn't https, and a token that's no access token", async () => {
    const me = "sync-refuse@example.com";
    const wrong = `skt_${"A".repeat(43)}`;
    const refused = await call.post(me, "/api/sync/remotes", { url: REMOTE, token: wrong });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toMatch(/couldn't use that token there/);
    expect((await call.post(me, "/api/sync/remotes", { url: "http://remote.example", token: wrong })).status).toBe(400);
    expect((await call.post(me, "/api/sync/remotes", { url: REMOTE, token: "secret" })).status).toBe(400);
    expect((await call.get(me, "/api/sync/remotes")).body).toEqual([]);
  });

  it("links only workspaces both people can see, once", async () => {
    const me = "sync-link@example.com";
    const them = "sync-link-remote@example.com";
    const token = await remoteToken(them);
    const remote = (await call.post(me, "/api/sync/remotes", { url: REMOTE, token })).body;
    const path = `/api/sync/remotes/${remote.id}/links`;
    expect((await call.post(me, path, { workspace: "personal:someone-else@example.com", remoteWorkspace: `personal:${them}`, direction: "both" })).status).toBe(404);
    expect((await call.post(me, path, { workspace: `personal:${me}`, remoteWorkspace: "personal:nobody@example.com", direction: "both" })).status).toBe(404);
    expect((await call.post(me, path, { workspace: `personal:${me}`, remoteWorkspace: `personal:${them}`, direction: "sideways" })).status).toBe(400);
    expect((await call.post(me, path, { workspace: `personal:${me}`, remoteWorkspace: `personal:${them}`, direction: "pull" })).status).toBe(201);
    expect((await call.post(me, path, { workspace: `personal:${me}`, remoteWorkspace: `personal:${them}`, direction: "push" })).status).toBe(409);
  });

  it("belongs to the person who added it: others get a 404, and access tokens can't reach it", async () => {
    const me = "sync-own@example.com";
    const { remote, link } = await setUp(me, "sync-own-remote@example.com");
    expect((await call.post("sync-stranger@example.com", `/api/sync/remotes/${remote.id}/links/${link.id}/run`, {})).status).toBe(404);
    expect((await call.del("sync-stranger@example.com", `/api/sync/remotes/${remote.id}`)).status).toBe(404);
    const mine = await remoteToken(me);
    const viaToken = await handleRequest(new Request("https://skope.khorum-oss.org/api/sync/remotes", { headers: { authorization: `Bearer ${mine}` } }), env, signer.getKeys);
    expect(viaToken.status).toBe(403);
    expect((await call.del(me, `/api/sync/remotes/${remote.id}`)).status).toBe(204);
    expect((await call.get(me, "/api/sync/remotes")).body).toEqual([]);
  });

  it("is off where DAIDAL_SYNC_KEY isn't set, as on the hosted site", async () => {
    (env as { DAIDAL_SYNC_KEY?: string }).DAIDAL_SYNC_KEY = undefined;
    try {
      expect((await call.get("sync-off@example.com", "/api/sync/remotes")).status).toBe(404);
    } finally {
      (env as { DAIDAL_SYNC_KEY?: string }).DAIDAL_SYNC_KEY = KEY;
    }
  });
});
