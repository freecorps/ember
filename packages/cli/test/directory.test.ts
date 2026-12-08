// `ember shards directory status` (read-only, `unknown` retried) and `prune --quarantined` (#218 slice 2): the
// admin endpoints faked as the runtime answers them, the account registry's `audit_log` on the fake D1.
import { describe, expect, it } from "vitest";
import { directoryStatus, DROP_CHUNK, formatDirectoryStatus, PREDATES, pruneQuarantined, type MigrationStatus, type QuarantineReport } from "../src/directory.ts";
import { main } from "../src/main.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const GLOBAL: MigrationStatus = { layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, legacy: "global", legacyFrozenAt: null, globalMain: { legacy: "global", legacyFrozenAt: null }, copy: { cursor: 0, maxRowid: 0, batchEnd: null }, quarantined: 0 };
const BUCKETS: MigrationStatus = { ...GLOBAL, layout: "buckets", n: 32, incarnation: "inc", root: "decided", dirDoId: "d", legacy: "copied", legacyFrozenAt: 1_790_000_000_000, globalMain: { legacy: "copied", legacyFrozenAt: 1_790_000_000_000 }, copy: { cursor: 10, maxRowid: 10, batchEnd: null }, quarantined: 2 };

function fakeWorker(o: { status?: MigrationStatus[]; quarantine?: QuarantineReport; noEndpoint?: boolean; failPost?: 400 | 503; losePost?: number; page?: number } = {}) {
  const seen: string[] = [];
  const posts: Array<{ drop: string[] | "all"; caller: string }> = [];
  const statuses = [...(o.status ?? [GLOBAL])];
  let q: QuarantineReport = o.quarantine ?? { entries: [], drops: [], dropped: [] };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (o.noEndpoint) return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
    if (url.pathname === "/api/_ember/shards/migration") return json({ ok: true, ...(statuses.length > 1 ? statuses.shift()! : statuses[0]!) });
    if (url.pathname === "/api/_ember/shards/quarantine") {
      if (init?.method !== "POST") {
        // Paged by row id as the runtime pages it (`after`, `next`), `o.page` entries per page.
        const after = Number(url.searchParams.get("after") ?? -1);
        const rest = q.entries.filter((e) => e.rowId > after);
        const page = rest.slice(0, o.page ?? 1000);
        return json({ ok: true, entries: page, drops: q.drops, next: rest.length > page.length ? page.at(-1)!.rowId : null, dropped: [] });
      }
      // 400: the runtime's refusal before `dirQuarantine` (a malformed body); 503: a failure that may follow the drop.
      if (o.failPost === 400) return json({ ok: false, error: { code: "bad_request", message: "body must be { drop: [...] }" } }, 400);
      if (o.failPost === 503) return json({ ok: false, error: { code: "Unavailable", message: "global:main is down" } }, 503);
      const body = JSON.parse(String(init.body)) as { drop: string[] | "all"; caller: string };
      posts.push(body);
      const dropped = q.entries.map((e) => e.shard).filter((s) => body.drop === "all" || body.drop.includes(s));
      q = { entries: q.entries.filter((e) => !dropped.includes(e.shard)), drops: [...q.drops, ...dropped.map((shard) => ({ shard, at: 1, reason: "pruned", caller: body.caller }))], dropped };
      // The drop applied, and its answer lost on the way back (from the `losePost`-th POST on).
      if (o.losePost !== undefined && posts.length >= o.losePost) throw new TypeError("Network connection lost.");
      return json({ ok: true, ...q });
    }
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { target: { url: "https://app.example", adminToken: "adm", fetch: fetchImpl }, seen, posts, quarantine: () => q };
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
    // `all` is sent as the names the listing showed (a row quarantined after it is not dropped unrecorded).
    expect(w.posts.map((p) => p.drop)).toEqual([["nocolon"], ["bad name:x"]]);
    expect((await rows()).map((x) => x.args)).toEqual([JSON.stringify({ drop: ["nocolon"] }), JSON.stringify({ drop: ["bad name:x"], all: true })]);
  });

  it("pages the listing, sends the names in chunks, and stores args as bounded valid JSON (summarizeArgs)", async () => {
    const many: QuarantineReport = { entries: Array.from({ length: 2500 }, (_, i) => ({ shard: `bad ${"x".repeat(150)} ${i}`, rowId: i + 1, registeredAt: 1, at: 2 })), drops: [], dropped: [] };
    const w = fakeWorker({ quarantine: many, page: 1000 });
    const { audit, rows } = await registry();
    const r = await pruneQuarantined(w.target, "all", audit);
    expect(r.dropped).toHaveLength(2500);
    expect(w.seen.filter((x) => x.startsWith("GET"))).toEqual(["GET /api/_ember/shards/quarantine", "GET /api/_ember/shards/quarantine?after=1000", "GET /api/_ember/shards/quarantine?after=2000"]);
    expect(w.posts.map((p) => (p.drop as string[]).length)).toEqual([DROP_CHUNK, DROP_CHUNK, 500]);
    const [row] = await rows();
    const args = JSON.parse(String(row!.args)) as { drop: string[]; all: boolean };
    expect(args.all).toBe(true);
    expect(args.drop).toHaveLength(11); // 10 names and "… 2490 more"
    expect(args.drop[10]).toBe("… 2490 more");
    expect(args.drop[0]).toMatch(/… \(\d+ chars\)$/);
    expect(row).toMatchObject({ target: "2500 quarantined rows", outcome: "ok" });
  });

  it("a close that fails after the drop happened leaves the row started and warns; it never records error", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE });
    const { audit, rows } = await registry();
    const flaky = { ...audit, exec: (sql: string, ...p: unknown[]) => (sql.startsWith("UPDATE") ? Promise.reject(new Error("D1 blip")) : audit.exec(sql, ...p)) };
    const r = await pruneQuarantined(w.target, ["nocolon"], flaky);
    expect(r).toMatchObject({ dropped: ["nocolon"], missing: [], auditWarning: expect.stringMatching(/the drop happened, but closing audit_log #\d+ failed \(D1 blip\)/) });
    expect(w.quarantine().entries.map((e) => e.shard)).toEqual(["bad name:x"]);
    expect(await rows()).toEqual([expect.objectContaining({ outcome: "started", error: null, finished_at: null })]);
  });

  it("a drop whose answer was lost closes the row `unknown`, naming that batch, never `error` (CodeRabbit r4832167699)", async () => {
    const many: QuarantineReport = { entries: Array.from({ length: DROP_CHUNK + 2 }, (_, i) => ({ shard: `lost ${i}`, rowId: i + 1, registeredAt: 1, at: 2 })), drops: [], dropped: [] };
    const w = fakeWorker({ quarantine: many, losePost: 2 });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/Network connection lost/);
    // The second batch was applied, but its answer never came: the row says so, with the first batch's count.
    expect(w.quarantine().entries).toEqual([]);
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "unknown", status: 0 });
    expect(String(row!.error)).toMatch(/^batch 2 of 2 \(2 rows\) may have been dropped: its answer was lost or failed, so whether it was is unknown; 1000 rows confirmed dropped before it; `ember shards directory status --quarantine` shows what remains; .*Network connection lost.*; names: \["lost \d+","lost \d+"\]$/);
  });

  it("a refusal the runtime makes before any drop (400) closes the row `error` (the batch was not applied; CodeRabbit r4833492307)", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE, failPost: 400 });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/body must be/);
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "error", status: 400 });
    expect(String(row!.error)).toMatch(/^batch 1 of 1 \(2 rows\) was refused before any drop; 0 rows confirmed dropped before it; /);
  });

  it("a 5xx after the send (the runtime's or a gateway's) closes the row `unknown`, never `error`: the drop may have happened (CodeRabbit r4833492307)", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE, failPost: 503 });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/global:main is down/);
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: "unknown", status: 503 });
    expect(String(row!.error)).toMatch(/^batch 1 of 1 \(2 rows\) may have been dropped: .*global:main is down.*; names: /);
  });

  it("the thrown error carries the audit row's context, with the original error as its cause (#310)", async () => {
    const lost = fakeWorker({ quarantine: QUARANTINE, failPost: 503 });
    const { audit, rows } = await registry();
    const e = (await pruneQuarantined(lost.target, "all", audit).then(() => null, (x: unknown) => x)) as Error & { cause?: unknown };
    expect(await rows()).toEqual([expect.objectContaining({ outcome: "unknown", status: 503 })]);
    expect(e.message).toMatch(/^ember shards directory prune: batch 1 of 1 \(2 rows\) may have been dropped: .*; 0 rows confirmed dropped before it; `ember shards directory status --quarantine` shows what remains; .*global:main is down/);
    expect(e.message).toMatch(/ \(audit_log #\d+\)$/);
    // The thrown text is the audit row's own, bounded the same way (the row adds only the name preview).
    const [row] = await rows();
    expect(String(row!.error).startsWith(e.message.replace(/^ember shards directory prune: /, "").replace(/ \(audit_log #\d+\)$/, ""))).toBe(true);
    expect(e.cause).toBeInstanceOf(Error);
    expect((e.cause as { status?: number }).status).toBe(503);
    expect(String((e.cause as Error).message)).toMatch(/global:main is down/);
    const refused = fakeWorker({ quarantine: QUARANTINE, failPost: 400 });
    const r2 = await registry();
    const e2 = (await pruneQuarantined(refused.target, "all", r2.audit).then(() => null, (x: unknown) => x)) as Error & { cause?: unknown };
    expect(e2.message).toMatch(/^ember shards directory prune: batch 1 of 1 \(2 rows\) was refused before any drop; /);
    expect((e2.cause as { status?: number }).status).toBe(400);
  });

  it("long names: the bounded message keeps the batch, the confirmed count and the recovery command, and cuts only the name preview (CodeRabbit r4833492310)", async () => {
    const long = (i: number) => `org:${String(i).padStart(4, "0")}${"x".repeat(190)}`;
    const many: QuarantineReport = { entries: Array.from({ length: DROP_CHUNK + 20 }, (_, i) => ({ shard: long(i), rowId: i + 1, registeredAt: 1, at: 2 })), drops: [], dropped: [] };
    const w = fakeWorker({ quarantine: many, losePost: 2 });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/Network connection lost/);
    const error = String((await rows())[0]!.error);
    expect(error.length).toBeLessThanOrEqual(500);
    expect(error).toMatch(/^batch 2 of 2 \(20 rows\) may have been dropped: .*; 1000 rows confirmed dropped before it; `ember shards directory status --quarantine` shows what remains; .*; names: \["org:1000x+.*…$/);
  });

  it("a failed drop whose close fails too throws the drop's error, not the close's", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE, failPost: 503 });
    const { audit, rows } = await registry();
    const flaky = { ...audit, exec: (sql: string, ...p: unknown[]) => (sql.startsWith("UPDATE") ? Promise.reject(new Error("D1 blip")) : audit.exec(sql, ...p)) };
    await expect(pruneQuarantined(w.target, "all", flaky)).rejects.toThrow(/global:main is down/);
    expect(await rows()).toEqual([expect.objectContaining({ outcome: "started" })]);
  });

  it("a runtime below level 22 (no endpoint) is refused with a message, not a bare 404", async () => {
    const w = fakeWorker({ noEndpoint: true });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(PREDATES);
    expect(await rows()).toEqual([]);
  });

  it("nothing to drop (a global environment has no quarantine): no POST, no audit row", async () => {
    const w = fakeWorker();
    const { audit, rows } = await registry();
    expect(await pruneQuarantined(w.target, "all", audit)).toEqual({ dropped: [], missing: [], auditId: null });
    expect(await pruneQuarantined(w.target, ["x:y"], audit)).toEqual({ dropped: [], missing: ["x:y"], auditId: null });
    expect(w.seen).toEqual(["GET /api/_ember/shards/quarantine", "GET /api/_ember/shards/quarantine"]);
    expect(await rows()).toEqual([]);
  });

  it("a refused drop closes its audit row with the error", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE, failPost: 400 });
    const { audit, rows } = await registry();
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/body must be/);
    expect(await rows()).toEqual([expect.objectContaining({ outcome: "error", status: 400, error: expect.stringMatching(/bad_request|body must be/) })]);
  });

  it("an audit insert that fails sends nothing", async () => {
    const w = fakeWorker({ quarantine: QUARANTINE });
    const audit = { exec: async () => Promise.reject(new Error("D1 is down")), actor: "cli", project: "chat", env: "prod" };
    await expect(pruneQuarantined(w.target, "all", audit)).rejects.toThrow(/D1 is down/);
    expect(w.seen).toEqual(["GET /api/_ember/shards/quarantine"]);
  });
});

describe("the directory flags belong to `ember shards directory` (Mira r4832046130)", () => {
  it("`--quarantine`, `--quarantined` and `--yes` are unknown options to every other shards subcommand", async () => {
    for (const flag of ["--quarantine", "--quarantined", "--yes"]) {
      await expect(main(["shards", "ls", flag])).rejects.toThrow(`Unknown option '${flag}'`);
      await expect(main(["shards", flag])).rejects.toThrow(`Unknown option '${flag}'`);
      await expect(main(["shards", "inspect", "chat:1", flag])).rejects.toThrow(`Unknown option '${flag}'`);
      await expect(main(["shards", flag, "inspect", "chat:1"])).rejects.toThrow(`Unknown option '${flag}'`);
    }
  });

  it("`shards directory` still takes them, before or after the subcommand", async () => {
    // main() runs from a directory without ember.json: past the flags, it fails on the project lookup.
    for (const args of [
      ["shards", "directory", "status", "--quarantine"],
      ["shards", "--quarantine", "directory", "status"],
      ["shards", "directory", "prune", "--quarantined", "all", "--yes"],
    ]) {
      const e = await main(args).then(() => null, (x: unknown) => x);
      expect(String(e), args.join(" ")).not.toMatch(/Unknown option/);
    }
  });

  it("`--kind` is refused by `shards directory`, which scopes nothing by kind, and still taken by `shards ls` (CodeRabbit r4833492316)", async () => {
    for (const args of [
      ["shards", "directory", "prune", "--quarantined", "all", "--kind", "org", "--yes"],
      ["shards", "--kind", "org", "directory", "prune", "--quarantined", "all", "--yes"],
      ["shards", "directory", "status", "--kind", "org"],
    ]) {
      await expect(main(args), args.join(" ")).rejects.toThrow("Unknown option '--kind'");
    }
    const e = await main(["shards", "ls", "--kind", "org"]).then(() => null, (x: unknown) => x);
    expect(String(e)).not.toMatch(/Unknown option/);
  });
});
