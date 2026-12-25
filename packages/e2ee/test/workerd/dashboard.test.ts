/**
 * The dashboard side of E2EE on workerd (PR 8): the runtime's schema summary tells the Data Browser which tables are
 * `.e2ee()`, its data endpoints refuse to edit what is encrypted (an `_e2ee` that changes, an encrypted field in clear,
 * a blind index), and the `e2eeComponent` screen runs through the admin API: read-only, the server's own state, no key.
 * The Chromium side (badge, blocked editor, the screen rendered) is apps/dashboard/test/browser.
 */
import { SELF } from "cloudflare:test";
import { makeIdMicros } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { sealEnvelope } from "../../src/envelope-crypto.ts";
import { sealFileBytes } from "../../src/files.ts";
import { base64url } from "../../src/grants.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { call, sql, world } from "./world.ts";

const admin = async (path: string, body?: unknown) => {
  const r = await SELF.fetch(`http://localhost:8787/api/_ember/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer admin-secret", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: encodeJson(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, body: decodeJson(text) as any };
};

describe("dashboard over an E2EE app", () => {
  it("the schema summary marks .e2ee() tables; sealed documents cannot be edited from the dashboard", async () => {
    const w = await world();
    const schema = await admin("schema");
    const messages = schema.body.tables.find((t: { name: string }) => t.name === "messages");
    expect(messages.e2ee).toEqual({ mode: "required", scope: "org", fields: ["subject", "body", "note"], wkms: ["scope-aes-gcm"] });

    const keys = deriveScopeKeys(w.secret, "x25519", { orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 });
    const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
    const envelope = await sealEnvelope({ doc: { shard: w.shard, table: "messages", docId: id }, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "s", body: "b" } });
    await call("mutation", "msgs:insert", { id, _e2ee: envelope }, w.shard, w.anaA);
    const stored = (await admin(`data/list?shard=${encodeURIComponent(w.shard)}&table=messages&id=${id}`)).body.value.page[0];
    expect(stored._e2ee.scope).toBe(`org:${w.orgId}`);

    const other = await sealEnvelope({ doc: { shard: w.shard, table: "messages", docId: id }, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "x", body: "y" } });
    const refusals = [
      await admin("data/replace", { shard: w.shard, table: "messages", id, doc: { _e2ee: other } }),
      await admin("data/patch", { shard: w.shard, table: "messages", id, fields: { _e2ee: other } }),
      await admin("data/patch", { shard: w.shard, table: "messages", id, fields: { subject: "in clear" } }),
      await admin("data/insert", { shard: w.shard, table: "messages", doc: { _e2ee: envelope } }),
    ];
    for (const r of refusals) expect([r.status, r.body.error.code, r.body.error.message]).toEqual([403, "Forbidden", expect.stringMatching(/^e2ee: .*not editable from the dashboard/)]);
    // The same envelope back (what the editor sends when only clear fields change): accepted, nothing changed.
    expect((await admin("data/replace", { shard: w.shard, table: "messages", id, doc: { _e2ee: stored._e2ee } })).status).toBe(200);
    const after = (await sql<{ _e2ee: string }>(w.shard, `SELECT "_e2ee" FROM "messages" WHERE "_id" = ?`, id))[0]!;
    expect(decodeJson(after._e2ee)).toMatchObject({ scope: `org:${w.orgId}` });
  });

  it("a document with an encrypted body: its clear fields can be edited, with the reference as it is or left out; nothing else in its place", async () => {
    const w = await world();
    const [keys, id] = [deriveScopeKeys(w.secret, "x25519", { orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 }), makeIdMicros("pages", Date.now() * 1000, Math.random)];
    const { sealed, sha256, file } = await sealFileBytes(new TextEncoder().encode("<p>hello</p>"));
    const bodies = { body: base64url(file.fid) };
    const envelope = await sealEnvelope({ doc: { shard: w.shard, table: "pages", docId: id }, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { title: "t", body: { ...file, sha256 } }, bodies });
    await call("mutation", "pages:add", { id, _e2ee: envelope, body: sealed }, w.shard, w.anaA);
    const get = async () => (await admin(`data/list?shard=${encodeURIComponent(w.shard)}&table=pages&id=${id}`)).body.value.page[0];
    const { _id, _creationTime, ...doc } = await get();
    expect(doc.body).toEqual({ id: expect.stringMatching(/^_storage_/), size: sealed.length });
    const write = (op: string, x: Record<string, unknown>) => admin(`data/${op}`, { shard: w.shard, table: "pages", id, [op === "patch" ? "fields" : "doc"]: x }).then((r) => r.status);
    const { body, ...rest } = doc;
    expect([await write("replace", { ...doc, status: "a" }), await write("replace", { ...rest, status: "b" }), await write("patch", { status: "c", body }), await write("patch", { status: "d" })]).toEqual([200, 200, 200, 200]);
    for (const x of [null, "text", { ...body, size: 1 }, { ...body, id: "_storage_01J00000000000000000000001" }]) expect([await write("replace", { ...doc, body: x }), await write("patch", { body: x })]).toEqual([403, 403]);
    expect(await get()).toEqual({ _id, _creationTime, ...doc, status: "d" });
  });

  it("the e2eeComponent screen: read-only queries of the org shard, fingerprints only", async () => {
    const w = await world();
    const specs = (await admin("dashboards")).body.dashboards as Array<{ key: string; label: string; tabs: Array<{ id: string; blocks: Array<{ kind: string; id: string; query?: string; rowActions?: unknown[]; actions?: unknown[] }> }> }>;
    const spec = specs.find((d) => d.key === "e2ee")!;
    expect(spec.label).toBe("E2EE");
    expect(spec.tabs.map((t) => t.id)).toEqual(["chains", "scopes", "directory", "kt", "migrations"]);
    // Read-only but for the migration jobs' row actions (pause, cancel: the component's own, destructive) and the
    // blocked KT entities' "Unblock & retry" (#203: puts the entity back in the queue, a CAS on the hold shown).
    const jobsBlock = spec.tabs.find((t) => t.id === "migrations")!.blocks.find((b) => b.id === "jobs")!;
    const blockedBlock = spec.tabs.find((t) => t.id === "kt")!.blocks.find((b) => b.id === "blocked")!;
    expect(spec.tabs.flatMap((t) => t.blocks).filter((b) => b !== jobsBlock && b !== blockedBlock).every((b) => b.kind !== "actions" && !b.rowActions)).toBe(true);
    expect(blockedBlock.rowActions).toEqual([
      expect.objectContaining({ id: "unblock", fn: "@e2ee/dashboard:ktUnblock", fromRow: { logId: "logId", chain: "chain", entity: "entity", expectedChainGen: "chainGen", expectedSeq: "seq" }, destructive: true }),
    ]);
    expect(jobsBlock.rowActions).toEqual([
      expect.objectContaining({ id: "pause", fn: "@e2ee/dashboard:pauseMigration", fromRow: { name: "name" }, destructive: true }),
      expect.objectContaining({ id: "cancel", fn: "@e2ee/dashboard:cancelMigration", fromRow: { name: "name" }, destructive: true }),
    ]);
    const run = async (fn: string) => (await admin(`dashboards/query?dashboard=e2ee&fn=${encodeURIComponent(fn)}&shard=${encodeURIComponent(w.shard)}`)).body;
    const block = (tab: string, id: string) => spec.tabs.find((t) => t.id === tab)!.blocks.find((b) => b.id === id)!.query!;
    const overview = await run(block("chains", "overview"));
    expect(overview.value).toMatchObject({ orgs: 1, scopes: 1, members: 2 });
    const chains = await run(block("chains", "chains"));
    expect(chains.value[0]).toMatchObject({ orgId: w.orgId, chainGen: 1, seq: 5, enabled: true, suite: "classic", verificationMode: "tofu-alert", modules: "all", admins: 1 });
    expect(chains.value[0].head).toMatch(/^[0-9a-f]{16}$/);
    const scopes = await run(block("scopes", "scopes"));
    expect(scopes.value[0]).toMatchObject({ scope: `org:${w.orgId}`, epoch: 1, kem: "x25519" });
    expect(scopes.value[0].publicKey).toMatch(/^[0-9a-f]{16}$/);
    expect((await run(block("kt", "logs"))).value).toEqual([]);
    expect((await run(block("kt", "blocked"))).value).toEqual([]);
    expect((await run(block("migrations", "jobs"))).value).toEqual([]);
    // A job (as `ember e2ee migrate` records one): its progress columns, then paused and canceled from the screen.
    await call("mutation", "jobs:begin", { table: "messages" }, w.shard, w.anaA);
    const jobs = (await run(block("migrations", "jobs"))).value;
    expect(jobs).toEqual([expect.objectContaining({ name: "messages:rekey", kind: "rekey", table: "messages", side: "client", state: "running", processed: 0, changed: 0, conflicts: 0, pass: 1, lastError: null })]);
    expect(Object.keys(jobs[0]).sort()).toEqual(["_id", "changed", "conflicts", "createdAt", "kind", "lastError", "name", "orgId", "pass", "processed", "side", "state", "table", "updatedAt"]);
    const write = (fn: string, args: unknown, destructive?: boolean) => admin("dashboards/run", { dashboard: "e2ee", fn, args, shard: w.shard, ...(destructive ? { destructive } : {}) });
    // Destructive: the caller must have seen it as such (the dashboard's typed confirmation), else refused.
    expect((await write("@e2ee/dashboard:pauseMigration", { name: "messages:rekey" })).status).toBe(409);
    expect((await write("@e2ee/dashboard:pauseMigration", { name: "messages:rekey" }, true)).body).toMatchObject({ ok: true, value: true });
    expect((await call("query", "jobs:status", { name: "messages:rekey" }, w.shard, w.anaA)).state).toBe("paused");
    expect((await write("@e2ee/dashboard:pauseMigration", { name: "messages:rekey" }, true)).body).toMatchObject({ ok: true, value: false });
    expect((await write("@e2ee/dashboard:cancelMigration", { name: "messages:rekey" }, true)).body).toMatchObject({ ok: true, value: true });
    expect((await call("query", "jobs:status", { name: "messages:rekey" }, w.shard, w.anaA)).state).toBe("canceled");
    // The component's other job functions are not the screen's: refused even as an admin.
    expect((await write("@e2ee/migrations:resume", { name: "messages:rekey" }, true)).status).toBe(403);
    // A function the spec does not name is refused, even one of the same component.
    const other = await admin(`dashboards/query?dashboard=e2ee&fn=${encodeURIComponent("@e2ee/org:state")}&shard=${encodeURIComponent(w.shard)}`);
    expect(other.status).toBe(403);
  });
});
