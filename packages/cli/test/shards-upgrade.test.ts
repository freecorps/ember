// `ember shards upgrade` (docs/design/key-format-4.md §6): what it says before it asks, what it sends to which shard, and when it is done.
import { describe, expect, it } from "vitest";
import { upgradeCommand, type UpgradeAnswer, type UpgradeOptions, type UpgradeReport, type UpgradeTable } from "../src/shards-upgrade.ts";

const old = (table = "docs"): UpgradeTable => ({ table, format: 3, state: "ready", rows: 1000, bytes: 4096 * 1024, after: 1024 * 1024, writes: 4000 });

/** Shards that take `turns` more answers to end what they are asked. */
function worker(shards: Record<string, { tables?: UpgradeTable[]; turns?: number; fails?: string; error?: [number, string] }>, o: { status?: number } = {}) {
  const sent: string[] = [];
  const state = new Map(Object.entries(shards).map(([k, s]) => [k, { left: 0, tables: s.tables ?? [old()], ...s }]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    expect([new URL(String(input)).pathname, (init?.headers as Record<string, string>).authorization]).toEqual(["/api/_ember/storage/upgrade", "Bearer adm"]);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    const { shard, action, tables } = JSON.parse(String(init!.body)) as { shard: string; action: string; tables?: string[] };
    sent.push(`${action} ${shard}${tables ? ` ${tables.join()}` : ""}`);
    if (o.status) return json({ ok: false, error: { code: "no", message: "no" } }, o.status);
    const s = state.get(shard)!;
    if (s.error) return json({ ok: false, error: { code: "MigrationRefused", message: s.error[1] } }, s.error[0]);
    const to = (x: Partial<UpgradeTable>) => (s.tables = s.tables.map(({ table, format }) => ({ table, format, state: "copy", ...x })));
    if (action === "start" && s.tables.some((t) => t.state === "ready" || t.state === "failed")) to({ state: "queued" }), (s.left = s.turns ?? 1);
    else if (action !== "start" && s.left && !--s.left) to(s.fails ? { state: "failed", note: s.fails } : { format: 4, state: "current" });
    const value: UpgradeAnswer = { databaseSize: 8192 * 1024, working: s.left > 0, tables: s.tables };
    return json({ ok: true, value });
  }) as typeof fetch;
  return { sent, target: { url: "https://w.example", adminToken: "adm", fetch: fetchImpl }, catalog: async () => Object.keys(shards).filter((s) => s !== "global:main") };
}

const run = async (w: ReturnType<typeof worker>, o: Partial<UpgradeOptions> = {}) => {
  const lines: string[] = [];
  let at = 0;
  const ok = await upgradeCommand({ target: w.target, catalog: w.catalog, sleep: async (ms) => void (at += ms), now: () => at, log: (l) => lines.push(l), ...o });
  return { ok, out: lines.join("\n") };
};

describe("ember shards upgrade", () => {
  it("says what it saves and what it writes, asks, starts the shard once, and waits until it is done", async () => {
    const w = worker({ "org:a": { turns: 3 } });
    let asked = "";
    const { ok, out } = await run(w, { shard: "org:a", confirm: async (q) => ((asked = q), expect(w.sent).toEqual(["plan org:a"]), true) });
    expect(asked).toBe("Upgrade org:a?");
    expect(out).toMatch(/docs +1 +1,000 +4\.0 MiB +1\.0 MiB +4,000/);
    expect(out).toContain("about 4.0 MiB -> 1.0 MiB of 8.0 MiB stored, for 4,000 rows written");
    expect(out).toContain("not opened by an Ember older than key format 4");
    expect(out).toContain("1 shard done, 8.0 MiB stored");
    expect([ok, w.sent]).toEqual([true, ["plan org:a", "start org:a", "plan org:a", "plan org:a", "plan org:a"]]);
  });

  it("sends nothing but the question without a yes, with --dry-run, or when there is nothing to upgrade", async () => {
    const w = worker({ "org:a": {}, "org:b": {}, "team:c": {} });
    expect(await run(w, { shard: "org:a", confirm: async () => false })).toMatchObject({ ok: false, out: expect.stringContaining("cancelled") });
    expect(await run(w, { kind: "org", dryRun: true, tables: ["docs"] })).toMatchObject({ ok: true, out: expect.stringContaining("2 shards: about 8.0 MiB -> 2.0 MiB") });
    expect(w.sent).toEqual(["plan org:a", "plan org:a docs", "plan org:b docs"]);
    const done = worker({ "org:a": { tables: [{ table: "docs", format: 4, state: "current" }, { table: "copies", format: "classic", state: "skipped", note: "classic storage" }] } });
    const r = await run(done, { shard: "org:a", confirm: async () => expect.unreachable() });
    expect(r).toEqual({ ok: true, out: "1 shard: nothing to upgrade\nstay as they are, in classic storage, as they are copies or too large to convert: copies" });
  });

  it("takes every shard, global:main too, and tells which ones are not done and why", async () => {
    const w = worker({ "global:main": {}, "org:a": { turns: 2 }, "org:b": { fails: "the copy needs about 6000 MB" }, "org:c": { error: [409, "its data does not fit the schema"] } });
    const { ok, out } = await run(w, { kind: null, yes: true, json: true });
    const r = JSON.parse(out) as UpgradeReport;
    expect([ok, r.shards, r.failed]).toEqual([false, 3, [{ shard: "org:b", error: "docs: the copy needs about 6000 MB" }, { shard: "org:c", error: expect.stringContaining("its data does not fit the schema") }]]);
    // The one that failed is not started again, and the one that refuses is not asked again.
    expect(w.sent.filter((x) => x.startsWith("start"))).toEqual(["start global:main", "start org:a", "start org:b", "start org:c"]);
    expect(w.sent.filter((x) => x.endsWith("org:c"))).toHaveLength(1);
  });

  it("leaves shards that take longer than it waits at work, and says so", async () => {
    const { ok, out } = await run(worker({ "org:a": { turns: 1e9 } }), { shard: "org:a", yes: true });
    expect([ok, out]).toEqual([false, expect.stringMatching(/org:a: still at work \(docs: queued\)|The shards still at work go on by themselves/)]);
  });

  it("does not take a refused plan, as of a table that is none, for nothing to do", async () => {
    const w = worker({ "org:a": { error: [400, 'The shard has no table "dosc"'] } });
    const { ok, out } = await run(w, { shard: "org:a", tables: ["dosc"], confirm: async () => expect.unreachable() });
    expect([ok, out]).toEqual([false, expect.stringContaining('The shard has no table "dosc"')]);
  });

  it("stops an upgrade", async () => {
    const w = worker({ "org:a": {} });
    expect(await run(w, { shard: "org:a", stop: true })).toMatchObject({ ok: true, out: expect.stringContaining("no upgrade goes on") });
    expect(w.sent).toEqual(["stop org:a"]);
  });

  it("does not make a shard that is not there, and refuses what no shard could answer", async () => {
    const w = worker({ "org:a": {} });
    await expect(run(w, { shard: "org:typo", yes: true })).rejects.toThrow("org:typo is not in the shard catalog");
    await expect(run(w, { shard: "org:a", json: true })).rejects.toThrow(/--json needs --yes or --dry-run/);
    expect(w.sent).toEqual([]);
    await expect(run(worker({ "org:a": {} }, { status: 404 }), { kind: "org", yes: true })).rejects.toThrow(/admin API level 49/);
    await expect(run(worker({ "org:a": {} }, { status: 401 }), { kind: null, yes: true })).rejects.toThrow(/no/);
  });
});
