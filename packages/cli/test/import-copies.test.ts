// `ember export`'s check of the copies against their source (import-copies.ts, #456), over an environment in memory: which rows count, what is
// read for it, and what changes while it reads.
import { DocSetHash } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { copiesLack, LiveCopies, unsourcedLine } from "../src/import-copies.ts";
import type { AdminClient } from "../src/import-convex.ts";

const SOURCE = "global:main";
/**
 * Shards whose copy follows the source as the pull layout's do: only when it is asked to (`pull`), up to what was published `lag` ms ago.
 * A copy keeps the rows of `extra`, which the source never had.
 */
class Environment {
  clock = 1_000_000;
  readonly log: Array<{ at: number; id: string; gone?: boolean }> = [];
  readonly copies = new Map<string, Set<string>>();
  readonly extra = new Map<string, string[]>();
  readonly calls: string[] = [];
  waits: number[] = [];
  lag = 4_000;
  /** What the runtime answers when it cannot read what is published; `old`: one that knows nothing of `pull`. */
  down = false;
  old = false;
  /** Runs before each call. */
  before: (name: string) => void = () => undefined;
  private readonly page: number;
  constructor(ids: string[], shards: string[], page = 1000) {
    for (const id of ids) this.log.push({ at: 0, id });
    for (const s of shards) this.copies.set(s, new Set(ids));
    this.page = page;
  }
  write = (id: string, gone = false) => void this.log.push({ at: this.clock, id, ...(gone ? { gone } : {}) });
  source(at = Infinity): Set<string> {
    const out = new Set<string>();
    for (const e of this.log) if (e.at <= at) e.gone ? out.delete(e.id) : out.add(e.id);
    return out;
  }
  readonly admin = {
    call: async (_method: string, path: string) => {
      const u = new URL(path, "http://x");
      const q = u.searchParams;
      const shard = q.get("shard")!;
      const name = `${u.pathname.split("/").at(-1)} ${shard}`;
      this.before(name);
      this.calls.push(name);
      this.clock += 10;
      let checked: boolean | undefined;
      if (q.get("pull") === "1" && shard !== SOURCE && !this.old) {
        checked = !this.down;
        if (checked) this.copies.set(shard, this.source(this.clock - this.lag));
      }
      const ids = shard === SOURCE ? [...this.source()] : [...this.copies.get(shard)!, ...(this.extra.get(shard) ?? [])];
      const after = Number(q.get("after"));
      const next = after + this.page < ids.length ? after + this.page : null;
      const docs = ids.slice(after, after + this.page).map((_id) => ({ _id }));
      if (name.startsWith("export")) return { docs: docs.map((d) => ({ ...d, _creationTime: this.log.find((x) => x.id === d._id)?.at ?? 0 })), next };
      const h = new DocSetHash();
      for (const d of docs) h.add(d);
      return { count: h.count, sum: h.sum, next, ...(checked === undefined ? {} : { checked }) };
    },
  } as unknown as AdminClient;
  live = () => new LiveCopies(this.admin, { now: () => this.clock, wait: async (ms) => void (this.waits.push(ms), (this.clock += Math.max(0, ms))) });
}
const rows = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);
const shards = (n: number) => Array.from({ length: n }, (_, i) => `org:${i}`);

describe("LiveCopies", () => {
  it("copies that are as their source: one read of the source's hash, none of a row", async () => {
    const e = new Environment(rows(3), shards(3));
    const live = e.live();
    for (const s of shards(3)) expect(await live.check(s, "plans")).toBeNull();
    expect(e.calls).toEqual(["hash global:main", ...shards(3).map((s) => `hash ${s}`)]);
  });

  it("rows written while it reads, at any call, are not missing at the source", async () => {
    const calls = async (at: number | null) => {
      const e = new Environment(rows(3), shards(2));
      e.lag = 0;
      let n = 0;
      e.before = () => {
        if (n++ === at) e.write("new");
      };
      const live = e.live();
      for (const s of shards(2)) expect(await live.check(s, "plans"), `written before call ${at}`).toBeNull();
      // The next shard has it at once, whatever was kept of the source.
      expect(e.waits).toEqual([]);
      return e.calls.length;
    };
    const most = Math.max(...(await Promise.all([null, 0, 1, 2, 3, 4, 5, 6, 7, 8].map(calls))));
    expect(most).toBeLessThan(10);
  });

  it("a deletion that an idle shard has not heard of: it asks its source first, and once more some seconds later if it was only just made", async () => {
    const e = new Environment(rows(3), shards(20));
    e.write("r0", true);
    e.clock += 60_000;
    const live = e.live();
    for (const s of shards(20)) expect(await live.check(s, "plans")).toBeNull();
    expect(e.waits).toEqual([]);
    e.write("r1", true);
    const again = e.live();
    for (const s of shards(20)) expect(await again.check(s, "plans")).toBeNull();
    expect(e.waits).toHaveLength(1);
  });

  it("rows that the source never had: named once the copy has had the time to hear of a deletion, without a wait for every shard", async () => {
    const e = new Environment(rows(3), shards(5));
    for (const s of shards(5)) e.extra.set(s, rows(7).map((x) => `left-${x}`));
    const live = e.live();
    const all: unknown[] = [];
    for (const s of shards(5)) all.push(await live.check(s, "plans"));
    expect(all).toEqual(shards(5).map(() => ({ rows: 7, ids: rows(5).map((x) => `left-${x}`) })));
    expect(e.waits.length).toBeLessThanOrEqual(1);
  });

  it("the source changes at every call: it ends, with the rows that it never had alone", async () => {
    const e = new Environment(rows(3), shards(2));
    e.extra.set("org:0", ["left"]);
    let n = 0;
    e.before = () => (e.write(`w${n++}`), e.write(`w${n - 3}`, true));
    const live = e.live();
    expect(await live.check("org:0", "plans")).toEqual({ rows: 1, ids: ["left"] });
    expect(await live.check("org:1", "plans")).toBeNull();
    expect(e.calls.length).toBeLessThan(30);
  });

  it("the source loses and gains rows all the time: one wait for the rows that it never had, however many shards have them", async () => {
    for (const same of [true, false]) {
      const e = new Environment(rows(3), shards(20));
      for (const s of shards(20)) e.extra.set(s, same ? ["left"] : [`left-${s}`]);
      let n = 0;
      // (Of the row that goes, a copy has heard by then: the deletion is not what this one is about.)
      e.lag = 0;
      e.before = () => (e.write(`w${n++}`), e.write(`w${n - 9}`, true));
      const live = e.live();
      for (const s of shards(20)) expect(await live.check(s, "plans")).toEqual({ rows: 1, ids: [same ? "left" : `left-${s}`] });
      expect(e.waits).toHaveLength(1);
    }
  });

  it("a row that the source got and lost between two reads of it: not named, while a copy may still have it", async () => {
    const e = new Environment(rows(3), shards(3));
    e.extra.set("org:0", ["left"]);
    const live = e.live();
    expect(await live.check("org:0", "plans")).toEqual({ rows: 1, ids: ["left"] });
    e.clock += 60_000;
    e.write("brief");
    e.clock += 5_000;
    e.write("brief", true);
    e.write("other");
    expect(await live.check("org:1", "plans")).toBeNull();
    expect(e.waits).toHaveLength(2);
  });

  it("one insert between two shards costs the source's hash again, not its rows, nor either of them for each shard after", async () => {
    const e = new Environment(rows(5_000), shards(12));
    e.lag = 0;
    let n = 0;
    e.before = () => {
      if (n++ === 8) e.write("new");
    };
    const live = e.live();
    for (const s of shards(12)) expect(await live.check(s, "plans")).toBeNull();
    // Its pages before the insert, and after.
    expect(e.calls.filter((c) => c === "hash global:main")).toHaveLength(5 + 6);
    expect(e.calls.filter((c) => c.startsWith("export"))).toEqual([]);
  });

  it("a copy that cannot ask its source: its rows are named as maybe deleted there, and no wait is spent", async () => {
    const e = new Environment(rows(3), shards(1));
    e.write("r0", true);
    e.clock += 60_000;
    e.down = true;
    const u = await e.live().check("org:0", "plans");
    expect(u).toEqual({ rows: 1, ids: ["r0"], unchecked: true });
    expect(e.waits).toEqual([]);
    expect(unsourcedLine("org:0", "plans", u!, "x")).toContain("are not at the source, global:main (r0), or not any more: the copy is behind, and could not ask global:main for changes just now: x");
    expect(copiesLack([{ name: "org:0", unsourced: { plans: u! } }])).toContain("1 of plans in org:0");
  });

  it("an older runtime, whose idle copies stay behind: named, after one wait", async () => {
    const e = new Environment(rows(3), shards(1));
    e.old = true;
    e.write("r0", true);
    expect(await e.live().check("org:0", "plans")).toEqual({ rows: 1, ids: ["r0"] });
    expect(e.waits).toHaveLength(1);
  });
});
