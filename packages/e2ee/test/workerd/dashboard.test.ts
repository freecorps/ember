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
import { deriveScopeKeys } from "../../src/keys.ts";
import { call, sql, world } from "./world.ts";

const admin = async (path: string, body?: unknown) => {
  const r = await SELF.fetch(`http://localhost:8787/api/_ember/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer admin-secret", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: encodeJson(body) } : {}),
  });
  return { status: r.status, text: await r.clone().text(), body: decodeJson(await r.text()) as any };
};

describe("dashboard over an E2EE app", () => {
  it("the schema summary marks .e2ee() tables; sealed documents cannot be edited from the dashboard", async () => {
    const w = await world();
    const schema = await admin("schema");
    const messages = schema.body.tables.find((t: { name: string }) => t.name === "messages");
    expect(messages.e2ee).toEqual({ mode: "required", scope: "org", fields: ["subject", "body"], wkms: ["scope-aes-gcm"] });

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

  it("the e2eeComponent screen: read-only queries of the org shard, fingerprints only", async () => {
    const w = await world();
    const specs = (await admin("dashboards")).body.dashboards as Array<{ key: string; label: string; tabs: Array<{ id: string; blocks: Array<{ kind: string; id: string; query?: string; rowActions?: unknown[]; actions?: unknown[] }> }> }>;
    const spec = specs.find((d) => d.key === "e2ee")!;
    expect(spec.label).toBe("E2EE");
    expect(spec.tabs.map((t) => t.id)).toEqual(["chains", "scopes", "directory", "kt", "migrations"]);
    // Read-only: no actions, no row actions (PR 7's migration actions plug in through `e2eeDashboardSpec`).
    expect(spec.tabs.flatMap((t) => t.blocks).every((b) => b.kind !== "actions" && !b.rowActions)).toBe(true);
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
    expect((await run(block("migrations", "jobs"))).value).toEqual([]);
    // A function the spec does not name is refused, even one of the same component.
    const other = await admin(`dashboards/query?dashboard=e2ee&fn=${encodeURIComponent("@e2ee/org:state")}&shard=${encodeURIComponent(w.shard)}`);
    expect(other.status).toBe(403);
  });
});
