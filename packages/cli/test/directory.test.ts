// `ember shards directory status` (#218): read-only, `unknown` retried, the admin endpoint faked as the runtime answers
// it (level 26, and an older runtime's shape).
import { describe, expect, it } from "vitest";
import { directoryStatus, formatDirectoryStatus, type MigrationStatus } from "../src/directory.ts";
import { main } from "../src/main.ts";

const GLOBAL: MigrationStatus = { layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, maxRowid: 0 };
const BUCKETS: MigrationStatus = { ...GLOBAL, layout: "buckets", n: 32, incarnation: "inc", root: "decided", dirDoId: "d", maxRowid: 10 };

function fakeWorker(o: { status?: object[]; noEndpoint?: boolean } = {}) {
  const seen: string[] = [];
  const statuses = [...(o.status ?? [GLOBAL])];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (o.noEndpoint) return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
    if (url.pathname === "/api/_ember/shards/migration") return json({ ok: true, ...(statuses.length > 1 ? statuses.shift()! : statuses[0]!) });
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { target: { url: "https://app.example", adminToken: "adm", fetch: fetchImpl }, seen };
}

describe("ember shards directory status", () => {
  it("a global environment: layout global, read-only (one GET)", async () => {
    const w = fakeWorker();
    const s = await directoryStatus(w.target);
    expect(s).toEqual(GLOBAL);
    expect(w.seen).toEqual(["GET /api/_ember/shards/migration"]);
    expect(formatDirectoryStatus(s)).toMatch(/^layout\s+global\nroot\s+none\nlegacy\s+max rowid 0 \(global:main's catalog table\)$/);
  });

  it("a runtime without the endpoint reads as global", async () => {
    const w = fakeWorker({ noEndpoint: true });
    expect(await directoryStatus(w.target)).toBeNull();
    expect(formatDirectoryStatus(null)).toMatch(/global/);
  });

  it("an older runtime (admin level 22..25): its maxRowid from `copy`, its other migration fields dropped", async () => {
    const old = { layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, legacy: "global", legacyFrozenAt: null, globalMain: { legacy: "global", legacyFrozenAt: null }, copy: { cursor: 0, maxRowid: 7, batchEnd: null }, quarantined: 0 };
    expect(await directoryStatus(fakeWorker({ status: [old] }).target)).toEqual({ ...GLOBAL, maxRowid: 7 });
    const { copy: _copy, ...none } = old;
    const s = await directoryStatus(fakeWorker({ status: [none] }).target);
    expect(s).toEqual({ ...GLOBAL, maxRowid: null });
    expect(formatDirectoryStatus(s)).toMatch(/legacy\s+unknown/);
  });

  it("a transaction of the directory root saved halfway is shown (#493)", async () => {
    const savedHalfway = { first: Date.UTC(2026, 0, 1), last: Date.UTC(2026, 0, 3), times: 2 };
    const s = await directoryStatus(fakeWorker({ status: [{ ...BUCKETS, savedHalfway }] }).target);
    expect(s).toEqual({ ...BUCKETS, savedHalfway });
    expect(formatDirectoryStatus(s)).toMatch(/\nHALF SAVED  a transaction of the directory root was saved halfway \(found 2026-01-03T00:00:00.000Z, 2 times since 2026-01-01T00:00:00.000Z\): its data may be inconsistent$/);
  });

  it("an answer that does not fit the status is an error, never a status", async () => {
    for (const bad of [{ ...GLOBAL, layout: "sharded" }, { ...GLOBAL, root: "" }, { ...GLOBAL, n: -1 }, { ...GLOBAL, incarnation: 7 }, { ...GLOBAL, dirDoId: {} }, { maxRowid: 0 }, { ...GLOBAL, state: "paused" }, { ...GLOBAL, state: 1 }]) {
      await expect(directoryStatus(fakeWorker({ status: [bad] }).target), JSON.stringify(bad)).rejects.toThrow(/answered an unexpected (layout|root|n|incarnation|dirDoId|state)/);
    }
  });

  it("an unknown root is asked again (0.5, 2, 5 s) before it is reported", async () => {
    const unknown = { ...BUCKETS, root: "unknown" as const, note: "the directory root could not be read" };
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    expect(await directoryStatus(fakeWorker({ status: [unknown, unknown, BUCKETS] }).target, { sleep })).toEqual(BUCKETS);
    expect(waits).toEqual([500, 2000]);
    waits.length = 0;
    expect(await directoryStatus(fakeWorker({ status: [unknown] }).target, { sleep })).toEqual(unknown);
    expect(waits).toEqual([500, 2000, 5000]);
    expect(formatDirectoryStatus(unknown)).toMatch(/root\s+unknown[\s\S]*note\s+the directory root could not be read/);
  });

  it("level 29 (#218 slice 5a′): the root's losses are read, every field checked; a lossy directory says which loss to acknowledge", async () => {
    const row = { loss: 2, cause: "flip:inc", kind: "legacy" as const, scope: "all", gen: null, at: Date.UTC(2027, 0, 1), deployedAt: null, ackFast: false };
    const lossy = { ...BUCKETS, losses: { since: 2, acked: 1, rows: [row] } };
    const s = await directoryStatus(fakeWorker({ status: [lossy] }).target);
    expect(s).toEqual(lossy);
    expect(formatDirectoryStatus(s)).toMatch(/losses\s+LOSSY: loss 2 recorded, acknowledged up to 1 \(`ember shards directory ack-loss 2`\)\n\s+2  flip:inc  scope all  2027-01-01T00:00:00.000Z$/);
    expect(formatDirectoryStatus({ ...BUCKETS, losses: { since: 2, acked: 2, rows: [{ ...row, ackFast: true }] } })).toMatch(/losses\s+2 recorded, all acknowledged\n.*acknowledged \(fast\)$/);
    expect(await directoryStatus(fakeWorker({ status: [{ ...BUCKETS, losses: null }] }).target)).toEqual({ ...BUCKETS, losses: null });
    for (const bad of [{ since: -1, acked: 0, rows: [] }, { since: 1, acked: 0 }, { since: 1, acked: 0, rows: [{ ...row, kind: "other" }] }, { since: 1, acked: 0, rows: [{ ...row, at: "x" }] }, { since: 1, acked: 0, rows: [null] }, { since: 1, acked: 0, rows: ["row"] }, "lossy"]) {
      await expect(directoryStatus(fakeWorker({ status: [{ ...BUCKETS, losses: bad }] }).target), JSON.stringify(bad)).rejects.toThrow(/answered an unexpected losses/);
    }
  });

  it("buckets: the layout record and the root", async () => {
    const text = formatDirectoryStatus(BUCKETS);
    expect(text).toMatch(/layout\s+buckets \(n = 32, incarnation inc\)/);
    expect(text).toMatch(/root\s+decided \(d\)/);
    expect(text).toMatch(/legacy\s+max rowid 10/);
  });
});

describe("`ember shards directory` options", () => {
  it("the removed quarantine flags are refused, by `shards directory` too", async () => {
    for (const flag of ["--quarantined", "--yes"]) {
      await expect(main(["shards", "directory", "status", flag])).rejects.toThrow(`Unknown option '${flag}'`);
      await expect(main(["shards", flag, "directory", "status"])).rejects.toThrow(`Unknown option '${flag}'`);
      await expect(main(["shards", "ls", flag])).rejects.toThrow(`Unknown option '${flag}'`);
    }
    // Slice 4b2′ gives `status` its `--quarantine` back with the registry's list (catalog §9.2 H3): `ls` and
    // `migrate` still refuse it, and `status` refuses `migrate`'s flags.
    await expect(main(["shards", "ls", "--quarantine"])).rejects.toThrow("Unknown option '--quarantine'");
    await expect(main(["shards", "directory", "migrate", "--quarantine"])).rejects.toThrow("Unknown option '--quarantine'");
    for (const flag of ["--dry-run", "--abort", "--unlock", "--accept-quarantined", "--keep-legacy", "--drop-legacy"]) {
      await expect(main(["shards", "directory", "status", flag])).rejects.toThrow(`Unknown option '${flag}'`);
    }
    // Each subcommand takes its own flags past that check: parseArgs leaves an absent flag out of `values` (no
    // `default` is declared), so `migrate` is not refused for a `--quarantine` it was not given, nor `status` for `--yes`.
    for (const args of [
      ["shards", "directory", "status", "--env", "prod"],
      ["shards", "directory", "status", "--quarantine"],
      ["shards", "directory", "migrate", "--env", "prod", "--yes"],
      ["shards", "directory", "migrate", "--abort", "--yes", "--keep-legacy"],
    ]) {
      const e = await main(args).then(() => null, (x: unknown) => x);
      expect(String(e), args.join(" ")).not.toMatch(/Unknown option/);
    }
    // `--quarantine` reads an environment's registry: with --url it is refused, never answered for another environment.
    for (const args of [
      ["shards", "directory", "status", "--url", "http://127.0.0.1:8787", "--quarantine"],
      ["shards", "directory", "status", "--quarantine", "--env", "prod", "--url", "http://127.0.0.1:8787"],
    ]) {
      await expect(main(args), args.join(" ")).rejects.toThrow("shards directory status --quarantine reads the registry of an environment: pass --env, not --url");
    }
  });

  it("`--kind` is refused by `shards directory`, which scopes nothing by kind, and still taken by `shards ls` (CodeRabbit r4833492316)", async () => {
    for (const args of [
      ["shards", "directory", "status", "--kind", "org"],
      ["shards", "--kind", "org", "directory", "status"],
    ]) {
      await expect(main(args), args.join(" ")).rejects.toThrow("Unknown option '--kind'");
    }
    const e = await main(["shards", "ls", "--kind", "org"]).then(() => null, (x: unknown) => x);
    expect(String(e)).not.toMatch(/Unknown option/);
  });
});
