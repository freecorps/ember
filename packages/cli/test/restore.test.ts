import { describe, expect, it } from "vitest";
import { parseRestoreTarget, PITR_RETENTION_MS, resolveBookmark, resolveDeployPoint, restoreCommand, type BookmarkRow } from "../src/restore.ts";

const NOW = Date.parse("2026-11-05T12:00:00Z");
const H = 3_600_000;
const bm = (n: number) => `00000000-${n.toString(16).padStart(8, "0")}-00005119-${"ab".repeat(16)}`;
const rows: BookmarkRow[] = [
  { id: 1, at: NOW - 40 * 24 * H, bookmark: bm(1), reason: "migrate" },
  { id: 2, at: NOW - 10 * H, bookmark: bm(2), reason: "deploy:aaaa1111-0000" },
  { id: 3, at: NOW - 9 * H, bookmark: bm(3), reason: "hourly" },
  { id: 4, at: NOW - 3 * H, bookmark: bm(4), reason: "deploy:bbbb2222-0000" },
  { id: 5, at: NOW - 2 * H, bookmark: bm(5), reason: "hourly" },
];

describe("restore targets", () => {
  it("parses bookmarks, deploys, ISO, epoch and relative times", () => {
    expect(parseRestoreTarget(bm(9), NOW)).toEqual({ kind: "bookmark", bookmark: bm(9) });
    expect(parseRestoreTarget("deploy:AAAA1111", NOW)).toEqual({ kind: "deploy", version: "aaaa1111" });
    expect(parseRestoreTarget("-90m", NOW)).toEqual({ kind: "time", at: NOW - 90 * 60_000 });
    expect(parseRestoreTarget("-1d", NOW)).toEqual({ kind: "time", at: NOW - 24 * H });
    expect(parseRestoreTarget("2026-11-05T10:00:00Z", NOW)).toEqual({ kind: "time", at: NOW - 2 * H });
    expect(parseRestoreTarget(String(NOW - 5), NOW)).toEqual({ kind: "time", at: NOW - 5 });
    expect(() => parseRestoreTarget("yesterday", NOW)).toThrow(/cannot parse/);
    expect(() => parseRestoreTarget("deploy:x", NOW)).toThrow(/invalid deploy/);
  });

  it("time → newest recorded bookmark at or before it; refuses the future and the 30-day edge", () => {
    expect(resolveBookmark(rows, { kind: "time", at: NOW - 2.5 * H }, NOW)).toMatchObject({ ok: true, bookmark: bm(4), exact: false });
    expect(resolveBookmark(rows, { kind: "time", at: NOW - 2 * H }, NOW)).toMatchObject({ ok: true, bookmark: bm(5), exact: true });
    expect(resolveBookmark(rows, { kind: "time", at: NOW + 1 }, NOW)).toMatchObject({ ok: false, code: "not_found" });
    expect(resolveBookmark(rows, { kind: "time", at: NOW - 31 * 24 * H }, NOW)).toMatchObject({ ok: false, code: "expired" });
    // Inside the window, but the only older bookmark is outside it.
    expect(resolveBookmark(rows, { kind: "time", at: NOW - 20 * 24 * H }, NOW)).toMatchObject({ ok: false, code: "expired" });
    expect(resolveBookmark(rows, { kind: "bookmark", bookmark: bm(1) }, NOW)).toMatchObject({ ok: false, code: "expired" });
    expect(resolveBookmark(rows, { kind: "bookmark", bookmark: bm(42) }, NOW)).toMatchObject({ ok: true, at: null });
  });

  it("deploy → that version's boot bookmark, refusing ambiguous prefixes", () => {
    expect(resolveBookmark(rows, { kind: "deploy", version: "bbbb" }, NOW)).toMatchObject({ ok: true, bookmark: bm(4), reason: "deploy:bbbb2222-0000" });
    const amb = [...rows, { id: 6, at: NOW - H, bookmark: bm(6), reason: "deploy:bbbb9999" }];
    expect(resolveBookmark(amb, { kind: "deploy", version: "bbbb" }, NOW)).toMatchObject({ ok: false, code: "ambiguous" });
    expect(resolveBookmark(rows, { kind: "deploy", version: "cccc" }, NOW)).toMatchObject({ ok: false, code: "not_found" });
  });

  it("all shards to a deploy point: own bookmark, else the first boot after it, else already there", () => {
    // The shard never booted under cccc (deployed 5 h ago): its first boot after = deploy:bbbb (3 h ago).
    expect(resolveDeployPoint(rows, "cccc", NOW - 5 * H, NOW)).toMatchObject({ ok: true, bookmark: bm(4), exact: false });
    expect(resolveDeployPoint(rows, "cccc", NOW - H, NOW)).toMatchObject({ ok: true, skip: true });
    expect(resolveDeployPoint(rows, "aaaa", null, NOW)).toMatchObject({ ok: true, bookmark: bm(2) });
    expect(resolveDeployPoint(rows, "cccc", null, NOW)).toMatchObject({ ok: false, code: "not_found" });
  });

  it("a deploy row kept under a newer id by a restore is still found by its time, not its id", () => {
    // After a restore the runtime keeps a row whose id went to another row under a new id: older than its id says.
    const kept: BookmarkRow[] = [
      { id: 1, at: NOW - 10 * H, bookmark: bm(1), reason: "deploy:aaaa1111-0000" },
      { id: 2, at: NOW - 2 * H, bookmark: bm(2), reason: "deploy:cccc3333-0000" },
      { id: 3, at: NOW - 6 * H, bookmark: bm(3), reason: "deploy:bbbb2222-0000" },
    ];
    expect(resolveDeployPoint(kept, "bbbb", NOW - 6 * H, NOW)).toMatchObject({ ok: true, bookmark: bm(3), exact: true });
    // The first boot since a deploy 7 h ago is bbbb (6 h ago), not cccc, whatever their ids.
    expect(resolveDeployPoint(kept, "dddd", NOW - 7 * H, NOW)).toMatchObject({ ok: true, bookmark: bm(3), exact: false });
  });

  it("deploy point: the oldest boot record that is X or after X went live, refusing gaps instead of guessing", () => {
    const T = NOW - 5 * H;
    const row = (id: number, at: number, reason: string, bookmark = bm(id)): BookmarkRow => ({ id, at, bookmark, reason });
    // A shard created under X records deploy:X (empty state) on its first boot: restoring wipes what it wrote under X.
    const fresh = [row(1, T + 60_000, "deploy:cccc"), row(2, T + 60_000, "migrate"), row(3, T + H, "hourly")];
    expect(resolveDeployPoint(fresh, "cccc", T, NOW)).toMatchObject({ ok: true, bookmark: bm(1), exact: true });
    // Bugbot on #6: the same shard as recorded by the old runtime (no boot record): activity after X went live and no
    // boot record → refuse. The old resolver skipped it ("already in that state") and kept every write under X.
    expect(resolveDeployPoint([row(2, T + 60_000, "migrate"), row(3, T + H, "hourly")], "cccc", T, NOW)).toMatchObject({ ok: false, code: "not_found" });
    // Mira on #6: hourly/manual rows after X went live but before the next boot record → refuse, never resolve past them.
    const gap = [row(1, T - H, "deploy:bbbb2222"), row(2, T + H, "hourly"), row(3, T + 2 * H, "deploy:dddd")];
    expect(resolveDeployPoint(gap, "cccc", T, NOW)).toMatchObject({ ok: false, code: "not_found", message: expect.stringMatching(/^hourly .* restore this shard by time/) });
    // Writes before X went live are kept: the target is not "the newest bookmark at or before deployedAt".
    const before = [row(1, T - 3 * H, "migrate"), row(2, T - 2 * H, "hourly"), row(3, T + 2 * H, "deploy:dddd")];
    expect(resolveDeployPoint(before, "cccc", T, NOW)).toMatchObject({ ok: true, bookmark: bm(3), exact: false, reason: "deploy:dddd (first boot since deploy:cccc)" });
    // A boot whose bookmark could not be taken → refuse.
    expect(resolveDeployPoint([row(1, T + H, "deploy-missed:cccc", "")], "cccc", T, NOW)).toMatchObject({ ok: false, code: "not_found" });
    expect(resolveBookmark([row(1, T + H, "deploy-missed:cccc", "")], { kind: "time", at: NOW }, NOW)).toMatchObject({ ok: false, code: "not_found" });
    // X rolled back to later (X, Y, X again): the first time X went live wins.
    const rolled = [row(1, T + 60_000, "deploy:cccc"), row(2, T + 2 * H, "deploy:dddd"), row(3, T + 3 * H, "deploy:cccc")];
    expect(resolveDeployPoint(rolled, "cccc", T, NOW)).toMatchObject({ ok: true, bookmark: bm(1) });
    // A shard that booted under Y only, then got X again in a rollback: its first boot after X went live (Y).
    expect(resolveDeployPoint(rolled.slice(1), "cccc", T, NOW)).toMatchObject({ ok: true, bookmark: bm(2), exact: false });
    expect(PITR_RETENTION_MS).toBe(30 * 24 * H);
  });
});

function fakeAdmin(shards: Record<string, BookmarkRow[]>, ahead: string[] = []) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path: u.pathname, ...(body ? { body } : {}) });
    if ((init?.headers as Record<string, string>).authorization !== "Bearer adm") return new Response(JSON.stringify({ ok: false, error: { code: "unauthenticated", message: "x" } }), { status: 401 });
    if (u.pathname === "/api/_ember/bookmarks") return Response.json({ ok: true, bookmarks: shards[u.searchParams.get("shard")!] ?? [], now: NOW });
    if (u.pathname === "/api/_ember/status") {
      const shard = u.searchParams.get("shard")!;
      return Response.json({ ok: true, shards: [{ shard, migrationError: ahead.includes(shard) ? { code: "RuntimeSchemaTooNew" } : null }] });
    }
    if (u.pathname === "/api/_ember/restore") return Response.json({ ok: true, shard: body.shard, restoredTo: body.bookmark, undo: `00000001-ffffffff-00005119-${"cd".repeat(16)}`, version: 3, epoch: "e2", schemaVersion: "abc" });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("restoreCommand", () => {
  it("lists, confirms, restores one shard and prints the undo bookmark", async () => {
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows });
    const lines: string[] = [];
    const base = { url: "https://x.example", adminToken: "adm", fetch: fetchImpl, now: () => NOW, log: (l: string) => lines.push(l) };
    await restoreCommand({ ...base, shard: "chat:a", list: true });
    expect(lines.join("\n")).toMatch(/5 bookmark\(s\)[\s\S]*migrate.*\(expired\)[\s\S]*deploy:bbbb2222-0000/);

    lines.length = 0;
    let asked = "";
    const none = await restoreCommand({ ...base, shard: "chat:a", to: "-150m", confirm: async (q) => ((asked = q), false) });
    expect(none).toEqual([]);
    expect(asked).toBe("Restore chat:a?");
    expect(calls.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);

    lines.length = 0;
    const done = await restoreCommand({ ...base, shard: "chat:a", to: "deploy:bbbb", yes: true });
    expect(done[0]!.undo).toMatch(/^00000001-ffffffff/);
    expect(calls.find((c) => c.path === "/api/_ember/restore")?.body).toEqual({ shard: "chat:a", bookmark: bm(4) });
    expect(lines.join("\n")).toContain(`undo: ember restore --shard chat:a --to 00000001-ffffffff-00005119-${"cd".repeat(16)} --yes`);
  });

  it("--shard --to deploy:X uses the same deploy point as --all (first boot after X went live)", async () => {
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows });
    const base = { url: "https://x.example", adminToken: "adm", fetch: fetchImpl, now: () => NOW, log: () => {}, yes: true };
    await restoreCommand({ ...base, shard: "chat:a", to: "deploy:cccc", deployTime: async () => NOW - 5 * H });
    expect(calls.find((c) => c.path === "/api/_ember/restore")?.body).toEqual({ shard: "chat:a", bookmark: bm(4) });
    // Unknown deploy time (registry unreachable): a shard without its own deploy:cccc row is refused.
    await expect(restoreCommand({ ...base, shard: "chat:a", to: "deploy:cccc", deployTime: async () => Promise.reject(new Error("no registry")) })).rejects.toThrow(/no bookmark for deploy:cccc/);
  });

  it("says whether the shard's copies of Better Auth's rows came again", async () => {
    const answered = async (copies: string | undefined, o: { all?: boolean } = {}) => {
      const { fetchImpl } = fakeAdmin({ "chat:a": rows, "chat:b": rows });
      const lines: string[] = [];
      const withCopies = (async (input: string | URL, init?: RequestInit) => {
        const res = await fetchImpl(input, init);
        return new URL(String(input)).pathname === "/api/_ember/restore" ? Response.json({ ...((await res.json()) as object), ...(copies ? { copies } : {}) }) : res;
      }) as typeof fetch;
      const base = { url: "https://x.example", adminToken: "adm", fetch: withCopies, log: (l: string) => void lines.push(l), now: () => NOW, yes: true };
      if (o.all) await restoreCommand({ ...base, all: true, to: "deploy:bbbb", catalog: async () => ["chat:a", "chat:b"], deployTime: async () => NOW - 3 * H });
      else await restoreCommand({ ...base, shard: "chat:a", to: "deploy:bbbb" });
      return lines.join("\n");
    };
    expect(await answered("fresh")).toContain("its copies of Better Auth's rows (auth:*) are up to date again");
    expect(await answered("waiting")).toMatch(/warning: chat:a: the copies .* still as they were at the bookmark.*replicas\/resync \{"shard":"chat:a","source":"auth"\}/);
    expect(await answered("waiting", { all: true })).toContain("warning: chat:a, chat:b: the copies");
    // No such copy, or a runtime from before this.
    expect(await answered(undefined)).not.toContain("auth:*");
  });

  it("--all restores every catalog shard to a deploy point and refuses when one cannot", async () => {
    const other: BookmarkRow[] = [{ id: 1, at: NOW - H, bookmark: bm(7), reason: "deploy:dddd" }];
    const quiet: BookmarkRow[] = [{ id: 1, at: NOW - 20 * H, bookmark: bm(8), reason: "deploy:0000" }];
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows, "chat:b": other, "chat:c": quiet });
    const lines: string[] = [];
    const base = { url: "https://x.example", adminToken: "adm", fetch: fetchImpl, now: () => NOW, log: (l: string) => lines.push(l), yes: true };
    const done = await restoreCommand({ ...base, all: true, to: "deploy:bbbb", catalog: async () => ["chat:a", "chat:b", "chat:c"], deployTime: async () => NOW - 3 * H });
    expect(done.map((d) => d.shard).sort()).toEqual(["chat:a", "chat:b"]);
    const restored = calls.filter((c) => c.path === "/api/_ember/restore").map((c) => [c.body.shard, c.body.bookmark]);
    expect(restored.sort()).toEqual([["chat:a", bm(4)], ["chat:b", bm(7)]]);
    expect(lines.join("\n")).toMatch(/chat:c\s+skip: no boot since that deploy/);

    // A shard whose only bookmarks are too old blocks the whole plan before anything changes.
    const { calls: c2, fetchImpl: f2 } = fakeAdmin({ "chat:a": rows, "chat:z": [] });
    await expect(restoreCommand({ ...base, fetch: f2, all: true, to: "-1h", catalog: async () => ["chat:a", "chat:z"] })).rejects.toThrow(/cannot be restored/);
    expect(c2.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);
  });

  it("a shard refused by RuntimeSchemaTooNew needs --discard-newer, says what it discards, and sends discardNewer", async () => {
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows, "chat:b": rows }, ["chat:a"]);
    const lines: string[] = [];
    const base = { url: "https://x.example", adminToken: "adm", fetch: fetchImpl, now: () => NOW, log: (l: string) => lines.push(l) };
    // Without the flag: refused before asking anything, nothing restored.
    await expect(restoreCommand({ ...base, shard: "chat:a", to: "deploy:bbbb", yes: true })).rejects.toThrow(/RuntimeSchemaTooNew[\s\S]*--discard-newer/);
    expect(calls.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);
    // With it: the cost is printed, the prompt says so, and the endpoint gets discardNewer.
    let asked = "";
    await restoreCommand({ ...base, shard: "chat:a", to: "deploy:bbbb", discardNewer: true, confirm: async (q) => ((asked = q), false) });
    expect(asked).toBe("Restore chat:a and discard what the newer runtime wrote?");
    expect(lines.join("\n")).toMatch(/DISCARDS everything written after that point/);
    const done = await restoreCommand({ ...base, shard: "chat:a", to: "deploy:bbbb", discardNewer: true, yes: true });
    expect(done).toHaveLength(1);
    expect(calls.find((c) => c.path === "/api/_ember/restore")?.body).toEqual({ shard: "chat:a", bookmark: bm(4), discardNewer: true });
    // --all: an ahead shard blocks the plan without the flag; with it, it is marked in the plan.
    await expect(restoreCommand({ ...base, all: true, to: "deploy:bbbb", yes: true, catalog: async () => ["chat:a", "chat:b"], deployTime: async () => NOW - 3 * H })).rejects.toThrow(/cannot be restored/);
    lines.length = 0;
    const all = await restoreCommand({ ...base, all: true, to: "deploy:bbbb", yes: true, discardNewer: true, catalog: async () => ["chat:a", "chat:b"], deployTime: async () => NOW - 3 * H });
    expect(all.map((r) => r.shard).sort()).toEqual(["chat:a", "chat:b"]);
    expect(lines.join("\n")).toMatch(/chat:a\s+restore .*refused by RuntimeSchemaTooNew/);
    // The flag reaches the shards the plan marked, not every shard of --all.
    const sent = calls.filter((c) => c.path === "/api/_ember/restore").slice(-2).map((c) => c.body);
    expect(sent.find((b) => b.shard === "chat:a")).toMatchObject({ discardNewer: true });
    expect(sent.find((b) => b.shard === "chat:b")).not.toHaveProperty("discardNewer");
  });

  it("--all plans nothing when a shard's status cannot be read", async () => {
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows, "chat:b": rows });
    const noStatus = (async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/_ember/status" && new URL(String(input)).searchParams.get("shard") === "chat:b" ? new Response("{}", { status: 503 }) : fetchImpl(input, init)) as typeof fetch;
    const lines: string[] = [];
    const o = { url: "https://x.example", adminToken: "adm", fetch: noStatus, now: () => NOW, log: (l: string) => lines.push(l), all: true, to: "deploy:bbbb", yes: true, discardNewer: true, catalog: async () => ["chat:a", "chat:b"], deployTime: async () => NOW - 3 * H };
    await expect(restoreCommand(o)).rejects.toThrow(/cannot be restored/);
    expect(lines.join("\n")).toMatch(/chat:b\s+cannot restore: could not read the shard's status/);
    expect(calls.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);
  });

  it("--discard-newer on one shard needs its status: without it nothing is sent", async () => {
    const { calls, fetchImpl } = fakeAdmin({ "chat:a": rows }, ["chat:a"]);
    const noStatus = (async (input: string | URL, init?: RequestInit) => (new URL(String(input)).pathname === "/api/_ember/status" ? new Response("{}", { status: 503 }) : fetchImpl(input, init))) as typeof fetch;
    const base = { url: "https://x.example", adminToken: "adm", fetch: noStatus, now: () => NOW, log: () => {}, shard: "chat:a", to: "deploy:bbbb", yes: true };
    await expect(restoreCommand({ ...base, discardNewer: true })).rejects.toThrow(/could not read the shard's status/);
    expect(calls.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);
    // Without the flag nothing is discarded either way (the endpoint refuses a refused shard): the restore is attempted.
    await restoreCommand(base);
    expect(calls.filter((c) => c.path === "/api/_ember/restore").map((c) => c.body)).toEqual([{ shard: "chat:a", bookmark: bm(4) }]);
  });

  it("a raw bookmark with --discard-newer restores even when the refused shard cannot list its bookmarks", async () => {
    const { calls, fetchImpl } = fakeAdmin({}, ["chat:a"]);
    const unlistable = (async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/_ember/bookmarks"
        ? new Response(JSON.stringify({ ok: false, error: { code: "RuntimeSchemaTooNew", message: "no such column: reason" } }), { status: 409 })
        : fetchImpl(input, init)) as typeof fetch;
    const lines: string[] = [];
    const base = { url: "https://x.example", adminToken: "adm", fetch: unlistable, now: () => NOW, log: (l: string) => lines.push(l), shard: "chat:a", yes: true };
    // A deploy target needs the list; so does a raw bookmark without the flag.
    await expect(restoreCommand({ ...base, to: "deploy:bbbb", discardNewer: true })).rejects.toThrow(/RuntimeSchemaTooNew/);
    await expect(restoreCommand({ ...base, to: bm(4) })).rejects.toThrow(/RuntimeSchemaTooNew/);
    expect(calls.filter((c) => c.path === "/api/_ember/restore")).toHaveLength(0);
    await restoreCommand({ ...base, to: bm(4), discardNewer: true });
    expect(calls.find((c) => c.path === "/api/_ember/restore")?.body).toEqual({ shard: "chat:a", bookmark: bm(4), discardNewer: true });
    expect(lines.join("\n")).toMatch(/bookmarks cannot be listed/);
  });

  /** The runtime of `fakeAdmin`, whose catalog does not list `old:a`, of a kind that the app no longer declares: it refuses the name, but for `?unlisted=1` (#1156). */
  function forgetful() {
    const { calls, fetchImpl } = fakeAdmin({ "global:main": rows, "chat:a": rows, "old:a": rows });
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const shard = u.searchParams.get("shard") ?? (init?.body ? (JSON.parse(String(init.body)) as { shard: string }).shard : "");
      if (shard === "old:a" && u.searchParams.get("unlisted") !== "1") return Response.json({ ok: false, error: { code: "bad_shard", message: `no shard "old:a": unlisted=1 in the query opens it (CLI: --unlisted)` } }, { status: 400 });
      return fetchImpl(input, init);
    }) as typeof globalThis.fetch;
    const lines: string[] = [];
    return { restored: () => calls.filter((c) => c.path === "/api/_ember/restore").map((c) => c.body.shard as string), lines, base: { url: "https://x.example", adminToken: "adm", fetch, now: () => NOW, log: (l: string) => lines.push(l), yes: true } };
  }

  it("--all restores a shard that the registry lists and the runtime's catalog does not: one refused would stop them all", async () => {
    const f = forgetful();
    const done = await restoreCommand({ ...f.base, all: true, to: "-150m", catalog: async () => ["global:main", "chat:a", "old:a"] });
    expect([done.length, f.restored().sort()]).toEqual([3, ["chat:a", "global:main", "old:a"]]);
    // The command that undoes it is refused without the flag.
    expect(f.lines.find((l) => l.includes("restored old:a"))).toMatch(/--shard old:a --to \S+ --yes --unlisted$/);
  });

  it("--shard is refused with the way out, and --unlisted takes it", async () => {
    const f = forgetful();
    await expect(restoreCommand({ ...f.base, shard: "old:a", to: "-150m" })).rejects.toThrow(/bad_shard.*--unlisted/);
    expect(f.restored()).toEqual([]);
    await restoreCommand({ ...f.base, shard: "old:a", unlisted: true, to: "-150m" });
    expect(f.restored()).toEqual(["old:a"]);
  });
});
