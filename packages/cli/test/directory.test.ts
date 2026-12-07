// `ember shards directory status` (read-only, `unknown` retried) and `prune --quarantined` (#218 slice 2): the
// admin endpoints faked as the runtime answers them, the account registry's `audit_log` on the fake D1.
import { describe, expect, it } from "vitest";
import { directoryStatus, formatDirectoryStatus, pruneQuarantined, type MigrationStatus, type QuarantineReport } from "../src/directory.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const GLOBAL: MigrationStatus = { layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, legacy: "global", legacyFrozenAt: null, globalMain: { legacy: "global", legacyFrozenAt: null }, copy: { cursor: 0, maxRowid: 0, batchEnd: null }, quarantined: 0 };
const BUCKETS: MigrationStatus = { ...GLOBAL, layout: "buckets", n: 32, incarnation: "inc", root: "decided", dirDoId: "d", legacy: "copied", legacyFrozenAt: 1_790_000_000_000, globalMain: { legacy: "copied", legacyFrozenAt: 1_790_000_000_000 }, copy: { cursor: 10, maxRowid: 10, batchEnd: null }, quarantined: 2 };

function fakeWorker(o: { status?: MigrationStatus[]; quarantine?: QuarantineReport; noEndpoint?: boolean; failPost?: boolean } = {}) {
  const seen: string[] = [];
  const statuses = [...(o.status ?? [GLOBAL])];
  let q: QuarantineReport = o.quarantine ?? { entries: [], drops: [], dropped: [] };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (o.noEndpoint) return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
    if (url.pathname === "/api/_ember/shards/migration") return json({ ok: true, ...(statuses.length > 1 ? statuses.shift()! : statuses[0]!) });
    if (url.pathname === "/api/_ember/shards/quarantine") {
      if (init?.method !== "POST") return json({ ok: true, ...q });
      if (o.failPost) return json({ ok: false, error: { code: "Unavailable", message: "global:main is down" } }, 503);
      const body = JSON.parse(String(init.body)) as { drop: string[] | "all"; caller: string };
      const dropped = q.entries.map((e) => e.shard).filter((s) => body.drop === "all" || body.drop.includes(s));
      q = { entries: q.entries.filter((e) => !dropped.includes(e.shard)), drops: [...q.drops, ...dropped.map((shard) => ({ shard, at: 1, reason: "pruned", caller: body.caller }))], dropped };
      return json({ ok: true, ...q });
    }
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { target: { url: "https://app.example", adminToken: "adm", fetch: fetchImpl }, seen };
}

const QUARANTINE: QuarantineReport = {
  entries: [
    { shard: "nocolon", rowId: 3, registeredAt: 1, at: 2 },
    { shard: "bad name:x", rowId: 7, registeredAt: 1, at: 2 },
  ],
  drops: [],
  dropped: [],
};

async function registry() {
  const cf = fakeAccount();
  const reg = await D1Registry.open(cf.client, "ember-registry");
  const audit = { exec: (sql: string, ...p: unknown[]) => reg.exec(sql, ...p), actor: "ops@example.com", project: "chat", env: "prod" };
  const rows = () => reg.exec("SELECT actor, via, role, project, env, shard, action, target, args, outcome, status, error, at, finished_at FROM audit_log ORDER BY id");
  return { audit, rows };
}

describe("ember shards directory status", () => {
  it("a global environment: layout global, read-only (one GET)", async () => {
    const w = fakeWorker();
    const s = await directoryStatus(w.target);
    expect(s).toEqual(GLOBAL);
    expect(w.seen).toEqual(["GET /api/_ember/shards/migration"]);
    expect(formatDirectoryStatus(s)).toMatch(/^layout\s+global\nlegacy\s+global\nroot\s+none\nquarantine\s+0$/);
  });

  it("a runtime without the endpoint reads as global", async () => {
    const w = fakeWorker({ noEndpoint: true });
    expect(await directoryStatus(w.target)).toBeNull();
    expect(formatDirectoryStatus(null)).toMatch(/global/);
  });

  it("an unknown root is asked again (0.5, 2, 5 s) before it is reported", async () => {
    const unknown = { ...BUCKETS, root: "unknown" as const, legacy: "unknown", legacyFrozenAt: "unknown" as const, note: "the directory root could not be read" };
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    expect(await directoryStatus(fakeWorker({ status: [unknown, unknown, BUCKETS] }).target, { sleep })).toEqual(BUCKETS);
    expect(waits).toEqual([500, 2000]);
    waits.length = 0;
    expect(await directoryStatus(fakeWorker({ status: [unknown] }).target, { sleep })).toMatchObject({ root: "unknown" });
    expect(waits).toEqual([500, 2000, 5000]);
    expect(formatDirectoryStatus(unknown)).toMatch(/frozen\s+unknown[\s\S]*note\s+the directory root could not be read/);
  });

  it("buckets: the freeze, the copy and the quarantine", async () => {
    const text = formatDirectoryStatus(BUCKETS, QUARANTINE);
    expect(text).toMatch(/layout\s+buckets \(n = 32, incarnation inc\)/);
    expect(text).toMatch(/frozen\s+legacy frozen at 2026-\S+: an out-of-CLI rollback misses registrations after it/);
    expect(text).toMatch(/copy\s+10 \/ 10 legacy rows/);
    expect(text).toMatch(/QUARANTINED[\s\S]*"nocolon"[\s\S]*"bad name:x"/);
  });
});

describe("ember shards directory prune --quarantined", () => {
  it("records the drop in audit_log (started, then ok) and drops only what the quarantine holds", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE });
    const { audit, rows } = await registry();
    const r = await pruneQuarantined(w.target, ["nocolon", "never-held"], audit);
    expect(r).toMatchObject({ dropped: ["nocolon"], missing: ["never-held"] });
    expect(w.seen).toEqual(["GET /api/_ember/shards/quarantine", "POST /api/_ember/shards/quarantine"]);
    const [row] = await rows();
    expect(row).toMatchObject({ actor: "ops@example.com", via: "cli", role: "cli", project: "chat", env: "prod", shard: "global:main", action: "shards.quarantine.prune", target: "1 quarantined row", args: JSON.stringify({ drop: ["nocolon"] }), outcome: "ok", status: 200, error: null });
    expect(Number(row!.finished_at)).toBeGreaterThanOrEqual(Number(row!.at));
    expect(Number(row!.at)).toBeGreaterThan(1_700_000_000_000); // D1's clock, in ms
    const all = await pruneQuarantined(w.target, "all", audit);
    expect(all.dropped).toEqual(["bad name:x"]);
    expect((await rows()).map((x) => x.args)).toEqual([JSON.stringify({ drop: ["nocolon"] }), JSON.stringify({ drop: "all" })]);
  });

  it("nothing to drop (a global environment has no quarantine): no POST, no audit row", async () => {
    const w = fakeWorker();
    const { audit, rows } = await registry();
    expect(await pruneQuarantined(w.target, "all", audit)).toEqual({ dropped: [], missing: [], auditId: null });
    expect(await pruneQuarantined(w.target, ["x:y"], audit)).toEqual({ dropped: [], missing: ["x:y"], auditId: null });
    expect(w.seen).toEqual(["GET /api/_ember/shards/quarantine", "GET /api/_ember/shards/quarantine"]);
    expect(await rows()).toEqual([]);
  });

  it("a failed drop closes its audit row with the error", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE, failPost: true });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/global:main is down/);
    expect(await rows()).toEqual([expect.objectContaining({ outcome: "error", status: 503, error: expect.stringMatching(/Unavailable/) })]);
  });

  it("an audit insert that fails sends nothing", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE });
    const audit = { exec: async () => Promise.reject(new Error("D1 is down")), actor: "cli", project: "chat", env: "prod" };
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/D1 is down/);
    expect(w.seen).toEqual(["GET /api/_ember/shards/quarantine"]);
  });
});
