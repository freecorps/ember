// `ember shards accept` (#493): what it tells the operator before it asks, what it sends, and what it refuses.
import { describe, expect, it } from "vitest";
import { acceptCommand, type AcceptOptions } from "../src/shards-accept.ts";
import { formatShardReport, inspectShard } from "../src/shards.ts";

const AT = Date.parse("2026-12-22T10:00:00Z");
const bm = (n: number) => `00000000-0000000${n}-00005119-${"ab".repeat(16)}`;
const STOP = { code: "PartialWrite", message: "A transaction of this shard was saved halfway" };

function worker(o: { stop?: { code: string; message: string } | null; old?: boolean; never?: boolean; silent?: boolean; killed?: boolean; refused?: { code: string; message: string } } = {}) {
  const sent: Array<{ path: string; body: unknown; env: string | undefined }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer adm");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (init?.method === "POST") sent.push({ path: url.pathname, body: JSON.parse(String(init.body)), env: headers["x-ember-env"] });
    if (url.pathname === "/api/_ember/status") return json({ ok: true, shards: [{ shard: "org:acme", expectedVersion: "v", schemaVersion: "v", ready: false, staged: [], version: 4, databaseSize: 9, migrationError: o.stop === undefined ? STOP : o.stop, accepted: o.never ? [] : [{ at: AT, by: "ada", undo: null }] }], restores: [] });
    if (url.pathname === "/api/_ember/bookmarks") return json({ ok: true, bookmarks: [{ id: 1, at: AT - 7_200_000, bookmark: bm(1), reason: "deploy:a" }, { id: 2, at: AT - 3_600_000, bookmark: bm(2), reason: "hourly" }, { id: 3, at: AT, bookmark: "", reason: "deploy-missed:b" }] });
    if (init?.method === "POST" && o.silent) return new Promise<Response>(() => undefined);
    if (init?.method === "POST" && o.killed) return json({ ok: false, error: { code: "accept_unconfirmed", message: "org:acme was stopped while it accepted the data (exceeded its memory limit)" } }, 500);
    if (url.pathname === "/api/_ember/partial-write/accept" && !o.old) return json({ ok: true, shard: "org:acme", accepted: { at: AT, by: "ada", undo: bm(9) }, staged: [{ table: "docs", index: "rooms", kind: "aggregate" }], refcounts: 3, refused: o.refused ?? null });
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { sent, t: { url: "https://w.example", adminToken: "adm", fetch: fetchImpl, headers: { "x-ember-env": "prod" } } };
}
const run = async (w: ReturnType<typeof worker>, o: Partial<AcceptOptions> = {}) => {
  const lines: string[] = [];
  const r = await acceptCommand(w.t, { shard: "org:acme", by: "ada", log: (l) => lines.push(l), ...o });
  return { r, out: lines.join("\n") };
};

describe("ember shards accept", () => {
  it("says what stays, what is built again and the other way out; then asks; then accepts under the name given", async () => {
    const w = worker();
    let asked = "";
    const { r, out } = await run(w, { confirm: async (q) => ((asked = q), expect(w.sent).toEqual([]), true) });
    expect(asked).toBe("Accept the data of org:acme, as ada?");
    expect(out).toContain("Documents, jobs and files stay as they are");
    expect(out).toContain(`ember restore --shard org:acme --to ${bm(2)} (hourly, 2026-12-22T09:00:00Z)`);
    expect(out).toContain("accepted org:acme (by ada, 2026-12-22T10:00:00Z)");
    expect(out).toContain("building again: docs.rooms");
    // Not as a command: that restore ends in `restore_still_ahead`.
    expect(out).toContain(`the stopped shard is bookmark ${bm(9)} (restored to it, the shard is stopped again)`);
    expect(out).not.toContain(`--to ${bm(9)}`);
    expect(w.sent).toEqual([{ path: "/api/_ember/partial-write/accept", body: { shard: "org:acme", by: "ada" }, env: "prod" }]);
    expect(r?.refused).toBeNull();
  });

  it("changes nothing without a yes, without a name, or on a shard stopped by something else or by nothing", async () => {
    const w = worker();
    expect((await run(w, { confirm: async () => false })).r).toBeNull();
    await expect(run(w, { by: " " })).rejects.toThrow(/needs --by <name>/);
    await expect(run(w, { json: true })).rejects.toThrow(/--json needs --yes/);
    const other = worker({ stop: { code: "RuntimeSchemaTooNew", message: "newer" } });
    await expect(run(other, { yes: true })).rejects.toThrow("org:acme is not stopped by a half-saved transaction but by RuntimeSchemaTooNew: newer; nothing was changed");
    const healthy = worker({ stop: null, never: true });
    await expect(run(healthy, { yes: true })).rejects.toThrow("org:acme is not stopped by a half-saved transaction; nothing was changed");
    expect([w.sent, other.sent, healthy.sent]).toEqual([[], [], []]);
  });

  it("a runtime without the endpoint, and a shard that still refuses work afterwards, are said", async () => {
    await expect(run(worker({ old: true }), { yes: true })).rejects.toThrow(/the deployed runtime cannot accept/);
    const { out, r } = await run(worker({ refused: { code: "MigrationRefused", message: "docs: no" } }), { yes: true });
    expect(out).toContain("the shard still refuses work: MigrationRefused: docs: no");
    expect(r?.refused?.code).toBe("MigrationRefused");
  });

  it("no answer, or an object killed meanwhile: says that it may have finished, how to find out, and what is left", async () => {
    const w = worker({ silent: true });
    await expect(acceptCommand({ ...w.t, timeoutMs: 20 }, { shard: "org:acme", by: "ada", yes: true, log: () => undefined })).rejects.toThrow(/no answer within 0.02 s[^]*may have finished[^]*Run the same command again[^]*ember restore --shard org:acme --list/);
    await expect(run(worker({ killed: true }), { yes: true })).rejects.toThrow(/exceeded its memory limit[^]*may have finished[^]*ember restore --shard org:acme --list/);
  });

  it("run again after it finished, it reports the acceptance the shard keeps", async () => {
    const w = worker({ stop: null });
    const { r, out } = await run(w, { yes: true });
    expect(out).toBe("org:acme is not stopped: its half-saved data was accepted already (by ada, 2026-12-22T10:00:00Z); nothing was changed now");
    expect(r).toMatchObject({ already: true, accepted: { by: "ada" }, refused: null });
    expect(JSON.parse((await run(w, { yes: true, json: true })).out)).toMatchObject({ already: true, accepted: { by: "ada" } });
    expect(w.sent).toEqual([]);
  });

  it("a shard that could not start with the accepted data is said to be stopped again, with the restore that is left", async () => {
    const { out } = await run(worker({ refused: { code: "PartialWrite", message: "accepted, and the shard could not start with it (Error: no such table: x)" } }), { yes: true });
    expect(out).toContain("the shard stopped again: accepted, and the shard could not start with it (Error: no such table: x)");
    expect(out).toContain("ember restore --shard org:acme --list");
  });

  it("--json prints the answer alone", async () => {
    const { out } = await run(worker(), { yes: true, json: true });
    expect(JSON.parse(out)).toMatchObject({ shard: "org:acme", refcounts: 3 });
  });

  it("shards inspect names both ways out of a stopped shard, and past acceptances", async () => {
    const out = formatShardReport(await inspectShard(worker().t, "org:acme"));
    expect(out).toContain("ember restore --shard org:acme --list, or ember shards accept org:acme --by <name>");
    expect(out).toContain("accepted    a half-saved transaction, 2026-12-22 10:00:00, by ada");
  });
});
