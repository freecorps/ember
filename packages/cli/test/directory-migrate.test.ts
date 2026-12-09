// `ember shards directory migrate` (#218 slice 4b2′, docs/design/catalog.md §9.1, §9.2, §9.5, §12 "Migrate and the
// registry lock"): the orchestrator against a node:sqlite registry (its D1 clock the test's) and an in-memory runtime
// that answers the admin endpoints as the runtime does (start, copy, verify, open, abort, the bookmark). A crash between
// every pair of steps resumes from `dir_migrate`; a verify mismatch, a quarantine and a reset root refuse `open`;
// `max(rowid)` moving re-copies the tail; `--abort` (resumable) and `--unlock`; the `flip:` loss; `--dry-run` writes
// nothing; the restore refusal of `--allow-catalog-rollback`; ember.json's `directory` against the environment.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DIR_PROTOCOL, DocSetHash } from "@freecorps/ember-server";
import { runtimeDirectoryProtocol } from "../src/build.ts";
import { directoryIntent, DirectoryLayoutError } from "../src/config.ts";
import { migrateCommand, MigrateError, readMigrateRecord, SENTINEL_KEY, type MigrateDeps, type MigrateOptions, type MigrateRecord } from "../src/directory-migrate.ts";
import { D1_NOW_MS, DIRECTORY_TABLES_DDL, DirectoryLock, migrateDirectoryRegistry, readDirectoryEnv, type RegistryExec } from "../src/directory-registry.ts";
import { REGISTRY_DDL } from "../src/registry.ts";
import { restoreCommand } from "../src/restore.ts";

const P = "chat";
const E = "prod";
const INC_RE = /^i[0-9a-f]{20}$/;

/** A shard name the catalog can hold (a stand-in for the runtime's `isValidShardName`). */
const valid = (s: string) => /^[a-z][a-z0-9_]*:[^\s]+$/.test(s);

/** The runtime as the admin endpoints show it, in memory. */
function runtime(legacy: string[]) {
  const rows = new Map<number, { shard: string; at: number }>();
  let rowid = 0;
  const write = (shard: string) => rows.set(++rowid, { shard, at: 1_000 + rowid });
  for (const s of legacy) write(s);
  const s = {
    rows,
    write,
    rootRecord: null as { n: number; incarnation: string } | null,
    state: null as "closed" | "open" | null,
    dirDoId: "root-1",
    buckets: new Map<string, number>(),
    marker: false,
    keep: false,
    lossy: false,
    /** The layout the deployed version carries (the secret). */
    deployed: false,
    held: 3,
    /** Groups the buckets hold that the root's occupancy misses (verify's `unoccupied`). */
    unoccupied: [] as string[],
    calls: [] as string[],
    /** Throws on the call whose label matches (once). */
    failOn: null as string | null,
    /** The root's loss mirror (`POST /shards/losses`, registry bound: records carry their number, acks merge). */
    losses: null as { since: number; acked: number; rows: Array<Record<string, unknown>> } | null,
    /** A reset root whose layouts disagree (§4.5): pending, every call refused. */
    mismatch: null as string | null,
    /** The cross-check's root refusing with a mismatch that began after the status read (409 `directory_mismatch`). */
    occupancyMismatch: null as string | null,
  };
  const hash = (items: Array<{ shard: string; at: number }>) => {
    const h = new DocSetHash();
    for (const r of items) h.add({ shard: r.shard, registeredAt: r.at });
    return { count: h.count, sum: h.sum };
  };
  const maxRowid = () => Math.max(0, ...rows.keys());
  const answer = (label: string, body: Record<string, unknown>, status = 200) => {
    s.calls.push(label);
    if (s.failOn === label) {
      s.failOn = null;
      throw new Error(`crash at ${label}`);
    }
    return Response.json(body, { status });
  };
  const fail = (label: string, code: string, status = 409) => answer(label, { ok: false, error: { code, message: code } }, status);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.pathname === "/api/_ember/bookmark") return answer("bookmark", { ok: true, shard: body.shard, bookmark: { id: 1, at: 5, bookmark: "0000000a-0000000b-0000000c-0123456789abcdef", reason: `manual:${String(body.label)}` } });
    if (url.pathname === "/api/_ember/shards/migration/verify") {
      if (url.searchParams.get("side") === "legacy") {
        const ok = [...rows.values()].filter((r) => valid(r.shard));
        return answer("verify:legacy", { ok: true, ...hash(ok), next: null, maxRowid: maxRowid(), read: rows.size, invalid: [...rows.values()].filter((r) => !valid(r.shard)).map((r) => r.shard) });
      }
      if (!s.rootRecord) return fail("verify:buckets", "not_adopted");
      return answer("verify:buckets", { ok: true, ...hash([...s.buckets].map(([shard, at]) => ({ shard, at }))), held: s.held, unoccupied: s.unoccupied, next: null, dirDoId: s.dirDoId, state: s.state });
    }
    if (url.pathname === "/api/_ember/shards/losses") {
      if (!s.rootRecord) return fail("losses", "not_adopted");
      const l = (s.losses ??= { since: 0, acked: 0, rows: [] });
      const rec = body.record as Record<string, unknown> | undefined;
      if (rec) {
        if (typeof rec.loss !== "number") return fail("losses:record", "registry_allocates");
        // Keyed as the real root keys it: the number and the cause name one loss; anything else is a conflict.
        const same = l.rows.find((r) => r.loss === rec.loss || r.cause === rec.cause);
        if (same && (same.loss !== rec.loss || same.cause !== rec.cause)) return fail("losses:record", "loss_conflict");
        if (!same) l.rows.push({ ...rec, ackFast: false });
        l.since = Math.max(l.since, rec.loss);
        return answer("losses:record", { ok: true, loss: rec.loss, since: l.since, acked: l.acked });
      }
      const ack = body.ack as { loss: number; fast?: boolean };
      l.acked = Math.max(l.acked, ack.loss);
      l.since = Math.max(l.since, ack.loss);
      return answer("losses:ack", { ok: true, since: l.since, acked: l.acked });
    }
    // A level-32 runtime (slice 6b′): the scrub's occupancy cross-check, here with nothing missing (not counted in calls).
    if (url.pathname === "/api/_ember/capabilities") return Response.json({ ok: true, level: 32, features: ["shards-occupancy-cross-check"] });
    if (url.pathname === "/api/_ember/shards/buckets" && url.searchParams.get("check") === "occupancy") {
      if (s.occupancyMismatch) return Response.json({ ok: false, error: { code: "directory_mismatch", message: s.occupancyMismatch } }, { status: 409 });
      return Response.json({ ok: true, n: s.rootRecord?.n ?? 0, check: "occupancy", missing: [], errors: [], next: null });
    }
    if (url.pathname !== "/api/_ember/shards/migration") throw new Error(`unexpected ${url.pathname}`);
    if (init?.method !== "POST") {
      if (s.mismatch) return answer("status", { ok: true, layout: "buckets", n: 32, incarnation: "inc-secret", root: "pending", dirDoId: s.dirDoId, maxRowid: maxRowid(), state: null, keepLegacy: s.keep, moved: s.marker, losses: null, mismatch: s.mismatch });
      return answer("status", { ok: true, layout: s.rootRecord ? "buckets" : "global", n: s.rootRecord?.n ?? null, incarnation: s.rootRecord?.incarnation ?? null, root: "decided", dirDoId: s.dirDoId, maxRowid: maxRowid(), state: s.state, keepLegacy: s.keep, moved: s.marker, ...(s.rootRecord ? { losses: s.losses } : {}) });
    }
    // A 6b′ runtime refuses `start` and `open` from a CLI that does not declare level 32 (review B on #379, nm4).
    if ((body.start || body.open) && body.cli !== 32) return fail(body.start ? "start" : "open", "cli_too_old", 409);
    if (body.start) {
      if (s.rootRecord && s.rootRecord.incarnation !== body.incarnation) return fail("start", "bad_request", 400);
      if (!s.rootRecord) {
        s.rootRecord = { n: Number(body.n), incarnation: String(body.incarnation) };
        s.state = "closed";
      }
      return answer("start", { ok: true, lossy: s.lossy, record: { layout: "buckets", ...s.rootRecord } });
    }
    if (body.copy) {
      // A stale run's copy: the root holds another incarnation, or none (the buckets refuse its imports).
      if (s.rootRecord?.incarnation !== body.incarnation) return fail("copy", "directory_unavailable", 503);
      const after = Number(body.after);
      const batch = [...rows].filter(([id]) => id > after).slice(0, 4);
      if (!batch.length) return answer("copy", { ok: true, next: null, copied: 0, quarantined: [] });
      const q = [];
      for (const [id, r] of batch) {
        if (valid(r.shard)) s.buckets.set(r.shard, Math.min(s.buckets.get(r.shard) ?? Infinity, r.at));
        else q.push({ shard: r.shard, rowId: id, registeredAt: r.at });
      }
      return answer("copy", { ok: true, next: { after: batch.at(-1)![0] }, copied: batch.length - q.length, quarantined: q });
    }
    if (body.open) {
      if (!s.deployed) return fail("open", "not_deployed");
      if (body.incarnation !== s.rootRecord?.incarnation) return fail("open", "bad_request", 400);
      if (body.maxRowid !== maxRowid()) return fail("open", "rowid_moved");
      s.state = "open";
      s.marker = true;
      if (body.keepLegacy) s.keep = true;
      return answer("open", { ok: true, lossy: s.lossy, record: { layout: "buckets", ...s.rootRecord }, maxRowid: maxRowid() });
    }
    if (body.abort) {
      if (s.marker || s.state === "open") return fail("abort", "directory_open");
      if (s.rootRecord && s.rootRecord.incarnation !== body.incarnation) return fail("abort", "bad_request", 400);
      s.rootRecord = null;
      s.state = null;
      s.losses = null; // the runtime's root drops a `flip:` loss recorded before open with its record
      // The buckets in pages of 16 (the runtime's are 32): everything the copy wrote.
      const from = Number(body.from ?? 0);
      const end = Math.min(Number(body.n), from + 16);
      if (from === 0) s.buckets.clear();
      s.calls.push(`abort:${from}`);
      return answer("abort", { ok: true, next: end < Number(body.n) ? end : null });
    }
    if (body.dropLegacy) {
      s.keep = false;
      return answer("dropLegacy", { ok: true });
    }
    throw new Error(`unexpected body ${JSON.stringify(body)}`);
  }) as typeof fetch;
  return { s, fetchImpl, hash };
}

/** A registry (node:sqlite, D1's clock the test's) holding one deployed environment with its bundle hash. */
function registry() {
  const db = new DatabaseSync(":memory:");
  const clock = { ms: 1_800_000_000_000 };
  const exec: RegistryExec = async (sql, ...params) => {
    const q = sql.replaceAll(D1_NOW_MS, String(clock.ms));
    const stmt = db.prepare(q);
    return /^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(q) && /RETURNING|^\s*SELECT/i.test(q) ? (stmt.all(...(params as Array<string | number | null>)) as Array<Record<string, unknown>>) : (stmt.run(...(params as Array<string | number | null>)), []);
  };
  for (const q of [...REGISTRY_DDL, ...DIRECTORY_TABLES_DDL]) db.exec(q);
  return { db, clock, exec };
}

async function setup(o: { legacy?: string[]; hash?: string | null; protocol?: number | null; bundle?: () => number | null } = {}) {
  const reg = registry();
  await migrateDirectoryRegistry(reg.exec, { tables: false });
  await reg.exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES (?, ?, ?, 0, 0)", P, E, "ember-chat-prod");
  await reg.exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, 'org:a', 'org', 'a', 1)", P, E);
  await reg.exec("INSERT INTO deployments (project, env, worker, version_id, at, bundle_hash) VALUES (?, ?, 'w', 'v1', 1, ?)", P, E, o.hash === undefined ? "h1" : o.hash);
  const rt = runtime(o.legacy ?? ["org:a", "org:b", "user:x", "bad name:x", "user:y", "org:c"]);
  const log: string[] = [];
  const versions = { deployed: "v1" as string | null, latest: "v1" as string | null };
  const deploys: Array<{ holder?: string; bundleHash?: string; version?: string }> = [];
  const deps: MigrateDeps = {
    exec: reg.exec,
    project: P,
    env: E,
    admin: {
      url: "https://ember-chat-prod.acme.workers.dev",
      adminToken: "t",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(init?.body ?? "").includes('"copy":true')) reg.clock.ms += 1_000;
        return rt.fetchImpl(input, init);
      }) as typeof fetch,
    },
    versions: async () => ({ ...versions }),
    versionProtocol: async () => (o.protocol === undefined ? 1 : o.protocol),
    bundleProtocol: o.bundle ?? (() => 1),
    deploySecret: async ({ holder, bundleHash }) => {
      deploys.push({ holder, bundleHash });
      const d = await readDirectoryEnv(reg.exec, P, E);
      expect(d?.op).toBe(holder); // the deploy runs under the migration's lock
      if (rt.s.failOn === "deploy") {
        rt.s.failOn = null;
        throw new Error("crash at deploy");
      }
      rt.s.deployed = true;
      reg.clock.ms += 20_000; // the deploy's propagation
      versions.deployed = versions.latest = `v${deploys.length + 1}`;
      await reg.exec("INSERT INTO deployments (project, env, worker, version_id, at, bundle_hash) VALUES (?, ?, 'w', ?, 1, ?)", P, E, versions.deployed, bundleHash);
    },
    deployVersion: async (version) => {
      deploys.push({ version });
      rt.s.deployed = false;
      versions.deployed = versions.latest = version;
    },
    plan: async () => "unknown",
    schemaKinds: ["org", "user"],
    log: (l) => log.push(l),
  };
  const run = (opts: Partial<MigrateOptions> = {}) => migrateCommand(deps, { n: 32, paidPlan: false, yes: true, ...opts });
  const record = () => readMigrateRecord(reg.exec, P, E);
  const env = () => readDirectoryEnv(reg.exec, P, E);
  return { reg, rt, deps, log, run, record, env, deploys, versions };
}

const expectDone = async (w: Awaited<ReturnType<typeof setup>>) => {
  const rec = (await w.record())!;
  expect(rec).toMatchObject({ step: "done", n: 32, incarnation: expect.stringMatching(INC_RE), bookmark: expect.any(String), rootDoId: "root-1" });
  expect(rec.openedAt! - rec.pausedAt!).toBe(rec.downtimeMs);
  expect(rec.verified).toMatchObject({ count: 5 });
  expect(rec.quarantined?.map((q) => q.shard)).toEqual(["bad name:x"]);
  const d = (await w.env())!;
  expect(d).toMatchObject({ layout: "buckets", n: 32, incarnation: rec.incarnation, op: null });
  expect(w.rt.s).toMatchObject({ state: "open", marker: true });
  const sentinels = await w.reg.exec("SELECT kind FROM shards WHERE project = ? AND env = ? AND key = ? ORDER BY kind", P, E, SENTINEL_KEY);
  expect(sentinels.map((r) => r.kind)).toEqual(["org", "user"]);
  return rec;
};

describe("migrate, start to finish (§9.1)", () => {
  it("refuses without --yes and prints the consequences; nothing changes", async () => {
    const w = await setup();
    await expect(w.run({ yes: false })).rejects.toThrow(/re-run with --yes/);
    expect(w.log.join("\n")).toMatch(/NO rollback to the global layout after open/);
    expect(await w.record()).toBeNull();
    expect(w.rt.s.calls).toEqual([]);
  });

  it("every step in order: bookmark, start (closed), registry and sentinels, the secret's deploy under the lock, copy, verify, open, the downtime; the lock released", async () => {
    const w = await setup();
    await expect(w.run()).rejects.toThrow(/cannot be held by the catalog[\s\S]*--accept-quarantined/);
    expect(w.rt.s.state).toBe("closed"); // nothing opened while a name is quarantined
    expect((await w.env())!.op).toMatch(/^migrate:/); // the lock stays held after a stop past `locked`
    await w.run({ acceptQuarantined: true });
    const rec = await expectDone(w);
    // The pause runs from the deploy's return to open: here the copy's calls (1 s each on the test's D1 clock).
    expect(rec.downtimeMs).toBe(1_000 * w.rt.s.calls.filter((c) => c === "copy").length);
    expect(rec.held).toBe(3);
    expect(w.deploys).toEqual([{ holder: expect.stringMatching(/^migrate:/), bundleHash: "h1" }]);
    expect(w.rt.s.calls.filter((c) => c === "bookmark" || c === "start" || c === "open")).toEqual(["bookmark", "start", "open"]);
    expect(rec.loss).toBeUndefined(); // not lossy
    // A re-run is a no-op.
    const calls = w.rt.s.calls.length;
    await w.run({ acceptQuarantined: true });
    expect(w.rt.s.calls.length).toBe(calls);
    // --abort after open is refused (no rollback).
    await expect(w.run({ abort: true })).rejects.toThrow(/no rollback to the global layout after open/);
  });

  it("a crash after each step resumes from dir_migrate to the same result, each step once where it must be", async () => {
    for (const crash of ["bookmark", "start", "deploy", "copy", "verify:legacy", "verify:buckets", "open", "status"]) {
      const w = await setup();
      w.rt.s.failOn = crash;
      const first = await w.run({ acceptQuarantined: true }).then(() => null, (e: unknown) => String(e));
      if (crash !== "status") expect(first, crash).toMatch(/crash at/);
      await w.run({ acceptQuarantined: true });
      const rec = await expectDone(w);
      expect(rec.bookmark, crash).toBeDefined();
      expect(w.rt.s.calls.filter((c) => c === "bookmark").length, crash).toBeLessThanOrEqual(2);
      expect(w.deploys.filter((d) => d.holder).length, crash).toBe(1 + (crash === "deploy" ? 1 : 0));
    }
  });

  it("an old-code write after the copy: the verify sees max(rowid) move and copies the tail; a write after the verify: open's rowid_moved does", async () => {
    const w = await setup({ legacy: ["org:a", "org:b"] });
    let wrote = 0;
    const real = w.rt.fetchImpl;
    w.deps.admin.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      // Once right after the copy finished (before the verify), once between the verify and open.
      if (u.pathname.endsWith("/verify") && u.searchParams.get("side") === "legacy" && wrote === 0) w.rt.s.write(`org:late${++wrote}`);
      if (init?.method === "POST" && String(init.body).includes('"open"') && wrote === 1) w.rt.s.write(`org:late${++wrote}`);
      return real(input, init);
    }) as typeof fetch;
    await w.run();
    const rec = (await w.record())!;
    expect(rec).toMatchObject({ step: "done", verified: { count: 4 } });
    expect([...w.rt.s.buckets.keys()].sort()).toEqual(["org:a", "org:b", "org:late1", "org:late2"]);
  });

  it("a verify mismatch refuses open; an occupancy gap refuses open; both leave the root closed", async () => {
    const w = await setup({ legacy: ["org:a", "org:b"] });
    const real = w.rt.fetchImpl;
    let drop = true;
    w.deps.admin.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (drop && new URL(String(input)).searchParams.get("side") === "buckets") w.rt.s.buckets.delete("org:a");
      return real(input, init);
    }) as typeof fetch;
    await expect(w.run()).rejects.toThrow(/verify failed: the legacy table holds 2 row\(s\)[\s\S]*the buckets 1/);
    expect(w.rt.s.state).toBe("closed");
    drop = false;
    // A group the buckets hold that the root's occupancy misses (#351 m1): the reader would skip it.
    w.rt.s.unoccupied = ["org@3"];
    await expect(w.run()).rejects.toThrow(/occupancy misses 1 group\(s\) the buckets hold \(org@3\)/);
    expect(w.rt.s.state).toBe("closed");
  });

  it("H8 (Opus review A, M1): a root reset after start (another dir_do_id, re-adopted open, a registration since) finishes lossy: the flip: loss recorded and mirrored before open, the tail copied, no count comparison", async () => {
    const w = await setup({ legacy: ["org:a", "org:b"] });
    const real = w.rt.fetchImpl;
    let reset = false;
    w.deps.admin.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!reset && new URL(String(input)).searchParams.get("side") === "legacy") {
        // The root's storage is reset: it re-adopts the layout open (its own root-reset loss aside), its buckets accept a
        // registration, and an old-code global:main writes one more legacy row.
        reset = true;
        w.rt.s.dirDoId = "root-2";
        w.rt.s.state = "open";
        w.rt.s.buckets.set("org:since", 9_999);
        w.rt.s.unoccupied = ["org@3"];
        w.rt.s.write("org:tail");
      }
      return real(input, init);
    }) as typeof fetch;
    await w.run();
    const rec = (await w.record())!;
    expect(rec).toMatchObject({ step: "done", lossy: true, rootDoId: "root-1", rootReset: "root-2", loss: 1, verified: { count: 3 } });
    expect([...w.rt.s.buckets.keys()].sort()).toEqual(["org:a", "org:b", "org:since", "org:tail"]);
    expect(await w.reg.exec("SELECT loss, cause, kind FROM dir_losses")).toEqual([{ loss: 1, cause: `flip:${rec.incarnation}`, kind: "legacy" }]);
    expect(w.rt.s.losses).toMatchObject({ since: 1, acked: 0, rows: [{ loss: 1, cause: `flip:${rec.incarnation}` }] });
    // Recorded and mirrored before the open that makes the catalog readable (§4.4).
    expect(w.rt.s.calls.lastIndexOf("losses:record")).toBeLessThan(w.rt.s.calls.indexOf("open"));
    expect(w.rt.s.marker).toBe(true);
    expect(w.log.some((l) => /storage was reset since start \(identity root-2, recorded root-1\)/.test(l))).toBe(true);
  });

  it("H8 met by --abort (review B on #379, nn2): the refusal names the root's reset and the lossy finish, not an open that never ran", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.failOn = "losses:record";
    w.rt.s.lossy = true;
    await expect(w.run()).rejects.toThrow(/crash at losses:record/);
    // The root's storage is reset meanwhile: it re-adopted the layout open under another identity.
    w.rt.s.dirDoId = "root-2";
    w.rt.s.state = "open";
    await expect(w.run({ abort: true })).rejects.toThrow(
      /storage was reset after start \(identity root-2, start recorded root-1\): it re-adopted the layout open, so the run cannot be aborted; run `ember shards directory migrate --env prod --yes` to finish it lossy/,
    );
    expect(w.deploys.filter((d) => d.version)).toEqual([]);
  });

  it("lossy: one `legacy` loss (cause flip:<incarnation>) recorded at open, once, and dir_loss_since raised", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.lossy = true;
    await w.run();
    const rec = (await w.record())!;
    expect(rec.loss).toBe(1);
    const losses = await w.reg.exec("SELECT loss, cause, kind, scope FROM dir_losses");
    expect(losses).toEqual([{ loss: 1, cause: `flip:${rec.incarnation}`, kind: "legacy", scope: "all" }]);
    expect((await w.reg.exec("SELECT dir_loss_since FROM environments"))[0]!.dir_loss_since).toBe(1);
    // Mirrored to the root (slice 5a′, BB5): its `/shards` answers 503 directory_lossy until `ack-loss 1`.
    expect(w.rt.s.losses).toMatchObject({ since: 1, acked: 0, rows: [{ loss: 1, cause: `flip:${rec.incarnation}`, kind: "legacy", scope: "all", gen: null }] });
  });

  it("lossy: the root's answer to the mirror is lost: the run stops before open, the re-run re-sends the same loss (one number, one row)", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.lossy = true;
    w.rt.s.failOn = "losses:record";
    await expect(w.run()).rejects.toThrow(/crash at losses:record/);
    // §4.4: recorded before `open` (review A on #365, M1): the catalog is still closed.
    expect((await w.record())!.step).toBe("verified");
    expect(w.rt.s).toMatchObject({ state: "closed", marker: false });
    expect(await w.reg.exec("SELECT loss FROM dir_losses")).toEqual([{ loss: 1 }]);
    await w.run();
    expect((await w.record())!.loss).toBe(1);
    expect(await w.reg.exec("SELECT loss FROM dir_losses")).toEqual([{ loss: 1 }]);
    expect(w.rt.s.losses).toMatchObject({ since: 1, rows: [{ loss: 1 }] });
  });

  it("review A on #365, M1: a lossy migration whose open answer is lost has its loss recorded, and the scrub refuses", async () => {
    const { scrubFacts, scrubRefusals } = await import("../src/directory-losses.ts");
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.lossy = true;
    w.rt.s.failOn = "open"; // the fake applies open, then throws: the answer is lost
    await expect(w.run({ acceptQuarantined: true })).rejects.toThrow(/crash at open/);
    expect(w.rt.s).toMatchObject({ state: "open" });
    const rec = (await w.record())!;
    expect(rec).toMatchObject({ step: "opening", loss: 1 });
    // The loss was recorded, in the registry and the root, before the root opened.
    expect(await w.reg.exec("SELECT loss, cause FROM dir_losses")).toEqual([{ loss: 1, cause: `flip:${rec.incarnation}` }]);
    expect(w.rt.s.losses).toMatchObject({ since: 1, acked: 0, rows: [{ loss: 1, cause: `flip:${rec.incarnation}` }] });
    // The scrub refuses while the migration is unfinished (no --accept-directory-loss past it) ...
    await expect(scrubFacts(w.reg.exec, P, E, w.deps.admin)).rejects.toThrow(/a shard catalog migration is unfinished \(step opening\)/);
    // ... and once it is finished, on the recorded loss.
    await w.run({ acceptQuarantined: true });
    const facts = await scrubFacts(w.reg.exec, P, E, w.deps.admin);
    expect(scrubRefusals({ ...facts, catalog: ["org:a"] })).toEqual([`the directory recorded loss(es) 1 (flip:${rec.incarnation}): shards may be missing from the list, acknowledged or not`]);
    // A lossy record without its `flip:` row (written by hand, or lost): refused, naming the re-run.
    await w.reg.exec("DELETE FROM dir_losses");
    w.rt.s.losses = null;
    await expect(scrubFacts(w.reg.exec, P, E, w.deps.admin)).rejects.toThrow(/the catalog migration was lossy, but its loss \(flip:.*\) is not recorded: re-run `ember shards directory migrate`/);
  });

  it("lossy, then --abort before open: the `flip:` loss goes with the layout (registry and root), the environment is global again", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.lossy = true;
    w.rt.s.failOn = "losses:record";
    await expect(w.run()).rejects.toThrow(/crash at losses:record/);
    expect(await w.reg.exec("SELECT dir_loss_since FROM environments")).toEqual([{ dir_loss_since: 1 }]);
    await w.run({ abort: true });
    expect(await w.reg.exec("SELECT loss FROM dir_losses")).toEqual([]);
    expect(await w.reg.exec("SELECT dir_loss_since, dir_loss_acked FROM environments")).toEqual([{ dir_loss_since: 0, dir_loss_acked: 0 }]);
    expect(w.rt.s.losses).toBeNull();
    expect(await w.env()).toMatchObject({ layout: "global", incarnation: null });
  });

  it("lossy, seeded (V9): the root allocated losses before the registry was bound: they are adopted and the flip loss numbers above them", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.lossy = true;
    w.rt.s.losses = { since: 4, acked: 3, rows: [{ loss: 4, cause: "bump:2", kind: "bump", scope: "all", gen: 2, at: 50, deployedAt: 60, ackFast: false }] };
    await w.run();
    expect((await w.record())!.loss).toBe(5);
    expect(await w.reg.exec("SELECT loss, cause FROM dir_losses ORDER BY loss")).toEqual([{ loss: 4, cause: "bump:2" }, { loss: 5, cause: `flip:${(await w.record())!.incarnation}` }]);
    expect(await w.reg.exec("SELECT dir_loss_since, dir_loss_acked FROM environments")).toEqual([{ dir_loss_since: 5, dir_loss_acked: 3 }]);
    expect(w.rt.s.losses).toMatchObject({ since: 5, acked: 3 });
  });

  it("--keep-legacy reaches open; --drop-legacy clears it later (only once open)", async () => {
    const w = await setup({ legacy: ["org:a"] });
    await expect(w.run({ dropLegacy: true })).rejects.toThrow(/not open/);
    await w.run({ keepLegacy: true });
    expect(w.rt.s.keep).toBe(true);
    expect((await w.record())!.keepLegacy).toBe(true);
    await w.run({ dropLegacy: true });
    expect(w.rt.s.keep).toBe(false);
  });
});

describe("preconditions and the lock (§9.1 step 1, §4.1)", () => {
  it("no bundle hash recorded for the deployed version (K16): refused before the deploy; the root stays closed, the lock held", async () => {
    const w = await setup({ hash: null });
    await expect(w.run()).rejects.toThrow(/recorded no bundle hash for the deployed version v1/);
    expect(w.deploys).toEqual([]);
  });

  it("the bucket-support marker (II4, slice 6b′): this workspace's runtime declares it, so the bundle precondition holds; a runtime before it is refused", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const declared = (JSON.parse(readFileSync(join(here, "../../runtime/package.json"), "utf8")) as { ember?: { directoryProtocol?: unknown } }).ember?.directoryProtocol;
    expect(declared).toBe(DIR_PROTOCOL);
    const cli = join(here, "..");
    expect(runtimeDirectoryProtocol(cli)).toBe(DIR_PROTOCOL); // resolved as esbuild resolves the bundle's runtime
    const ok = await setup({ legacy: ["org:a"], bundle: () => runtimeDirectoryProtocol(cli) });
    await ok.run();
    expect((await ok.record())!.n).toBe(32);
    // A project whose @freecorps/ember-runtime predates the marker (a 6a′ package.json, which W24's flag alone turned on).
    const old = mkdtempSync(join(tmpdir(), "ember-runtime-6a-"));
    mkdirSync(join(old, "node_modules", "@freecorps", "ember-runtime"), { recursive: true });
    writeFileSync(join(old, "node_modules", "@freecorps", "ember-runtime", "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.0.0", ember: { replicasLayout: 1 } }));
    expect(runtimeDirectoryProtocol(old, old)).toBeNull();
    const w = await setup({ bundle: () => runtimeDirectoryProtocol(old, old) });
    await expect(w.run()).rejects.toThrow(/the bundle built here has no bucket support/);
    expect(w.rt.s.calls.filter((c) => c !== "status")).toEqual([]);
    expect((await w.env())!.op).toBeNull();
  });

  it("a root whose layouts disagree (§4.5, Gitar on #379): migrate refuses before anything, and so does the scrub", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.mismatch = "the directory root's storage was reset, and the layouts it could re-adopt disagree (…)";
    await expect(w.run()).rejects.toThrow(/the directory root refuses every call: the directory root's storage was reset/);
    expect(w.rt.s.calls.filter((c) => c !== "status")).toEqual([]);
    expect((await w.env())!.op).toBeNull();
    // A bucketed environment's scrub (the registry says buckets) refuses on it too.
    w.rt.s.mismatch = null;
    await w.run();
    w.rt.s.mismatch = "the layouts disagree";
    const { scrubFacts } = await import("../src/directory-losses.ts");
    await expect(scrubFacts(w.reg.exec, P, E, w.deps.admin)).rejects.toThrow(/^the directory root refuses every call: the layouts disagree$/);
    // A mismatch the cross-check meets (409 `directory_mismatch`, Mira on #379): the same refusal, never "retry", and
    // not a finding `--accept-directory-loss` could pass.
    w.rt.s.mismatch = null;
    w.rt.s.occupancyMismatch = "the layouts disagree";
    const e = await scrubFacts(w.reg.exec, P, E, w.deps.admin).then(() => null, (x: unknown) => x as Error);
    expect(e?.name).toBe("LossError");
    expect(e?.message).toBe("the directory root refuses every call: the layouts disagree");
  });

  it("a deployed version without bucket support, a gradual split, N > 32 without paidPlan: refused, nothing changed, the lock freed", async () => {
    for (const [o, msg] of [
      [{ protocol: null }, /has no bucket support/],
      [{}, /N = 64 needs a Paid Workers plan/],
    ] as const) {
      const w = await setup(o);
      await expect(w.run(msg.source.includes("64") ? { n: 64 } : {})).rejects.toThrow(msg);
      expect(w.rt.s.calls.filter((c) => c !== "status")).toEqual([]);
      expect((await w.env())!.op).toBeNull();
    }
    const w = await setup();
    w.versions.deployed = null;
    await expect(w.run()).rejects.toThrow(/no single version serves 100%/);
    // N > 32 with paidPlan (the plan unknown) is taken.
    const p = await setup({ legacy: ["org:a"] });
    await p.run({ n: 64, paidPlan: true });
    expect((await p.record())!.n).toBe(64);
  });

  it("another operation's lock refuses; --unlock prints the holder and needs --yes; a broken lock stops the run at its next write", async () => {
    const w = await setup();
    const other = await DirectoryLock.acquire(w.reg.exec, P, E, "reregister");
    await expect(w.run()).rejects.toThrow(/reregister holds the directory lock/);
    await expect(w.run({ unlock: true, yes: false })).rejects.toThrow(/--unlock breaks that lock/);
    expect(w.log.join("\n")).toMatch(/held by reregister:/);
    await w.run({ unlock: true });
    expect((await w.env())!.op).toBeNull();
    expect(await other.release()).toBe(false);
    // A migration whose lock is broken meanwhile stops at its next record write.
    const v = await setup({ legacy: ["org:a"] });
    const real = v.rt.fetchImpl;
    v.deps.admin.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/_ember/bookmark") await v.reg.exec("UPDATE environments SET dir_op = 'reregister:x'");
      return real(input, init);
    }) as typeof fetch;
    await expect(v.run()).rejects.toThrow(/the directory lock was broken meanwhile/);
  });

  it("a resumed run refuses once its bookmark nears the end of the PITR window, naming --abort", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.failOn = "copy";
    await expect(w.run()).rejects.toThrow(/crash at copy/);
    w.reg.clock.ms += 29 * 86_400_000 + 1;
    await expect(w.run()).rejects.toThrow(/within a day of PITR's 30 days: run migrate --abort/);
  });
});

describe("--abort (§9.1 Abort) and --dry-run", () => {
  it("before open: the previous version deployed, the root and every bucket wiped, the registry cleared, sentinels deleted, the lock released; a re-run starts fresh (#351 B1, M2)", async () => {
    const w = await setup({ legacy: ["org:a", "org:b", "user:x"] });
    w.rt.s.failOn = "verify:legacy"; // the copy is done, the run stops before open
    await expect(w.run()).rejects.toThrow(/crash at verify:legacy/);
    expect(w.rt.s.buckets.size).toBeGreaterThan(0);
    const inc = (await w.record())!.incarnation;
    // A crashed abort (the root unreachable) resumes: the version is not deployed twice.
    w.rt.s.failOn = "abort";
    await expect(w.run({ abort: true })).rejects.toThrow(/crash at abort/);
    expect((await w.record())!).toMatchObject({ step: "aborting", abortStep: 1 });
    // The environment is mid-abort: its lock stays held (no deploy re-sends the layout meanwhile), and the log says how to
    // resume; a plain re-run says to finish the abort, never returns silently.
    expect((await w.env())!.op).not.toBeNull();
    expect(w.log.join("\n")).toMatch(/abort stopped at step 2 of 3; its lock stays held.*--abort --yes/);
    await expect(w.run()).rejects.toThrow(/an abort is in progress \(step 2 of 3\): finish it with .*--abort --yes/);
    w.rt.s.calls.length = 0;
    await w.run({ abort: true });
    expect(w.rt.s.calls.filter((c) => c.startsWith("abort:"))).toEqual(["abort:0", "abort:16"]);
    expect(w.deploys.filter((d) => d.version)).toEqual([{ version: "v1" }]);
    expect(w.rt.s).toMatchObject({ rootRecord: null, state: null });
    expect(w.rt.s.buckets.size).toBe(0);
    expect(await w.env()).toMatchObject({ layout: "global", n: null, incarnation: null, op: null });
    expect(await w.reg.exec("SELECT 1 FROM shards WHERE key = ?", SENTINEL_KEY)).toEqual([]);
    expect((await w.record())!).toMatchObject({ step: "aborted", incarnation: inc });
    // M2: the legacy table changes after the abort (a restore of global:main): one row gone, one re-registered later.
    const [gone] = [...w.rt.s.rows].find(([, r]) => r.shard === "org:b")!;
    w.rt.s.rows.delete(gone);
    w.rt.s.write("org:a"); // a later registeredAt in a new rowid (the fake keeps MIN on the bucket side)
    w.rt.s.rows.delete([...w.rt.s.rows].find(([, r]) => r.shard === "org:a")![0]);
    // A re-run starts fresh: ember.json's N (a different one), a new incarnation; the aborted run's copy is refused.
    const rec = await w.run({ n: 64, paidPlan: true });
    expect(rec).toMatchObject({ step: "done", n: 64, verified: { count: 2 } });
    expect(rec!.incarnation).not.toBe(inc);
    expect(await w.env()).toMatchObject({ layout: "buckets", n: 64, incarnation: rec!.incarnation });
    const stale = await w.rt.fetchImpl("https://w/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ copy: true, n: 32, incarnation: inc, after: 0 }) });
    expect(stale.status).toBe(503);
  });

  it("open applied but its answer lost: --abort deploys nothing and names migrate, which finishes the open (#351 M1)", async () => {
    const w = await setup();
    w.rt.s.failOn = "open"; // the fake applies open, then throws: the answer is lost
    await expect(w.run({ acceptQuarantined: true })).rejects.toThrow(/crash at open/);
    expect(w.rt.s).toMatchObject({ state: "open", marker: true });
    expect((await w.record())!).toMatchObject({ step: "opening" });
    await expect(w.run({ abort: true })).rejects.toThrow(/the migration is open: there is no rollback.*; run `ember shards directory migrate --env prod --yes` to finish it/);
    expect(w.deploys.filter((d) => d.version)).toEqual([]);
    // The plain re-run completes `open` idempotently (the runtime's reopen branch).
    expect(await w.run({ acceptQuarantined: true })).toMatchObject({ step: "done" });
    await expectDone(w);
    // A record that lost `opening` (an older CLI) is caught by the runtime's state.
    await w.reg.exec("UPDATE environments SET dir_migrate = json_set(json_remove(dir_migrate, '$.openedAt'), '$.step', 'verified') WHERE project = ? AND env = ?", P, E);
    await expect(w.run({ abort: true })).rejects.toThrow(/the migration is open: there is no rollback/);
    expect(w.deploys.filter((d) => d.version)).toEqual([]);
  });

  it("Gitar: a resumed --abort still redeploys the previous version the first attempt failed to (the secret's deploy ran, pausedAt unsaved)", async () => {
    const w = await setup({ legacy: ["org:a"] });
    const secret = w.deps.deploySecret;
    w.deps.deploySecret = async (a) => {
      await secret(a);
      throw new Error("crash after the deploy");
    };
    await expect(w.run()).rejects.toThrow(/crash after the deploy/);
    expect((await w.record())!).toMatchObject({ step: "started" });
    expect((await w.record())!.pausedAt).toBeUndefined();
    const previous = w.deps.deployVersion;
    w.deps.deployVersion = async () => {
      throw new Error("the redeploy failed");
    };
    await expect(w.run({ abort: true })).rejects.toThrow(/the redeploy failed/);
    expect((await w.record())!).toMatchObject({ step: "aborting", abortFrom: "started" });
    w.deps.deployVersion = previous;
    await w.run({ abort: true });
    expect(w.deploys.filter((d) => d.version)).toEqual([{ version: "v1" }]);
    expect(w.rt.s.deployed).toBe(false);
    expect((await w.record())!).toMatchObject({ step: "aborted" });
  });

  it("Gitar: an open refused before the marker leaves the record at opening; --abort proceeds once the runtime says moved: false", async () => {
    const w = await setup({ legacy: ["org:a"] });
    const real = w.deps.admin.fetch!;
    w.deps.admin.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && String(init.body).includes('"open":true')) w.rt.s.deployed = false; // the secret gone: not_deployed
      return real(input, init);
    }) as typeof fetch;
    await expect(w.run()).rejects.toThrow(/not_deployed/);
    expect((await w.record())!).toMatchObject({ step: "opening" });
    expect(w.rt.s).toMatchObject({ marker: false, state: "closed" });
    await w.run({ abort: true });
    expect((await w.record())!).toMatchObject({ step: "aborted" });
    expect(w.rt.s).toMatchObject({ rootRecord: null, state: null });
  });

  it("a run stopped before its bookmark never sent start: --abort asks nothing of the runtime, frees the lock", async () => {
    const w = await setup({ legacy: ["org:a"] });
    w.rt.s.failOn = "bookmark";
    await expect(w.run()).rejects.toThrow(/crash at bookmark/);
    expect((await w.record())!).toMatchObject({ step: "locked" });
    w.rt.s.calls.length = 0;
    await w.run({ abort: true });
    expect(w.rt.s.calls).toEqual([]);
    expect(w.deploys).toEqual([]);
    expect((await w.record())!).toMatchObject({ step: "aborted" });
    expect((await w.env())!.op).toBeNull();
  });

  it("--dry-run reports rows, the names the catalog cannot hold and the preconditions, and writes nothing", async () => {
    const w = await setup();
    await w.run({ dryRun: true, yes: false });
    expect(w.log.join("\n")).toMatch(/6 legacy catalog row\(s\); 1 name\(s\) the catalog cannot hold: "bad name:x"[\s\S]*every precondition holds[\s\S]*nothing was changed/);
    expect(await w.record()).toBeNull();
    expect((await w.env())!.op).toBeNull();
    expect(w.rt.s.calls.every((c) => c === "verify:legacy" || c === "status")).toBe(true);
  });
});

describe("ember restore --allow-catalog-rollback (§9.5)", () => {
  const rows = [
    { id: 1, at: 1_000, bookmark: "0000000a-0000000b-0000000c-0123456789abcdef", reason: "manual:before" },
    { id: 2, at: 9_000, bookmark: "0000000a-0000000b-0000000d-0123456789abcdef", reason: "manual:after" },
  ];
  const target = () => {
    const posted: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.pathname === "/api/_ember/bookmarks") return Response.json({ ok: true, shard: "global:main", now: 10_000, retentionMs: 30 * 86_400_000, bookmarks: rows });
      if (u.pathname === "/api/_ember/status") return Response.json({ ok: true, shards: [{ shard: "global:main", migrationError: null }] });
      if (u.pathname === "/api/_ember/restore") {
        posted.push(String(init?.body));
        return Response.json({ ok: true, shard: "global:main", undo: "u", version: 1, schemaVersion: "s" });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    return { posted, fetchImpl };
  };
  const restore = (t: ReturnType<typeof target>, o: Record<string, unknown>) =>
    restoreCommand({ url: "https://w.example", adminToken: "t", fetch: t.fetchImpl, shard: "global:main", yes: true, now: () => 10_000, log: () => {}, catalogOpenedAt: async () => 5_000, ...o }).then(
      () => null,
      (e: unknown) => String(e),
    );

  it("global:main to before opened_at (or --discard-newer on it) is refused without the flag, and needs --yes with it", async () => {
    const t = target();
    expect(await restore(t, { to: rows[0]!.bookmark })).toMatch(/before the shard catalog moved to buckets[\s\S]*--allow-catalog-rollback --yes/);
    expect(await restore(t, { to: rows[1]!.bookmark, discardNewer: true })).toMatch(/--discard-newer on global:main/);
    expect(await restore(t, { to: rows[0]!.bookmark, allowCatalogRollback: true, yes: false, confirm: async () => true })).toMatch(/needs --yes/);
    expect(t.posted).toEqual([]);
  });

  it("after opened_at, another shard, an environment that never moved: unchanged", async () => {
    for (const o of [{ to: rows[1]!.bookmark }, { to: rows[0]!.bookmark, catalogOpenedAt: async () => null }]) {
      const t = target();
      const err = await restore(t, o);
      expect(err ?? "", JSON.stringify(o)).not.toMatch(/catalog/);
    }
  });
});

describe("ember.json `directory` against the environment (W7, §2 N)", () => {
  it("buckets asked of a global environment is a pending migration; a bucketed one refuses global or another N", () => {
    expect(directoryIntent({ layout: "buckets", paidPlan: false }, { layout: "global", n: null }, "prod", "")).toMatch(/pending migration: run `ember shards directory migrate --env prod --yes`/);
    expect(directoryIntent({ paidPlan: false }, { layout: "global", n: null }, "prod", "")).toBeNull();
    expect(directoryIntent({ paidPlan: false }, { layout: "buckets", n: 32 }, "prod", "")).toBeNull();
    expect(directoryIntent({ layout: "buckets", buckets: 32, paidPlan: false }, { layout: "buckets", n: 32 }, "prod", "")).toBeNull();
    expect(() => directoryIntent({ layout: "global", paidPlan: false }, { layout: "buckets", n: 32 }, "prod", "")).toThrow(DirectoryLayoutError);
    expect(() => directoryIntent({ buckets: 64, paidPlan: false }, { layout: "buckets", n: 32 }, "prod", "")).toThrow(/N is fixed once bucketed/);
  });
});

// Keep the type import used (the record's shape is what `status --quarantine` reads).
export type { MigrateRecord };
void MigrateError;
