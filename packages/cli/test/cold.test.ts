// `ember cold` (docs/design/cold-tier.md §7.6): which shards it asks for what, and what it says of the answers. What the shards do is runtime
// `test/cold.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { coldErase, coldRestore, coldStatus, coldVerify, type ColdOptions, type ColdRestoreOptions, type ColdStatusAnswer } from "../src/cold.ts";
import { main } from "../src/main.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 31);
const status = (o: Partial<ColdStatusAnswer> = {}): ColdStatusAnswer => ({
  tables: [{ table: "orders", files: 2, documents: 1500, bytes: 4096, by: "closedAt", from: T0, to: T0 + 30 * DAY }],
  held: { restored: 0, tooLarge: 0 }, deleting: { files: 0, bytes: 0 }, next: null, waitsFor: null, lastError: null, ...o,
});
const none = status({ tables: [] });

type Answer = object | [status: number, code: string, message: string];
/** `answers`: by "GET cold org:a", one after the other, the last one again and again. */
function worker(answers: Record<string, Answer | Answer[]>, shards = ["org:a", "org:b"]) {
  const sent: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    if (body) bodies.push(body);
    const after = body ? Number(body.after) : Number(url.searchParams.get("after"));
    const key = `${url.pathname.slice("/api/_ember/".length)} ${body?.shard ?? url.searchParams.get("shard")}`;
    sent.push(after ? `${key} ${after}` : key);
    const a = answers[key] ?? none;
    const one = Array.isArray(a) && typeof a[0] !== "number" ? ((a.length > 1 ? a.shift() : a[0]) as Answer) : (a as Answer);
    return Array.isArray(one) ? new Response(JSON.stringify({ ok: false, error: { code: one[1], message: one[2] } }), { status: one[0] as number }) : new Response(JSON.stringify({ ok: true, value: one }));
  }) as typeof fetch;
  let at = T0;
  const lines: string[] = [];
  const o: ColdOptions = { target: { url: "https://w.example", adminToken: "adm", fetch: fetchImpl }, catalog: async () => shards, sleep: async (ms) => void (at += ms), now: () => at, log: (l) => lines.push(l) };
  return { sent, bodies, o, out: () => lines.join("\n") };
}

describe("ember cold status", () => {
  it("adds up what the shards have", async () => {
    const w = worker({ "cold org:a": status({ next: T0 + 5 * DAY }), "cold org:b": status({ held: { restored: 2, tooLarge: 1 }, deleting: { files: 1, bytes: 2048 }, waitsFor: "an import", next: T0 + 9 * DAY }) });
    expect(await coldStatus({ ...w.o, kind: null })).toBe(true);
    expect(w.sent.sort()).toEqual(["cold global:main", "cold org:a", "cold org:b"]);
    expect(w.out()).toMatch(/orders +2 +4 +3,000 +8\.0 KiB +2026-01-31 00:00 +2026-03-02 00:00/);
    for (const line of ["next rows leave: 2026-02-05 00:00", "2 groups put back into a shard", "1 group too large", "1 file that no shard reads any more, 2.0 KiB", "1 shard waiting:\n  org:b: for an import"]) expect(w.out()).toContain(line);
  });

  it("fails when old rows cannot leave a shard, or one does not answer", async () => {
    const stuck = worker({ "cold org:a": status({ lastError: "R2 does not have c/x" }) });
    expect([await coldStatus({ ...stuck.o, shard: "org:a" }), stuck.sent, stuck.out()]).toEqual([false, ["cold org:a"], expect.stringContaining("org:a: R2 does not have c/x")]);
    const down = worker({ "cold org:a": [409, "MigrationRefused", "its data does not fit"] });
    expect([await coldStatus({ ...down.o, kind: "org", json: true }), JSON.parse(down.out())]).toEqual([false, { failed: [{ shard: "org:a", error: expect.stringContaining("its data does not fit") }], shards: [{ shard: "org:b", ...none }] }]);
  });

  it("does not make a shard that is not there, and says when the runtime is too old", async () => {
    const w = worker({ "cold org:a": [404, "not_found", "no"] });
    await expect(coldStatus({ ...w.o, shard: "org:typo" })).rejects.toThrow("org:typo is not in the shard catalog");
    expect(w.sent).toEqual([]);
    await expect(coldStatus({ ...w.o, shard: "org:a" })).rejects.toThrow("admin API level 51");
    await expect(coldVerify({ ...w.o, kind: "ogr" })).rejects.toThrow('no shard of kind "ogr"');
  });
});

describe("ember cold verify", () => {
  const page = (o: object = {}) => ({ files: 16, documents: 100, bytes: 1, wrong: [], next: null, ...o });
  it("asks each shard until its last file, and goes on where one failed", async () => {
    const w = worker({ "cold/verify org:a": [page({ next: 16 }), [503, "Unavailable", "try again"], page({ files: 2 })] });
    expect(await coldVerify({ ...w.o, shard: "org:a" })).toBe(true);
    expect(w.sent).toEqual(["cold/verify org:a", "cold/verify org:a 16", "cold/verify org:a 16"]);
    expect(w.out()).toContain("18 files read, with 200 documents: all as they were written");
  });

  it("names each file that is wrong, and does not call all well what it could not read", async () => {
    const w = worker({ "cold/verify org:a": page({ wrong: [{ file: 3, key: "c/x", table: "orders", problem: "R2 does not have it" }] }), "cold/verify org:b": [500, "Error", "no"] });
    expect(await coldVerify({ ...w.o, kind: "org" })).toBe(false);
    expect(w.out()).toContain("1 file wrong\n  org:a: file 3 of orders (c/x): R2 does not have it\n1 shard not done:\n  org:b:");
    const half = worker({ "cold/verify org:a": page(), "cold/verify org:b": [500, "Error", "no"] });
    expect([await coldVerify({ ...half.o, kind: "org" }), half.out()]).toEqual([false, expect.stringContaining("no file wrong among them")]);
  });
});

describe("ember cold restore", () => {
  const some = (o: object = {}) => ({ groups: 1, documents: 5, moved: 0, next: null, ...o });
  const restore = (w: ReturnType<typeof worker>, o: Partial<ColdRestoreOptions> = {}) => coldRestore({ ...w.o, shard: "org:a", which: { table: "orders", from: T0, to: T0 + DAY }, ...o });

  it("says what it will do, asks, and goes through the files", async () => {
    const w = worker({ "cold org:a": status(), "cold/restore org:a": [some({ next: 2 }), some({ moved: 1 })] });
    let asked = "";
    expect(await restore(w, { confirm: async (q) => ((asked = q), expect(w.sent).toEqual(["cold org:a"]), true) })).toBe(true);
    expect(asked).toBe("Put the groups of orders from 2026-01-31 00:00 to 2026-02-01 00:00 (UTC) back into org:a?");
    expect(w.bodies).toEqual([0, 2].map((after) => ({ shard: "org:a", table: "orders", from: T0, to: T0 + DAY, holdMs: 7 * DAY, after })));
    expect(w.out()).toContain("10 documents in 2 groups back in org:a, until 2026-02-07 00:00 (UTC)\n1 document got another _creationTime");
  });

  it("puts nothing back without a yes, or where there is nothing", async () => {
    const w = worker({ "cold org:a": status() });
    expect(await restore(w, { confirm: async () => false })).toBe(false);
    expect(await restore(w, { which: { table: "other", from: 1, to: 2 }, confirm: async () => expect.unreachable() })).toBe(false);
    await expect(restore(w, { json: true })).rejects.toThrow("--json needs --yes");
    await expect(restore(w, { shard: "org:typo", yes: true })).rejects.toThrow("not in the shard catalog");
    expect(w.bodies).toEqual([]);
    const nothing = worker({ "cold/restore org:a": some({ groups: 0, documents: 0 }) });
    expect([await restore(nothing, { yes: true, which: { id: "x" } }), nothing.out()]).toEqual([false, expect.stringContaining("nothing of it is in R2")]);
    expect(nothing.bodies).toMatchObject([{ id: "x" }]);
    const here = worker({ "cold org:a": none, "cold/restore org:a": some({ groups: 0, documents: 0, held: "orders_1" }) });
    expect([await restore(here, { which: { id: "x" }, confirm: async () => true }), here.out()]).toEqual([true, expect.stringContaining("orders_1 had not left org:a, or was back already: its group stays, and may be changed, until 2026-02-07")]);
    expect(here.out()).toContain("org:a has no old rows in R2. A group that has not left yet stays until 2026-02-07");
  });

  it("says what is back when it fails on the way", async () => {
    const w = worker({ "cold/restore org:a": [some({ next: 2 }), [503, "Unavailable", "a restore goes first"]] });
    await expect(restore(w, { yes: true })).rejects.toThrow("a restore goes first");
    expect(w.out()).toContain("5 documents in 1 group are back; the same command goes on");
  });
});

describe("ember cold erase", () => {
  const some = (o: object = {}) => ({ groups: 1, documents: 5, next: null, ...o });
  it("says that there is no way back, asks, and goes through the files", async () => {
    const w = worker({ "cold org:a": status(), "cold/erase org:a": [some({ next: 2 }), some()] });
    let asked = "";
    const erase = (o: object) => coldErase({ ...w.o, shard: "org:a", which: { all: true }, ...o });
    expect([await erase({ confirm: async () => false }), w.bodies]).toEqual([false, []]);
    expect(await erase({ confirm: async (q: string) => ((asked = q), true) })).toBe(true);
    expect(asked).toBe("Erase every old row from the archive of org:a?");
    expect(w.bodies).toEqual([0, 2].map((after) => ({ shard: "org:a", all: true, after })));
    expect(w.out()).toContain("No command brings back what is erased");
    expect(w.out()).toContain("10 documents in 2 groups erased from the archive of org:a");
    await expect(erase({ json: true })).rejects.toThrow("--json needs --yes");
    await expect(erase({ shard: "org:typo", yes: true })).rejects.toThrow("not in the shard catalog");
  });

  it("says what is gone when it fails on the way, and which runtime it needs", async () => {
    const w = worker({ "cold/erase org:a": [some({ next: 2 }), [503, "Unavailable", "a restore goes first"]], "cold/erase org:b": [404, "not_found", "no"] });
    await expect(coldErase({ ...w.o, shard: "org:a", which: { id: "x" }, yes: true })).rejects.toThrow("a restore goes first");
    expect(w.out()).toContain("5 documents in 1 group are erased; the same command goes on");
    await expect(coldErase({ ...w.o, shard: "org:b", which: { id: "x" }, yes: true })).rejects.toThrow("admin API level 52");
  });
});

describe("ember cold erase, when R2 does not have a file as it was written", () => {
  const damaged = { file: 1, key: "c/a", table: "orders", problem: "R2 does not have it", documents: 7 };
  const files = () => [{ groups: 0, documents: 0, next: 1, damaged }, { groups: 1, documents: 5, next: null }];
  it("goes on with the others, and says that some of it may still be there", async () => {
    const w = worker({ "cold/erase org:a": files() });
    expect(await coldErase({ ...w.o, shard: "org:a", which: { table: "orders", from: 0, to: 1 }, yes: true })).toBe(false);
    expect(w.sent).toEqual(["cold/erase org:a", "cold/erase org:a 1"]);
    expect(w.out()).toBe("5 documents in 1 group erased from the archive of org:a\n1 file not in R2 as written, of which nothing was erased (--all lets go of them whole):\n  file 1 of orders (c/a): R2 does not have it");
  });

  it("has nothing left with --all, nor where there was nothing", async () => {
    const w = worker({ "cold/erase org:a": files(), "cold/erase org:b": { groups: 0, documents: 0, next: null } });
    const erase = (shard: string, o: object = {}) => coldErase({ ...w.o, shard, which: { all: true }, yes: true, ...o });
    expect(await erase("org:a")).toBe(true);
    expect(w.out()).toContain("1 file not in R2 as written, which the shard has let go of with the 7 documents that they had:\n  file 1 of orders");
    expect([await erase("org:b"), await erase("org:b", { yes: false })]).toEqual([true, true]);
    expect(w.out().split("\n").slice(-2)).toEqual(["org:b has no old rows in R2", "org:b has no old rows in R2"]);
    expect([await erase("org:b", { json: true }), JSON.parse(w.out().slice(w.out().lastIndexOf("\n{")))]).toEqual([true, { shard: "org:b", groups: 0, documents: 0, damaged: [] }]);
    expect(await erase("org:b", { which: { id: "x" } })).toBe(false);
  });
});

describe("the command line", () => {
  it("takes one way to say which shards, and which rows", async () => {
    vi.stubEnv("EMBER_ADMIN_TOKEN", "");
    try {
      const line = (s: string) => main(["cold", ...s.split(" ").filter(Boolean)]);
      for (const s of ["", "status", "status org:a --all", "status org:a --yes", "verify --kind= ", "restore", "restore org:a", "restore org:a --table t --from 2026-01-01", "restore org:a --id x --table t", "restore org:a --id x --all", "status --all --force", "erase org:a", "erase --all", "erase org:a --all --id x", "erase org:a --all --table t", "erase org:a --id x --for 7d", "wipe org:a"]) await expect(line(s), s).rejects.toThrow("usage: ember cold");
      await expect(line("restore org:a --table t --from 2026-01-01T10:00 --to 2026-01-02")).rejects.toThrow("--from: expected a day");
      await expect(line("restore org:a --table t --from 2026-01-01 --to 2026-02-31")).rejects.toThrow("--to: expected a day");
      await expect(line("restore org:a --table t --from 2026-01-02 --to 2026-01-02")).rejects.toThrow("--from has to be before --to");
      for (const s of ["status --all", "verify org:a --force", "erase org:a --all", "erase org:a --id x", "restore org:a --table t --from 2026-01-01 --to 2026-01-02T00:00Z --for 2d"]) await expect(line(s), s).rejects.toThrow("set EMBER_ADMIN_TOKEN");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
