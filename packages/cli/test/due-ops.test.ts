// `ember due ls | parked | retry` (#247, docs/design/due-indexes.md §10): one shard's due rows for an operator, through the
// command line, against a Worker that answers the admin endpoints as the runtime does
// (packages/runtime/test/due-indexes.test.ts "operations"; the real one end to end: dev-due.test.ts).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { dueIndexArg, parkedLines, shellWord, type DueListed } from "../src/due.ts";
import { main } from "../src/main.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `due-ops-${process.pid}`);
const cwd = process.cwd();
afterAll(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

const T = Date.UTC(2026, 11, 21);
const listed = (o: Partial<DueListed> & Pick<DueListed, "table" | "index">): DueListed => ({
  fn: `${o.table}:due`, binding: `${o.table}.${o.index}#0`, next: null, dueNow: 0, ready: true, retrying: 0, leased: 0, parked: 0, halted: false, deferredUntil: null, delivered: 0, leftDue: 0, threw: 0, bisected: 0, ...o,
});

/** The shard's bindings, and the parked rows of each. */
let due: DueListed[];
let parked: Record<string, string[]>;
let requests: Array<{ method: string; path: string; q: Record<string, string>; body?: unknown }>;
let old: boolean;
let out: string[];

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  process.chdir(dir);
  due = [];
  parked = {};
  requests = [];
  old = false;
  out = [];
  vi.stubEnv("EMBER_ADMIN_TOKEN", "admin");
  vi.spyOn(console, "log").mockImplementation((...x: unknown[]) => void out.push(x.join(" ")));
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.slice("/api/_ember/".length);
    const q = Object.fromEntries(url.searchParams);
    if (path === "capabilities") return Response.json({ ok: true, level: 40, features: ["shards-kinds-all"], directory: { layout: "global" } });
    if (path === "shards") return Response.json({ ok: true, shards: [{ shard: "org:a" }], next: null });
    if (path.startsWith("due") && old) return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
    const body = init?.body ? (JSON.parse(String(init.body)) as { table: string; index: string; ids?: string[] }) : undefined;
    requests.push({ method: init?.method ?? "GET", path, q, ...(body ? { body } : {}) });
    if (path === "due/arm") return Response.json({ ok: true, shard: "org:a", bindings: ["a.b#0"], armed: Number.MAX_SAFE_INTEGER, refused: null, parked: {} });
    if (path === "due") return Response.json({ ok: true, value: due });
    if (path === "due/parked") {
      const all = (parked[`${q.table}.${q.index}`] ?? []).filter((id) => id > (q.cursor ?? ""));
      const page = all.slice(0, Number(q.limit));
      return Response.json({ ok: true, value: { rows: page.map((id) => ({ id, due: T, attempts: 5, lastError: "Error: no mailbox\nat x", parkedAt: T + 1000 })), cursor: all.length > page.length ? page.at(-1) : null } });
    }
    const key = `${body!.table}.${body!.index}`;
    if (!due.some((d) => `${d.table}.${d.index}` === key)) return Response.json({ ok: false, error: { code: "NotFound", message: `${key} is not a .due() index of the deployed schema` } }, { status: 404 });
    const hit = (parked[key] ?? []).filter((id) => !body!.ids || body!.ids.includes(id));
    return Response.json({ ok: true, value: { retried: hit.length } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const run = async (...args: string[]) => {
  out.length = requests.length = 0;
  expect(await main(["due", ...args, "--url", "https://app.example.com"])).toBe(0);
  return out.join("\n");
};
const fails = (...args: string[]) => expect(main(["due", ...args, "--url", "https://app.example.com"])).rejects;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `r${String(i).padStart(5, "0")}`);

describe("ember due ls", () => {
  it("one line per due index: its next time, what is due, and what holds rows back", async () => {
    due = [
      listed({ table: "tasks", index: "by_at", next: T, dueNow: 3, retrying: 1, leased: 2, parked: 4 }),
      listed({ table: "box$items", index: "by_at", halted: true, parked: 1000, dueNow: 10_000 }),
      listed({ table: "mail", index: "by_sent", ready: false }),
    ];
    expect((await run("ls", "--shard", "org:a")).split("\n")).toEqual([
      "tasks.by_at -> tasks:due: next 2026-12-21T00:00:00.000Z; 3 due now, 1 retrying, 2 leased, 4 parked",
      expect.stringMatching(/^box\$items\.by_at -> box\$items:due: next never; 10000 or more due now, .*1000 parked; HALTED: .*ember due parked --shard org:a --index 'box\$items\.by_at'\)/),
      expect.stringMatching(/^mail\.by_sent -> .*; its index is being built/),
    ]);
    expect(JSON.parse(await run("ls", "--shard", "org:a", "--json"))).toEqual(due);
    due = [];
    expect(await run("ls", "--shard", "org:a")).toBe("org:a: the deployed schema has no .due() index");
  });

  it("a next time past what a Date holds (an app's never) is printed, not an error; ember due arm --shard too", async () => {
    due = [listed({ table: "tasks", index: "by_at", next: Number.MAX_SAFE_INTEGER, deferredUntil: Number.MAX_SAFE_INTEGER }), listed({ table: "mail", index: "by_sent", next: -8.64e15 - 1 }), listed({ table: "edge", index: "by_at", next: 8.64e15 })];
    const [tasks, mail, edge] = (await run("ls", "--shard", "org:a")).split("\n");
    expect(tasks).toMatch(/next 9007199254740991 \(past any date\); .*; held until 9007199254740991 \(past any date\)$/);
    expect(mail).toContain("next -8640000000000001 (past any date)");
    expect(edge).toContain("next +275760-09-13T00:00:00.000Z");
    expect(JSON.parse(await run("ls", "--shard", "org:a", "--json"))).toEqual(due);
    expect(await run("arm", "--shard", "org:a")).toBe("org:a: next due 9007199254740991 (past any date)");
  });

  it("the commands it prints survive a shell: a component's index, a shard with a quote or a space", () => {
    for (const s of ["box$items.by_at", "room:it's", "a b", "", "*", "=ls", "~", "`id`", 'x"y', "org:acme"]) expect(spawnSync("/bin/sh", ["-c", `printf %s ${shellWord(s)}`]).stdout.toString(), s).toBe(s);
    expect(shellWord("org:acme")).toBe("org:acme");
    const [line] = parkedLines([{ binding: "box$items.by_at#0", rows: 1, shards: 1, first: ["room:it's"] }], "prod");
    const command = line!.slice(line!.indexOf("ember due retry") + "ember ".length);
    expect(spawnSync("/bin/sh", ["-c", `printf '%s\n' ${command}`]).stdout.toString().trim().split("\n")).toEqual(["due", "retry", "--env", "prod", "--shard", "room:it's", "--index", "box$items.by_at", "--all"]);
  });

  it("refuses a shard the catalog does not have, which asking would create, and says an older runtime has no such endpoint", async () => {
    await fails("ls", "--shard", "org:typo").toThrow(/org:typo is not in the shard catalog/);
    expect(requests).toEqual([]);
    await run("ls", "--shard", "org:typo", "--force");
    old = true;
    await fails("ls", "--shard", "org:a").toThrow(/cannot list or retry due rows .*update @freecorps\/ember-runtime/);
  });
});

describe("ember due parked", () => {
  it("every due index with parked rows, each row with its error, up to --limit over the runtime's pages", async () => {
    due = [listed({ table: "tasks", index: "by_at", parked: 1200 }), listed({ table: "mail", index: "by_sent" })];
    parked = { "tasks.by_at": ids(1200) };
    const some = await run("parked", "--shard", "org:a", "--limit", "2");
    expect(some.split("\n")).toEqual([
      "tasks.by_at: 1200 parked",
      "  r00000  due 2026-12-21T00:00:00.000Z  5 attempts  parked 2026-12-21T00:00:01.000Z  Error: no mailbox",
      expect.stringContaining("r00001"),
      "  ... and 1198 more (--limit)",
    ]);
    const all = JSON.parse(await run("parked", "--shard", "org:a", "--limit", "1100", "--json")) as Array<{ rows: Array<{ id: string }> }>;
    expect(all.map((l) => l.rows.map((r) => r.id))).toEqual([ids(1100)]);
    expect(requests.filter((r) => r.path === "due/parked").map((r) => r.q.limit)).toEqual(["500", "500", "100"]);
    due = [listed({ table: "mail", index: "by_sent" })];
    expect(await run("parked", "--shard", "org:a")).toBe("org:a: no parked row");
    await fails("parked", "--shard", "org:a", "--index", "tasks.by_nothing").toThrow(/tasks\.by_nothing is not a \.due\(\) index of the deployed schema \(mail\.by_sent\)/);
  });
});

describe("ember due retry", () => {
  it("--id is given once per row, as the usage says; a second bare id is refused", async () => {
    due = [listed({ table: "a", index: "b", parked: 2 })];
    await fails("retry", "--shard", "org:a", "--index", "a.b", "--id", "x", "y").toThrow(/\(--all \| --id ID \[--id ID \.\.\.\]\)/);
    out.length = 0;
    await main(["--help"]);
    expect(out.join("\n")).toContain("due retry --shard kind:key --index table.index (--all | --id ID [--id ID ...])");
  });

  it("--all sends no ids; --id sends those, in calls of at most 500, and says which were not parked", async () => {
    due = [listed({ table: "box$items", index: "by_at", parked: 3 })];
    parked = { "box$items.by_at": ids(600) };
    expect(await run("retry", "--shard", "org:a", "--index", "box$items.by_at", "--all")).toBe("org:a: 600 parked rows of box$items.by_at to deliver again");
    expect(requests).toEqual([{ method: "POST", path: "due/retry", q: { unlisted: "1" }, body: { shard: "org:a", table: "box$items", index: "by_at" } }]);
    expect(await run("retry", "--shard", "org:a", "--index", "box$items.by_at", ...ids(600).flatMap((id) => ["--id", id]), "--id", "gone", "--id", "r00000")).toBe("org:a: 600 parked rows of box$items.by_at to deliver again (1 of the ids given is not parked)");
    expect(requests.map((r) => (r.body as { ids: string[] }).ids.length)).toEqual([500, 101]);
    await fails("retry", "--shard", "org:a", "--index", "tasks.by_nothing", "--all").toThrow(/not a \.due\(\) index/);
  });

  it("asks for exactly what it is told: --index, and one of --all and --id", async () => {
    for (const args of [["--all"], ["--index", "a.b"], ["--index", "a.b", "--all", "--id", "x"]]) await fails("retry", "--shard", "org:a", ...args).toThrow(/takes --index and either --all or --id/);
    await fails("retry", "--index", "a.b", "--all").toThrow(/usage/);
    await fails("ls").toThrow(/usage/);
    await fails("ls", "--shard", "org:a", "--all").toThrow(/ember due ls has no --all/);
    await fails("arm", "--shard", "org:a", "--index", "a.b").toThrow(/ember due arm has no --index/);
    await fails("parked", "--shard", "org:a", "--limit", "0").toThrow(/--limit/);
    await fails("nothing", "--shard", "org:a").toThrow(/usage/);
    expect(requests).toEqual([]);
    for (const bad of ["a", ".b", "a."]) expect(() => dueIndexArg(bad)).toThrow(/use table\.index/);
    expect(dueIndexArg("box$items.by_at")).toEqual({ table: "box$items", index: "by_at" });
  });
});
