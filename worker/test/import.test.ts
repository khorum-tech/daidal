import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_DOC_BYTES, MAX_NAME } from "../src/docs";
import { LIMITS } from "../src/limits";
import { api, doc, type Signer } from "./helpers";
import { makeSigner } from "./tokens";

let signer: Signer;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  signer = await makeSigner();
  call = api(signer);
});

const backup = (workspaces: unknown[]) => ({ format: "daidal-backup", version: 1, workspaces });

/** A lead with two snapshots in a team, and a follower in the personal workspace synced to the first. */
const twoWorkspaces = () =>
  backup([
    {
      name: "Platform",
      diagrams: [
        {
          id: "lead",
          doc: doc("ledger"),
          updated: "2026-10-01T10:00:00.000Z",
          snapshots: [
            { id: "s1", label: "first cut", doc: doc("ledger-1"), at: "2026-09-01T10:00:00.000Z" },
            { id: "s2", label: "second cut", doc: doc("ledger-2"), at: "2026-09-02T10:00:00.000Z" },
          ],
        },
      ],
    },
    {
      personal: true,
      diagrams: [{ id: "mine", name: "my ledger", doc: doc("ledger-1"), follows: { diagram: "lead", synced: "s1", decided: { "s2:na:gw": "skipped", "other:x": "accepted" } } }],
    },
  ]);

describe("POST /api/workspaces/import", () => {
  it("creates the workspaces, diagrams, history and follows in the file, owned by the caller", async () => {
    const res = await call.post("i-all@example.com", "/api/workspaces/import", twoWorkspaces());
    expect(res.status).toBe(201);
    const [platform, personal] = res.body.workspaces;
    expect(platform).toMatchObject({ name: "Platform", personal: false, diagrams: 1, snapshots: 2 });
    expect(personal).toEqual({ id: "personal:i-all@example.com", name: "Personal", personal: true, diagrams: 1, snapshots: 0 });

    const [lead] = (await call.get("i-all@example.com", `/api/diagrams?workspace=${platform.id}`)).body;
    expect(lead).toMatchObject({ name: "ledger", ownerEmail: "i-all@example.com", updatedAt: Date.parse("2026-10-01T10:00:00.000Z") });
    const stored = await env.DB.prepare("SELECT summary FROM diagrams WHERE id = ?").bind(lead.id).first<{ summary: string | null }>();
    expect(JSON.parse(stored!.summary!)).toMatchObject({ nodes: 1, names: ["Gateway"] });
    const history = (await call.get("i-all@example.com", `/api/diagrams/${lead.id}/snapshots`)).body;
    expect(history.map((s: { label: string }) => s.label)).toEqual(["first cut", "second cut"]);
    expect(history[0]).toMatchObject({ authorEmail: "i-all@example.com", doc: doc("ledger-1") });

    const [mine] = (await call.get("i-all@example.com", `/api/diagrams?workspace=${personal.id}`)).body;
    expect(mine).toMatchObject({ name: "my ledger", leadId: lead.id, syncedSnapshotId: history[0].id, paused: false });
    // A verdict on a lead snapshot is re-keyed to that snapshot's new id; any other key is kept as it is.
    expect(mine.decided).toEqual({ [`${history[1].id}:na:gw`]: "skipped", "other:x": "accepted" });
  });

  it("never takes a time from the file that is later than the import, or a snapshot later than its diagram", async () => {
    const email = "i-future@example.com";
    const file = backup([{ name: "Later", diagrams: [{ id: "d", doc: doc("x"), updated: "2999-01-01T00:00:00.000Z", snapshots: [{ id: "s", label: "s", doc: doc("x"), at: "2999-06-01T00:00:00.000Z" }] }] }]);
    const before = Date.now();
    const res = await call.post(email, "/api/workspaces/import", file);
    const [d] = (await call.get(email, `/api/diagrams?workspace=${res.body.workspaces[0].id}`)).body;
    expect(d.updatedAt).toBeGreaterThanOrEqual(before);
    expect(d.updatedAt).toBeLessThanOrEqual(Date.now());
    const [snap] = (await call.get(email, `/api/diagrams/${d.id}/snapshots`)).body;
    expect(snap.createdAt).toBeLessThanOrEqual(d.updatedAt);
  });

  it("gives everything new ids, so the same file imports twice side by side", async () => {
    const first = await call.post("i-twice@example.com", "/api/workspaces/import", twoWorkspaces());
    const second = await call.post("i-twice@example.com", "/api/workspaces/import", twoWorkspaces());
    expect(second.status).toBe(201);
    expect(second.body.workspaces[0].id).not.toBe(first.body.workspaces[0].id);
    const mine = (await call.get("i-twice@example.com", "/api/diagrams?workspace=personal:i-twice@example.com")).body;
    expect(mine).toHaveLength(2);
  });

  it("still reads a backup written before the rename, as skope-backup", async () => {
    const res = await call.post("i-legacy@example.com", "/api/workspaces/import", { ...twoWorkspaces(), format: "skope-backup" });
    expect(res.status).toBe(201);
    expect(res.body.workspaces).toHaveLength(2);
  });

  it("points links and refs between diagrams in the file at their new ids, and leaves others alone", async () => {
    const email = "i-links@example.com";
    const zoom = { id: "gw", name: "Gateway", type: "service", links: [{ diagram: "parts", view: "All" }, { diagram: "elsewhere" }, { url: "example.com" }] };
    const file = backup([
      {
        name: "Linked",
        diagrams: [
          { id: "top", doc: doc("top", { nodes: [zoom] }), snapshots: [{ id: "s1", label: "cut", doc: doc("top-1", { nodes: [zoom] }) }] },
          { id: "parts", doc: doc("parts", { nodes: [{ id: "a", name: "A", type: "component", ref: "top#gw" }], boundaries: [{ id: "b", ref: "top#gw" }] }) },
        ],
      },
    ]);
    const res = await call.post(email, "/api/workspaces/import", file);
    expect(res.status).toBe(201);
    const list = (await call.get(email, `/api/diagrams?workspace=${res.body.workspaces[0].id}`)).body as { id: string; name: string; summary: { zooms: string[] } }[];
    const id = (name: string) => list.find(d => d.name === name)!.id;
    // The card summary names what it zooms into by the new id too: that is how a diagram knows what is above it.
    expect(list.find(d => d.name === "top")!.summary.zooms).toEqual([id("parts"), "elsewhere"]);
    const top = (await call.get(email, `/api/diagrams/${id("top")}`)).body;
    expect(top.doc.nodes[0].links).toEqual([{ diagram: id("parts"), view: "All" }, { diagram: "elsewhere" }, { url: "example.com" }]);
    const snaps = (await call.get(email, `/api/diagrams/${id("top")}/snapshots`)).body;
    expect(snaps[0].doc.nodes[0].links[0]).toEqual({ diagram: id("parts"), view: "All" });
    const parts = (await call.get(email, `/api/diagrams/${id("parts")}`)).body;
    expect(parts.doc.nodes[0].ref).toBe(`${id("top")}#gw`);
    expect(parts.doc.boundaries[0].ref).toBe(`${id("top")}#gw`);
  });

  it("round-trips through export: same diagrams, groups, history and follows", async () => {
    const file = backup([
      {
        name: "Round trip",
        diagrams: [
          { id: "a", group: "Ledger C4", doc: doc("a"), snapshots: [{ id: "a1", label: "one", doc: doc("a1"), at: "2026-08-01T00:00:00.000Z" }] },
          { id: "b", doc: doc("b"), follows: { diagram: "a", synced: "a1", paused: true } },
        ],
      },
    ]);
    const { body: imported } = await call.post("i-round@example.com", "/api/workspaces/import", file);
    const exported = await call.get("i-round@example.com", `/api/workspaces/${imported.workspaces[0].id}/export`);
    expect(exported.status).toBe(200);
    const again = await call.post("i-round@example.com", "/api/workspaces/import", exported.body);
    expect(again.body.workspaces[0]).toMatchObject({ name: "Round trip", diagrams: 2, snapshots: 1 });

    const strip = (f: { workspaces: { diagrams: { name: string; group?: string; doc: unknown; snapshots: unknown[]; follows?: { paused: boolean } }[] }[] }) =>
      f.workspaces[0].diagrams.map(d => ({ name: d.name, group: d.group, doc: d.doc, snapshots: d.snapshots.length, follows: d.follows?.paused }));
    const reexported = await call.get("i-round@example.com", `/api/workspaces/${again.body.workspaces[0].id}/export`);
    expect(strip(reexported.body)).toEqual(strip(exported.body));
    expect(strip(exported.body).map(d => d.follows)).toEqual([undefined, true]);
    expect(strip(exported.body).map(d => d.group)).toEqual(["Ledger C4", undefined]);
  });

  it("writes nothing when any part of the file is wrong", async () => {
    const file = twoWorkspaces();
    (file.workspaces[1] as { diagrams: { doc: unknown }[] }).diagrams[0].doc = { version: 2 };
    const res = await call.post("i-atomic@example.com", "/api/workspaces/import", file);
    expect(res).toEqual({ status: 400, body: { error: "diagram mine's doc must be a version 1 Daidal document" } });
    expect(await env.DB.prepare("SELECT 1 FROM workspaces WHERE owner_email = ? AND name = 'Platform'").bind("i-atomic@example.com").first()).toBeNull();
  });

  it.each([
    ["not a backup", { format: "storybild-backup" }, "this isn't a Daidal backup file"],
    ["a newer version", { format: "daidal-backup", version: 2, workspaces: [] }, "this Daidal backup is from a newer version"],
    ["no workspaces", backup([]), "the file has no workspaces to import"],
    ["a duplicate id", backup([{ name: "W", diagrams: [{ id: "x", doc: doc() }, { id: "x", doc: doc() }] }]), "two diagrams in the file share the id x"],
    ["a bad id", backup([{ name: "W", diagrams: [{ id: "a b", doc: doc() }] }]), 'a diagram has an id the import cannot use: "a b"'],
    ["a missing lead", backup([{ name: "W", diagrams: [{ id: "x", doc: doc(), follows: { diagram: "y" } }] }]), 'diagram x follows "y", which is not in the file'],
    [
      "a follow loop",
      backup([{ name: "W", diagrams: [{ id: "x", doc: doc(), follows: { diagram: "y" } }, { id: "y", doc: doc(), follows: { diagram: "x" } }] }]),
      "diagram x follows itself through a loop",
    ],
    [
      "a synced snapshot of another diagram",
      backup([{ name: "W", diagrams: [{ id: "x", doc: doc(), snapshots: [{ id: "s", label: "s", doc: doc() }] }, { id: "y", doc: doc() }, { id: "z", doc: doc(), follows: { diagram: "y", synced: "s" } }] }]),
      'diagram z is synced to "s", which is not a snapshot of y',
    ],
    ["a nameless workspace", backup([{ diagrams: [] }]), "workspace 1's name is required"],
  ])("refuses %s", async (_, file, error) => {
    expect(await call.post("i-bad@example.com", "/api/workspaces/import", file)).toEqual({ status: 400, body: { error } });
  });

  it("refuses a file too big for one request instead of half-writing it", async () => {
    // Rows share statements, but every new workspace takes two of its own.
    const workspaces = Array.from({ length: 50 }, (_, i) => ({ name: `W${i}`, diagrams: [{ id: `d${i}`, doc: doc() }] }));
    const res = await call.post("i-big@example.com", "/api/workspaces/import", backup(workspaces));
    expect(res.body).toEqual({ error: "the file is too large to import in one request; import one workspace at a time" });
    expect(await env.DB.prepare("SELECT 1 FROM workspaces WHERE owner_email = 'i-big@example.com' AND name = 'W0'").first()).toBeNull();
  });

  it("imports large documents across several statements", async () => {
    const diagrams = Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, doc: doc(`d${i}`, { notes: "x".repeat(300_000) }) }));
    const res = await call.post("i-large@example.com", "/api/workspaces/import", backup([{ name: "Large", diagrams }]));
    expect(res.body.workspaces[0]).toMatchObject({ diagrams: 12 });
  });
});

describe("GET /api/workspaces/:id/export", () => {
  it("drops a follow whose lead is in another workspace, so import gets a standalone copy", async () => {
    const { body } = await call.post("e-cross@example.com", "/api/workspaces/import", twoWorkspaces());
    const exported = await call.get("e-cross@example.com", `/api/workspaces/${body.workspaces[1].id}/export`);
    expect(exported.body.workspaces[0]).toMatchObject({ name: "Personal", personal: true });
    expect(exported.body.workspaces[0].diagrams[0]).not.toHaveProperty("follows");
  });

  it("marks a workspace personal only for its owner", async () => {
    await call.post("e-mine@example.com", "/api/workspaces", { name: "x" });
    expect((await call.get("e-mine@example.com", "/api/workspaces/personal:e-mine@example.com/export")).body.workspaces[0].personal).toBe(true);
  });
});

/** A document whose stored text is exactly [bytes] long, its notes all quotes: escaped inside a JSON array, it doubles. */
const quotedDoc = (name: string, bytes: number) => {
  const base = JSON.stringify(doc(name, { notes: "" })).length;
  const spare = bytes - base;
  return doc(name, { notes: '"'.repeat(Math.floor(spare / 2)) + "a".repeat(spare % 2) });
};
const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** A diagram in [email]'s personal workspace with [snapshots] in its history, written straight to the database as the app would keep it. */
async function seedDiagram(email: string, name: string, document: unknown, snapshots: { label: string; doc: unknown }[]) {
  await call.get(email, "/api/me");
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO diagrams (id, workspace_id, owner_email, name, doc, summary, updated_at) VALUES (?, ?, ?, ?, ?, '', ?)")
    .bind(id, `personal:${email}`, email, name, JSON.stringify(document), now)
    .run();
  const insert = env.DB.prepare("INSERT INTO snapshots (id, diagram_id, label, author_email, doc, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < snapshots.length; i += 20) {
    await env.DB.batch(snapshots.slice(i, i + 20).map((s, j) => insert.bind(crypto.randomUUID(), id, s.label, email, JSON.stringify(s.doc), now - 1000 + i + j)));
  }
  return id;
}

describe("backup size boundaries", () => {
  const saved = { ...LIMITS };
  afterEach(() => Object.assign(LIMITS, saved));

  it("imports a document at the 1 MB limit, even one that doubles when escaped", async () => {
    const big = quotedDoc("big", MAX_DOC_BYTES);
    expect(size(big)).toBe(MAX_DOC_BYTES);
    const res = await call.post("b-doc@example.com", "/api/workspaces/import", backup([{ name: "Big", diagrams: [{ id: "big", doc: big, snapshots: [{ id: "s", label: "s", doc: big }] }] }]));
    expect(res.status).toBe(201);
    const [d] = (await call.get("b-doc@example.com", `/api/diagrams?workspace=${res.body.workspaces[0].id}`)).body;
    expect((await call.get("b-doc@example.com", `/api/diagrams/${d.id}`)).body.doc).toEqual(big);
    expect((await call.get("b-doc@example.com", `/api/diagrams/${d.id}/snapshots`)).body[0].doc).toEqual(big);
  });

  it("exports and restores the largest diagram the app keeps: a 1 MB document and a full history", async () => {
    const email = "b-full@example.com";
    const label = "l".repeat(MAX_NAME);
    const each = Math.floor(LIMITS.historyBytes / LIMITS.snapshotsPerDiagram);
    const snapshots = Array.from({ length: LIMITS.snapshotsPerDiagram }, (_, i) => ({ label, doc: quotedDoc(`s${i}`, each) }));
    await seedDiagram(email, "n".repeat(MAX_NAME), quotedDoc("top", MAX_DOC_BYTES), snapshots);

    const exported = await call.get(email, `/api/workspaces/personal:${email}/export`);
    expect(exported.status).toBe(200);
    expect(size(exported.body)).toBeLessThanOrEqual(LIMITS.backupBytes);
    const restored = await call.post(email, "/api/workspaces/import", { ...exported.body, workspaces: [{ ...exported.body.workspaces[0], personal: false, name: "Restored" }] });
    expect(restored.status).toBe(201);
    expect(restored.body.workspaces[0]).toMatchObject({ diagrams: 1, snapshots: LIMITS.snapshotsPerDiagram });
  });

  it("exports a workspace exactly at the backup limit and restores it, and refuses one byte more", async () => {
    const email = "b-edge@example.com";
    const one = quotedDoc("edge", 40_000);
    await seedDiagram(email, "edge", one, [{ label: "s", doc: one }]);
    const exported = await call.get(email, `/api/workspaces/personal:${email}/export`);
    const file = { ...exported.body, workspaces: [{ ...exported.body.workspaces[0], personal: false, name: "Edge" }] };
    const bytes = size(exported.body);

    LIMITS.backupBytes = bytes;
    expect((await call.get(email, `/api/workspaces/personal:${email}/export`)).status).toBe(200);
    expect(size(file)).toBeLessThanOrEqual(bytes);
    expect((await call.post(email, "/api/workspaces/import", file)).status).toBe(201);

    // The documents alone fit, so this is the built file being measured, not the first check.
    LIMITS.backupBytes = bytes - 1;
    const refused = await call.get(email, `/api/workspaces/personal:${email}/export`);
    expect(refused.status).toBe(413);
    expect(refused.body.error).toMatch(/^This workspace is too large to export in one file \(.+ MB; a backup holds at most .+\); move some diagrams/);
    expect((await call.post(email, "/api/workspaces/import", exported.body)).status).toBe(413);
  });

  it("refuses to export a history the import would refuse, instead of sending a file that can't be restored", async () => {
    const email = "b-legacy@example.com";
    await seedDiagram(email, "old", doc("old"), [
      { label: "a", doc: doc("a") },
      { label: "b", doc: doc("b") },
    ]);
    LIMITS.snapshotsPerDiagram = 1;
    const res = await call.get(email, `/api/workspaces/personal:${email}/export`);
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/^The history of "old" is full .+Make a copy of the diagram/);
  });
});
