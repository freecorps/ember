// The parts of a staged import (#223, docs/design/import-at-scale.md) on their own: a plan's files, the window of requests, how a request
// is repeated, and what a run says and does about a plan. The import as a whole: import-model.test.ts, import-convex-stops.test.ts.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defineImport, defineSchema, defineShard, defineTable, makeConvexId, seededRandom, v } from "@freecorps/ember-server";
import type { Project } from "../src/config.ts";
import { AdminClient, hashTables, importConvex, type ConvexImportOptions } from "../src/import-convex.ts";
import type { OutBody } from "../src/import-bodies.ts";
import { Window } from "../src/import-load.ts";
import { Buffers, dropSpare, partsFor, PlanWriter, readRefs, sortCost, sortPart, writeRefs, type PlannedDoc, type PlanPart, type SortedPart } from "../src/import-plan.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-plan-${process.pid}`);
beforeAll(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

describe("the files of a plan", () => {
  const dir = join(root, "plan");
  const r = seededRandom(3);
  const body = (text: string): OutBody => ({ id: `b-${text}`, size: Buffer.byteLength(text), text: true, table: "t", createdAt: 0, content: () => new TextEncoder().encode(text) });
  const docs = Array.from({ length: 3000 }, (_, i) => {
    const doc = { _id: `d${Math.floor(r() * 1e9)}`, n: i, text: i % 7 ? "x" : "a\u2028b\u2029c\td\ne\ud800 é" };
    return { shard: `org:${Math.floor(r() * 40)}`, table: Math.floor(r() * 3), ct: i % 50 ? Math.floor(r() * 20) + 0.25 : null, id: doc._id, line: i + 1, json: i % 11 ? JSON.stringify(doc) : "", bodies: i % 13 ? [] : [body(`one of ${i}`), body(`é${i}`)] };
  });
  const write = (parts: number): PlanPart[] => {
    const w = new PlanWriter(dir, parts);
    for (const { bodies, ...d } of docs) w.add(d, bodies);
    return w.finish();
  };
  const read = async (parts: PlanPart[], most?: number) => {
    const out: PlannedDoc[][] = [];
    for (const [n, p] of parts.entries()) {
      const s = await sortPart(dir, n, p, most);
      const all: PlannedDoc[] = [];
      for await (const d of s.docs()) all.push(d);
      out.push(all);
      s.close();
    }
    return out;
  };

  it("give each part back in order, whole, however small the pieces are that it is sorted in", async () => {
    const parts = write(5);
    const whole = await read(parts);
    const key = (d: PlannedDoc) => [d.shard, d.table, d.ct ?? -1, d.id] as const;
    const before = (a: PlannedDoc, b: PlannedDoc) => {
      const [x, y] = [key(a), key(b)];
      const i = x.findIndex((k, j) => k !== y[j]);
      return i < 0 || x[i]! < y[i]!;
    };
    for (const part of whole) expect(part.every((d, i) => i === 0 || before(part[i - 1]!, d))).toBe(true);
    // A shard is in one part.
    const homes = new Map<string, Set<number>>();
    for (const [n, part] of whole.entries()) for (const d of part) homes.set(d.shard, (homes.get(d.shard) ?? new Set()).add(n));
    expect([...homes.values()].every((x) => x.size === 1)).toBe(true);
    const text = async (all: PlannedDoc[][]) => Promise.all(all.flat().map(async (d) => [d.line, d.json, await Promise.all(d.bodies.map(async (b) => [b.id, b.size, new TextDecoder().decode(await b.content())]))]));
    const got = await text(whole);
    expect([...got].sort((a, b) => (a[0] as number) - (b[0] as number))).toEqual(await text([docs as unknown as PlannedDoc[]]));
    expect(await text(await read(parts, 5000))).toEqual(got);
    expect(readdirSync(dir).filter((f) => f.includes("sorted"))).toEqual([]);
  });

  it("are refused before their first document when a byte of them is another", async () => {
    const parts = write(1);
    for (const most of [undefined, 5000]) {
      const path = join(dir, "0");
      const good = readFileSync(path);
      const bad = Buffer.from(good);
      bad[good.length >> 1]! ^= 1;
      writeFileSync(path, bad);
      await expect(sortPart(dir, 0, parts[0]!, most)).rejects.toThrow(/is damaged/);
      writeFileSync(path, good.subarray(0, -1));
      await expect(sortPart(dir, 0, parts[0]!, most)).rejects.toThrow(/is damaged/);
      writeFileSync(path, good);
    }
  });

  it("are refused when a byte of their bodies is another", async () => {
    const parts = write(1);
    const path = join(dir, "0.bodies");
    const bad = readFileSync(path);
    bad[bad.length >> 1]! ^= 1;
    writeFileSync(path, bad);
    await expect(sortPart(dir, 0, parts[0]!)).rejects.toThrow(/0\.bodies.* is damaged/);
  });

  it("can be read twice at the same time, in pieces, and a reader that ends early closes them", async () => {
    const parts = write(1);
    const two = [await sortPart(dir, 0, parts[0]!, 5000), await sortPart(dir, 0, parts[0]!, 5000)] as const;
    for await (const _ of two[0].docs()) break;
    two[0].close();
    let n = 0;
    for await (const _ of two[1].docs()) n++;
    two[1].close();
    expect(n).toBe(docs.length);
  });

  it("take the memory of one that was closed, which is read no more, and never that of one that is open", async () => {
    const parts = write(4);
    const all = (await read(parts)).map((x) => x.map((d) => d.id));
    const ids = async (s: SortedPart) => {
      const out: string[] = [];
      for await (const d of s.docs()) out.push(d.id);
      return out;
    };
    const [a, b] = [await sortPart(dir, 0, parts[0]!), await sortPart(dir, 1, parts[1]!)];
    const [ra, rb] = [a.docs()[Symbol.asyncIterator](), b.docs()[Symbol.asyncIterator]()];
    const got = [(await rb.next()).value as PlannedDoc];
    await ra.next();
    a.close();
    a.close();
    const [c, d] = [await sortPart(dir, 2, parts[2]!), await sortPart(dir, 3, parts[3]!)];
    await expect(ra.next()).rejects.toThrow(/closed/);
    for (let x; !(x = await rb.next()).done; ) got.push(x.value);
    expect(got.map((x) => x.id)).toEqual(all[1]);
    expect([await ids(c), await ids(d)]).toEqual([all[2], all[3]]);
    c.close();
    const made = vi.spyOn(Buffer, "allocUnsafeSlow");
    try {
      // (Its bodies are not looked at: that takes buffers of its own.)
      const again = await sortPart(dir, 2, { ...parts[2]!, bodies: 0 });
      expect(made).not.toHaveBeenCalled();
      expect(await ids(again)).toEqual(all[2]);
      again.close();
    } finally {
      made.mockRestore();
      d.close();
    }
  });

  it("take no more memory than is said of them before they are open, whatever their sizes", async () => {
    const MB = 1024 * 1024;
    for (const size of [1, MB, MB + 1, 4 * MB + 1, 16 * MB, 16 * MB + 1, 63 * MB, 64 * MB]) {
      const room = Buffers.room(size);
      expect([size, room >= size, room <= Math.max(size + MB, 1.25 * size), Buffers.room(room)]).toEqual([size, true, true, room]);
    }
    const rnd = seededRandom(5);
    const b = new Buffers(24 * MB);
    const open: Buffer[] = [];
    let [taken, most, made] = [0, 0, new Set<Buffer>()];
    for (let i = 0; i < 3000; i++) {
      const size = Math.ceil(rnd() ** 4 * 12 * MB);
      if (rnd() < 0.5 && taken + Buffers.room(size) <= 24 * MB) {
        const x = b.take(size);
        expect(open.includes(x)).toBe(false);
        expect(x.length).toBe(Buffers.room(size));
        open.push(x), made.add(x), (taken += x.length);
      } else if (open.length) {
        const [x] = open.splice(Math.floor(rnd() * open.length), 1);
        b.give(x!), (taken -= x!.length);
      }
      expect(b.bytes).toBeGreaterThanOrEqual(taken);
      most = Math.max(most, b.bytes);
    }
    expect([most <= 24 * MB, made.size < 700]).toEqual([true, true]);
    const [part] = write(1);
    const s = await sortPart(dir, 0, part!);
    expect(s.held).toBe(sortCost(part!));
    s.close();
  });

  it("let go of their memory when they are closed, though somebody holds them, and when they are damaged", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const parts = write(1).map((p) => ({ ...p, bodies: 0 }));
    dropSpare();
    // (A spy keeps what it returned.)
    const made: Array<WeakRef<ArrayBufferLike>> = [];
    const real = Buffer.allocUnsafeSlow;
    Buffer.allocUnsafeSlow = (size) => {
      const b = real(size);
      made.push(new WeakRef(b.buffer));
      return b;
    };
    try {
      const part = await sortPart(dir, 0, parts[0]!);
      const reader = part.docs()[Symbol.asyncIterator]();
      await reader.next();
      part.close();
      dropSpare();
      await vi.waitFor(() => {
        gc();
        expect([made.length, made[0]!.deref() === undefined]).toEqual([1, true]);
      }, 10_000);
      await expect(reader.next()).rejects.toThrow(/closed/);
      expect(part.held).toBe(sortCost(parts[0]!));
      // A damaged one gives it back: the next one makes none.
      await expect(sortPart(dir, 0, { ...parts[0]!, sha256: "0" })).rejects.toThrow(/is damaged/);
      expect(made.length).toBe(2);
      (await sortPart(dir, 0, parts[0]!)).close();
      expect(made.length).toBe(2);
    } finally {
      Buffer.allocUnsafeSlow = real;
    }
  });

  it("a piece that is gone when it is read is an error of the reader alone", async () => {
    const part = await sortPart(dir, 0, write(1)[0]!, 5000);
    for (const f of readdirSync(dir)) if (f.includes(".sorted-")) rmSync(join(dir, f));
    // (An `error` that nobody hears would fail this run.)
    await expect((async () => { for await (const _ of part.docs()); })()).rejects.toThrow(/ENOENT/);
    await new Promise((f) => setImmediate(f));
  });

  it("have the files that documents name, whatever is in their names", async () => {
    const refs = new Map([["a\u2028b\u2029c", new Set(["org:1", "org:\u2028"])], ["d", new Set(["org:2"])]]);
    mkdirSync(dir, { recursive: true });
    const hash = writeRefs(dir, refs);
    expect(await readRefs(dir, hash)).toEqual(refs);
    writeFileSync(join(dir, "refs.jsonl"), '["d","org:3"]\n');
    await expect(readRefs(dir, hash)).rejects.toThrow(/refs\.jsonl.* is damaged.*--fresh/);
  });

  it("are as many as the documents need, up to 1024", () => {
    expect([0, 1, 16 * 2 ** 20 + 1, 1e13].map((n) => partsFor(n))).toEqual([1, 1, 2, 1024]);
  });
});

describe("the window", () => {
  type R = { shard: string; bytes: number; bodyBytes: number; n: number };
  const request = (shard: string, n: number, bytes = 1): R => ({ shard, bytes, bodyBytes: 0, n });
  /** Requests that end when told to. */
  const world = (size: number) => {
    const [active, seen, ends] = [new Set<R>(), [] as R[], new Map<R, (e?: Error) => void>()];
    let most = 0;
    const w = new Window<R>(size, (r) => {
      if ([...active].some((x) => x.shard === r.shard)) throw new Error(`two of ${r.shard} at once`);
      active.add(r);
      seen.push(r);
      most = Math.max(most, active.size);
      return new Promise<void>((ok, no) => ends.set(r, (e) => (active.delete(r), e ? no(e) : ok())));
    });
    const turn = () => new Promise((f) => setImmediate(f));
    return { w, active, seen, turn, end: async (r: R, e?: Error) => (ends.get(r)!(e), await turn()), most: () => most };
  };

  it("has one request of a shard under way, in order, and as many shards as it may", async () => {
    const x = world(3);
    const all = Array.from({ length: 40 }, (_, i) => request(`s${i % 7 < 3 ? 0 : i % 5}`, i));
    const pushed = (async () => {
      for (const r of all) await x.w.push(r);
      await x.w.end();
    })();
    await x.turn();
    while (x.active.size) await x.end([...x.active].at(-1)!);
    await pushed;
    expect([x.most(), x.seen.length]).toEqual([3, 40]);
    for (const s of new Set(all.map((r) => r.shard))) expect(x.seen.filter((r) => r.shard === s)).toEqual(all.filter((r) => r.shard === s));
  });

  it("is full of small shards, though each has a request for every one of its tables and they come shard by shard", async () => {
    const x = world(8);
    const pushed = (async () => {
      for (let s = 0; s < 40; s++) for (let t = 0; t < 10; t++) await x.w.push(request(`s${s}`, t));
      await x.w.end();
    })();
    await x.turn();
    const widths: number[] = [];
    while (x.active.size) {
      widths.push(x.active.size);
      await x.end([...x.active][0]!);
    }
    await pushed;
    expect(x.seen.length).toBe(400);
    // (The last shards have nobody beside them.)
    expect(widths.slice(0, 300).every((n) => n === 8)).toBe(true);
  });

  it("starts nothing after an error, waits for what is under way, and then throws it", async () => {
    const x = world(2);
    const [a, b, c] = [request("a", 0), request("b", 1), request("c", 2)];
    for (const r of [a, b, c]) await x.w.push(r);
    let ended: unknown = null;
    const end = x.w.end().catch((e: Error) => (ended = e.message));
    await x.end(a, new Error("no"));
    expect([x.w.over, ended, x.seen]).toEqual([true, null, [a, b]]);
    await x.end(b);
    await end;
    expect([ended, x.seen]).toEqual(["no", [a, b]]);
  });

  it("halves when the target is too busy, once for the answers of a moment, and grows again", async () => {
    const x = world(8);
    const all = (async () => {
      for (let i = 0; i < 200; i++) await x.w.push(request(`s${i}`, i));
      await x.w.end();
    })();
    await x.turn();
    const end = () => x.end([...x.active][0]!);
    expect(x.active.size).toBe(8);
    for (const t of [10_000, 10_100, 10_900]) x.w.busy(t);
    // Down to four: the first that end make room for no other, though many wait.
    const sizes: number[] = [];
    for (let i = 0; i < 40; i++) (await end(), sizes.push(x.active.size));
    expect([sizes[0], Math.min(...sizes), sizes.at(-1)]).toEqual([7, 6, 8]);
    while (x.active.size) await end();
    await all;
  });

  it("does not hold more than 256 MB under way", async () => {
    const x = world(64);
    for (let i = 0; i < 4; i++) void x.w.push(request(`s${i}`, i, 100 * 2 ** 20));
    await x.turn();
    expect(x.active.size).toBe(2);
    await x.end([...x.active][0]!);
    expect(x.active.size).toBe(2);
  });
});

describe("a request is repeated", () => {
  const client = (answers: Array<number | "lost" | "page" | "Unavailable" | "unavailable" | "LimitExceeded">, patienceMs?: number) => {
    let n = 0;
    let busy = 0;
    const admin = new AdminClient({
      url: "http://127.0.0.1:2/",
      adminToken: "t",
      fetch: (async () => {
        const a = answers[Math.min(n++, answers.length - 1)]!;
        if (a === "lost") throw new TypeError("fetch failed");
        if (a === "page") return new Response("<!DOCTYPE html><title>There is nothing here yet</title>", { status: 404, headers: { "content-type": "text/html; charset=UTF-8" } });
        if (typeof a === "string") return Response.json({ ok: false, error: { code: a, message: "m" } }, { status: a === "unavailable" ? 503 : 500 });
        if (a === 599) return Response.json({ error: { code: 502, message: "a proxy" } }, { status: 502 });
        return a === 200 ? Response.json({ ok: true, value: "done" }) : new Response("no", { status: a });
      }) as typeof fetch,
    }, patienceMs === undefined ? {} : { patienceMs });
    admin.onBusy = () => void busy++;
    const out = admin.call("POST", "/x", {}).then((x) => x, (e: { attempts?: number; status?: number }) => e);
    return { out, asked: () => n, busy: () => busy };
  };
  const after = async (c: ReturnType<typeof client>, ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    return c;
  };

  it("for minutes when the target is busy or gone, and tells the window", async () => {
    vi.useFakeTimers();
    const c = await after(client([429, "lost", 503, 500, "Unavailable", "unavailable", 599, 200], 300_000), 120_000);
    expect([await c.out, c.asked(), c.busy()]).toEqual(["done", 8, 7]);
  });

  it("for seconds when nothing answered yet: the target may not be there", async () => {
    vi.useFakeTimers();
    const c = await after(client(["lost"], 300_000), 10_000);
    expect([await c.out, c.asked(), c.busy()]).toEqual([expect.any(TypeError), 4, 4]);
  });

  it("after a page with a 404, as after no answer: a new address is not everywhere yet; a 404 of the runtime is its answer (#1062)", async () => {
    vi.useFakeTimers();
    const c = await after(client([503, "page", "page", "page", "page", "page", 200], 300_000), 120_000);
    expect([await c.out, c.asked(), c.busy()]).toEqual(["done", 7, 6]);
    // An address that never was an Ember deployment: said in seconds, not taken for a runtime without the feature.
    const wrong = await after(client(["page"], 300_000), 10_000);
    expect([await wrong.out, wrong.asked()]).toEqual([expect.objectContaining({ message: expect.stringMatching(/404 with a page.*an Ember deployment\?/), attempts: 4 }), 4]);
    const no = client([404], 300_000);
    expect([await no.out, no.asked()]).toEqual([expect.objectContaining({ status: 404, attempts: 1 }), 1]);
  });

  it("not for ever", async () => {
    vi.useFakeTimers();
    const c = await after(client([503], 60_000), 60_000);
    expect(await c.out).toMatchObject({ status: 503, attempts: c.asked() });
    expect(c.asked()).toBeGreaterThan(5);
  });

  it("four times when a shard answers with an error of its own, and never after a refusal", async () => {
    vi.useFakeTimers();
    const own = await after(client(["LimitExceeded"], 300_000), 10_000);
    expect([await own.out, own.asked()]).toEqual([expect.objectContaining({ status: 500, code: "LimitExceeded", attempts: 4 }), 4]);
    const no = client([409], 300_000);
    expect([await no.out, no.asked()]).toEqual([expect.objectContaining({ status: 409, attempts: 1 }), 1]);
  });

  it("four times and no 429 for the other commands", async () => {
    vi.useFakeTimers();
    const c = await after(client([503]), 10_000);
    expect([await c.out, c.asked()]).toEqual([expect.objectContaining({ status: 503 }), 4]);
    const many = client([429]);
    expect([await many.out, many.asked()]).toEqual([expect.objectContaining({ status: 429 }), 1]);
  });
});

it("verify asks for the hash of each table once, at most 50 in a request, and goes on where a page ended", async () => {
  const names = Array.from({ length: 120 }, (_, i) => `t${i}`);
  const asked: string[][] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const q = new URL(String(input)).searchParams;
    const [some, after] = [q.get("tables")!.split(","), q.get("after")];
    if (after === null) asked.push(some);
    // Two pages for each request: the second one has the last table alone.
    const page = after === null ? some.slice(0, -1) : some.slice(-1);
    return Response.json({ ok: true, value: { tables: page.map((table) => ({ table, count: 1, sum: "1" })), next: after === null ? `${some.at(-1)}:0` : null } });
  }) as typeof globalThis.fetch;
  const all = await hashTables(new AdminClient({ url: "http://127.0.0.1:5/", adminToken: "t", fetch }), "org:a", names, true);
  expect([...all].map(([t, h]) => [t, h.count])).toEqual(names.map((t) => [t, 1]));
  expect(asked.map((x) => x.length)).toEqual([50, 50, 20]);
});

// ------------------------------------------------------------------------------------------------ the command

let route: (table: string, doc: Record<string, unknown>) => string | null = () => null;
let text = "";
vi.mock("../src/build.ts", async (original) => ({
  ...(await original<typeof import("../src/build.ts")>()),
  loadProjectCode: async () => ({
    schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: defineTable({ org: v.string(), title: v.string(), body: v.optional(v.blob()) }), users: defineTable({ org: v.string() }) } }),
    codeHash: text,
    importConfig: defineImport({ route }),
  }),
}));

describe.each(["import/load", "an older runtime"])("ember import convex (%s)", (runtime) => {
  const modern = runtime === "import/load";
  const here = join(root, modern ? "modern" : "older");
  const project = { root: here, dir: here, stateDir: join(here, ".ember") } as unknown as Project;
  const files = join(here, ".ember", "import");
  beforeAll(() => void mkdirSync(here, { recursive: true }));
  const rnd = seededRandom(9);
  const snapshot = async (name: string, docs: Record<string, object[]>) => {
    const zip = join(here, name);
    const w = new ZipWriter(zip);
    const numbers: Record<string, number> = { notes: 10001, users: 10002 };
    await w.add("_tables/documents.jsonl", Object.entries(numbers).map(([n, id]) => `${JSON.stringify({ name: n, id })}\n`).join(""));
    for (const [t, all] of Object.entries(docs)) await w.add(`${t}/documents.jsonl`, all.map((d, i) => `${JSON.stringify({ _id: makeConvexId(numbers[t]!, rnd), _creationTime: 1e12 - i, ...d })}\n`).join(""));
    await w.close();
    return zip;
  };
  type Docs = { table: string; docs: Array<{ _creationTime: number }> };
  /** A request, by what it does: `write` (with `tables`), `ask` (what became of number `n`), `begin`, `bodies`, `files`, `finish`. */
  type Call = { path: string; shard: string; tables: Docs[]; strict?: boolean; close?: boolean; plan?: string; number?: number; replaces?: string[] };
  const environment = (on: (c: Call, n: number) => Response | void = () => {}) => {
    const calls: Call[] = [];
    /** Whether the runtime has `import/load` now. */
    const is = { modern };
    const run = (zip: string, o: Partial<ConvexImportOptions> = {}) =>
      importConvex({
        project, zip, patienceMs: 0, ...o,
        target: {
          url: "http://127.0.0.1:2/",
          adminToken: "t",
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const path = new URL(String(input)).pathname.split("/").at(-1)!;
            if (path === "capabilities") return Response.json({ features: is.modern ? ["import/load"] : [] });
            const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as Call & Docs & { close?: boolean };
            if (path === (is.modern ? "batch" : "load")) throw new Error(`${path}, of this runtime`);
            const c: Call = path === "batch" ? { ...b, path: "write", tables: [b] } : { ...b, path: path !== "load" ? path : b.close ? "ask" : "write" };
            calls.push(c);
            await new Promise((f) => setImmediate(f));
            const wrote = path === "load" || path === "batch" ? (c.tables ?? []).map((t) => ({ table: t.table, written: t.docs.length, invalid: [] })) : [];
            return on(c, calls.length) ?? Response.json({ ok: true, value: path === "batch" ? wrote[0] : c.path === "ask" ? { state: "closed" } : path === "load" ? { state: "applied", tables: wrote } : {} });
          }) as typeof fetch,
        },
      });
    return { calls, is, run, batches: () => calls.filter((c) => c.path === "write").flatMap((c) => c.tables.map((t) => ({ ...c, ...t }))) };
  };
  const byOrg = (_t: string, d: Record<string, unknown>) => `org:${d.org}`;

  it("sends each of many small shards one request, by _creationTime", async () => {
    [route, text] = [byOrg, "a"];
    // One document of each shard after the other: as they are read, no two in a row go to the same one.
    const zip = await snapshot("many.zip", { notes: Array.from({ length: 6000 }, (_, i) => ({ org: String(i % 1500), title: `t${i}` })), users: Array.from({ length: 1500 }, (_, i) => ({ org: String(i) })) });
    const e = environment();
    const r = await e.run(zip);
    // With `finish`, two requests a shard, however many tables it has. Before: a `begin` and a batch for each table.
    expect([r.tables.notes!.imported, r.tables.users!.imported, e.batches().length, e.calls.length]).toEqual([6000, 1500, 3000, (modern ? 2 : 5) * 1500]);
    for (const { docs } of e.batches()) expect(docs.map((d) => d._creationTime)).toEqual(docs.map((d) => d._creationTime).sort((a, b) => a - b));
  });

  it("goes on with a plan only when something of it was sent: one that nobody saw follows no old config", async () => {
    const zip = await snapshot("unsent.zip", { notes: [{ org: "a", title: "x" }] });
    let away = false;
    // (The config's text is the same. What it reads is not.)
    [route, text] = [(_t, d) => `org:${away ? "away" : d.org}`, "same"];
    const e = environment();
    expect((await e.run(zip, { stopAfterBatches: 0 })).interrupted).toBe(true);
    expect([e.calls.length, readdirSync(files).filter((f) => f.includes(".plan-")).length]).toEqual([0, 1]);
    away = true;
    await e.run(zip);
    expect(e.batches().map((c) => c.shard)).toEqual(["org:away"]);
  });

  it("documents that --strict had refused were sent nowhere: another route may follow", async () => {
    const zip = await snapshot("strict.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "one"];
    let refuse = true;
    const e = environment((c) => (refuse && c.path === "write" ? Response.json({ ok: false, error: { code: "ValidationError", message: "invalid document" } }, { status: 400 }) : undefined));
    await expect(e.run(zip, { strict: true })).rejects.toThrow("invalid document");
    expect(e.batches().map((c) => c.strict)).toEqual([true]);
    refuse = false;
    [route, text] = [() => "org:b", "two"];
    const r = await e.run(zip);
    expect([e.batches().map((c) => c.shard), r.movedFile]).toEqual([["org:a", "org:b"], undefined]);
  });

  it("--only sends that table's documents alone, whatever an earlier plan had left", async () => {
    const zip = await snapshot("only.zip", { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }], users: [{ org: "a" }] });
    [route, text] = [byOrg, "a"];
    const e = environment();
    await e.run(zip, { concurrency: 1, stopAfterBatches: 1 });
    await e.run(zip, { only: ["users"] });
    expect(e.batches().map((c) => [c.shard, c.table])).toEqual([["org:a", "notes"], ["org:a", "users"]]);
    await e.run(zip);
    expect(e.batches().slice(2).map((c) => [c.shard, c.table])).toEqual([["org:b", "notes"]]);
  });

  it("stops before it sends anything when the plan, its log or the known set is damaged, and --fresh goes on from there", async () => {
    [route, text] = [byOrg, "a"];
    for (const what of ["part", "log", "plan", "known", "places"]) {
      const zip = await snapshot(`damaged-${what}.zip`, { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }], users: [{ org: "a" }] });
      const e = environment();
      const before = new Set(existsSync(files) ? readdirSync(files) : []);
      if (what === "known") await e.run(zip, { only: ["notes"] });
      else await e.run(zip, { concurrency: 1, stopAfterBatches: 1 });
      const mine = readdirSync(files).filter((f) => !before.has(f));
      const at = (f: string) => join(files, mine.find((x) => x.includes(f))!);
      if (what === "part") writeFileSync(join(at(".plan-"), "0"), "x".repeat(statSync(join(at(".plan-"), "0")).size));
      if (what === "log") appendFileSync(join(at(".plan-"), "log.jsonl"), "{\n{}\n");
      if (what === "plan") rmSync(at(".plan-"), { recursive: true });
      if (what === "places") writeFileSync(join(at(".plan-"), "places.jsonl"), readFileSync(join(at(".plan-"), "places.jsonl"), "utf8").replace("org:a", "org:c"));
      if (what === "known") writeFileSync(at(".known-"), "[[\"notes\",9]]\n");
      const sent = e.calls.length;
      await expect(e.run(zip), what).rejects.toThrow(/--fresh/);
      expect(e.calls.length, what).toBe(sent);
      if (what === "log") rmSync(at(".plan-"), { recursive: true });
      const r = await e.run(zip, { fresh: true });
      expect([r.tables.notes!.imported, r.tables.users!.imported], what).toEqual([2, 1]);
    }
  });

  it.each(["plan", "places", "known"])("--fresh over damaged files (%s), stopped before its own plan is whole, leaves the import as it was: a plain run sends nothing", async (what) => {
    const zip = await snapshot(`damaged-stop-${what}.zip`, { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }], users: [{ org: "a" }, { org: "b" }] });
    [route, text] = [byOrg, "a"];
    const e = environment();
    const before = new Set(readdirSync(files));
    const mine = () => readdirSync(files).filter((f) => !before.has(f));
    // Users are known to be sent, and one note is, of a plan that goes on.
    await e.run(zip, { only: ["users"] });
    await e.run(zip, { concurrency: 1, stopAfterBatches: 1 });
    const at = (f: string) => join(files, mine().find((x) => x.includes(f))!);
    const path = what === "known" ? at(".known-") : join(at(".plan-"), what === "plan" ? "0" : "places.jsonl");
    writeFileSync(path, "x".repeat(statSync(path).size));
    const sent = e.calls.length;
    for (let i = 0; i < 2; i++) {
      route = () => { throw new Error("stopped in the pass"); };
      await expect(e.run(zip, { fresh: true })).rejects.toThrow("stopped in the pass");
      route = byOrg;
      await expect(e.run(zip)).rejects.toThrow(/--fresh/);
    }
    expect(e.calls.length).toBe(sent);
    const old = e.batches().length;
    await e.run(zip, { fresh: true });
    expect(e.batches().slice(old).map((c) => `${c.shard} ${c.table}`).sort()).toEqual(["org:a notes", "org:a users", "org:b notes", "org:b users"]);
    expect([mine().filter((f) => f.includes(".plan-")), mine().filter((f) => f.includes(".known-")).length]).toEqual([[], 1]);
  });

  /** What a shard says of a request that it wrote. */
  const did = () => Response.json({ ok: true, value: { state: "applied", tables: [{ table: "notes", written: 1, invalid: [] }] } });

  it("a request whose first answer was lost may have been done, also when the second is a refusal: another route stops", async () => {
    const zip = await snapshot("lost.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "one"];
    let n = 0;
    const e = environment((c) => (c.path === "ask" ? did() : c.path !== "write" ? undefined : ++n === 1 ? new Response("lost", { status: 502 }) : Response.json({ ok: false, error: { code: "Conflict", message: "paused" } }, { status: 409 })));
    const said: string[] = [];
    await expect(e.run(zip, { patienceMs: 60_000, log: (l) => said.push(l) })).rejects.toThrow("paused");
    expect([n, said.filter((l) => /busy or cannot be reached.*502 +lost/.test(l)).length]).toEqual([2, 1]);
    [route, text] = [() => "org:b", "two"];
    await expect(e.run(zip)).rejects.toThrow(/another shard now/);
  });

  it("a refusal says nothing of what an earlier run tried: another route stops", async () => {
    const zip = await snapshot("tried.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "one"];
    const answers = [new Response("lost", { status: 502 }), Response.json({ ok: false, error: { code: "Conflict", message: "paused" } }, { status: 409 })];
    const e = environment((c) => (c.path === "write" ? answers.shift() : undefined));
    await expect(e.run(zip)).rejects.toThrow("lost");
    if (modern) answers.pop();
    else await expect(e.run(zip)).rejects.toThrow("paused");
    [route, text] = [() => "org:b", "two"];
    if (!modern) return expect(e.run(zip)).rejects.toThrow(/another shard now/);
    // This one can be asked. It does not have the request, and takes it no more.
    await e.run(zip);
    expect(e.calls.map((c) => [c.path, c.shard, c.number])).toEqual([["write", "org:a", 1], ["ask", "org:a", 1], ["write", "org:b", 1], ["finish", "org:a", undefined], ["finish", "org:b", undefined]]);
  });

  it.runIf(!modern)("a request to an older runtime is not asked about after its upgrade, which knows nothing of it: another route stops", async () => {
    const zip = await snapshot("upgraded.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "one"];
    const e = environment((c) => (c.path === "write" ? new Response("lost", { status: 502 }) : undefined));
    await expect(e.run(zip)).rejects.toThrow("lost");
    e.is.modern = true;
    e.calls.length = 0;
    [route, text] = [() => "org:b", "two"];
    await expect(e.run(zip)).rejects.toThrow(/another shard now/);
    expect(e.calls).toEqual([]);
  });

  const no = (status: number, code: string) => Response.json({ ok: false, error: { code, message: "refused" } }, { status });

  it.runIf(modern)("a shard that refuses to say what became of a request stops the run, which names --fresh, and that goes on without its answer", async () => {
    const zip = await snapshot("silent.zip", { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }] });
    [route, text] = [byOrg, "a"];
    let lost = true;
    const e = environment((c) => (c.path === "ask" ? no(409, "MigrationRefused") : c.path === "write" && lost ? new Response("lost", { status: 502 }) : undefined));
    await expect(e.run(zip, { concurrency: 1 })).rejects.toThrow("lost");
    lost = false;
    e.calls.length = 0;
    await expect(e.run(zip)).rejects.toThrow(/org:a does not say what became of .*MigrationRefused.*--fresh/);
    expect(e.calls.map((c) => c.path)).toEqual(["ask"]);
    [route, text] = [(_t, d) => (d.org === "a" ? "org:c" : `org:${d.org}`), "b"];
    e.calls.length = 0;
    const r = await e.run(zip, { fresh: true });
    expect(r.warnings.filter((w) => /1 shard\(s\) do not say .*org:a/.test(w))).toHaveLength(1);
    // (It may have the document: it is finished, and the copy named.)
    expect(e.calls.map((c) => `${c.path} ${c.shard}`)).toEqual(["ask org:a", "write org:b", "write org:c", "finish org:a", "finish org:b", "finish org:c"]);
    expect(readFileSync(r.movedFile!, "utf8")).toContain('"org:a"');
    // No answer at all, or one about the token, is for every shard, and --fresh does not go on.
    for (const status of [401, 500]) {
      rmSync(files, { recursive: true, force: true });
      const f = environment((c) => (c.path === "ask" ? no(status, "Broken") : c.path === "write" ? new Response("lost", { status: 502 }) : undefined));
      await expect(f.run(zip, { fresh: true })).rejects.toThrow("lost");
      f.calls.length = 0;
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const end = f.run(zip, { fresh: true }).catch((x: Error) => x);
      let over = false;
      void end.then(() => (over = true));
      while (!over) await vi.advanceTimersByTimeAsync(1000), await new Promise((x) => setImmediate(x));
      vi.useRealTimers();
      expect((await end) as Error).toMatchObject({ status });
      expect(new Set(f.calls.map((c) => c.path))).toEqual(new Set(["ask"]));
    }
  });

  it.runIf(modern).each(["a refusal", "late"])("--fresh that goes on after %s and stops before its own plan is whole leaves the question open: a plain run asks again, and sends nothing", async (what) => {
    const zip = await snapshot(`open-${what}.zip`, { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "a"];
    let lost = true;
    const e = environment((c) => (c.path === "ask" ? (what === "late" ? Response.json({ ok: true, value: { state: "late" } }) : no(409, "MigrationRefused")) : lost ? new Response("lost", { status: 502 }) : undefined));
    await expect(e.run(zip)).rejects.toThrow("lost");
    const plan = e.calls[0]!.plan!;
    lost = false;
    e.calls.length = 0;
    route = () => { throw new Error("stopped in the pass"); };
    await expect(e.run(zip, { fresh: true })).rejects.toThrow("stopped in the pass");
    route = byOrg;
    await expect(e.run(zip)).rejects.toThrow(/org:a (does not say|has had a later)/);
    expect(e.calls.map((c) => [c.path, c.plan])).toEqual([["ask", plan], ["ask", plan]]);
    await e.run(zip, { fresh: true });
    expect(e.calls.filter((c) => c.path === "write").map((c) => c.replaces)).toEqual([[plan]]);
  });

  it("a shard that cannot be finished stays open and stops the run, also where nothing goes now, and `bad_shard` counts only there", async () => {
    const zip = await snapshot("unfinished.zip", { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }] });
    [route, text] = [byOrg, "a"];
    let code: string | null = "MigrationRefused";
    const e = environment((c) => (c.path === "finish" && c.shard === "org:a" && code ? no(409, code) : undefined));
    await expect(e.run(zip)).rejects.toThrow("MigrationRefused");
    code = "bad_shard";
    await expect(e.run(zip)).rejects.toThrow("bad_shard");
    code = "MigrationRefused";
    [route, text] = [() => "org:b", "b"];
    await expect(e.run(zip, { fresh: true })).rejects.toThrow("MigrationRefused");
    code = null;
    e.calls.length = 0;
    await e.run(zip);
    expect(e.calls.map((c) => `${c.path} ${c.shard}`)).toContain("finish org:a");
  });

  it("each --fresh names the documents that it finds invalid, and the file has them once", async () => {
    const zip = await snapshot("invalid.zip", { notes: [{ org: "a", title: "x" }, { org: "a", title: "y", body: 1 }] });
    [route, text] = [byOrg, "a"];
    const e = environment();
    const lines = (f: string | null) => readFileSync(f!, "utf8").split("\n").filter(Boolean).length;
    for (const fresh of [false, true, true, false]) {
      const r = await e.run(zip, { fresh });
      expect([fresh, lines(r.invalidFile)]).toEqual([fresh, 1]);
      if (fresh) expect(r.invalid).toHaveLength(1);
      expect(JSON.parse(readFileSync(r.stateFile!, "utf8"))).not.toHaveProperty("swap");
    }
  });

  it("a --fresh that stops before its own plan is whole leaves the file of invalid documents as it was, and one that stops after it has the new one", async () => {
    const zip = await snapshot("invalid-stop.zip", { notes: [{ org: "a", title: "x", body: 1 }, { org: "a", title: "y" }] });
    [route, text] = [byOrg, "a"];
    const e = environment();
    const file = (await e.run(zip)).invalidFile!;
    const old = `${readFileSync(file, "utf8")}the old one\n`;
    writeFileSync(file, old);
    let n = 0;
    route = (t, d) => { if (++n === 2) throw new Error("stopped in the pass"); return byOrg(t, d); };
    await expect(e.run(zip, { fresh: true })).rejects.toThrow("stopped in the pass");
    expect(readFileSync(`${file}.tmp`, "utf8").split("\n")).toHaveLength(2);
    route = byOrg;
    await e.run(zip);
    expect([readFileSync(file, "utf8"), existsSync(`${file}.tmp`)]).toEqual([old, false]);
    // It cannot take the place of a folder: a stop just after the state file.
    rmSync(file);
    mkdirSync(join(file, "x"), { recursive: true });
    await expect(e.run(zip, { fresh: true })).rejects.toThrow(/invalid\.jsonl/);
    rmSync(file, { recursive: true });
    writeFileSync(file, old);
    const now = readFileSync(`${file}.tmp`, "utf8");
    expect(now.split("\n")).toHaveLength(2);
    await e.run(zip);
    expect([readFileSync(file, "utf8"), existsSync(`${file}.tmp`)]).toEqual([now, false]);
  });

  it("a shard that the schema does not have holds up no later run, once `route` is right", async () => {
    const zip = await snapshot("kind.zip", { notes: [{ org: "a", title: "x" }] });
    for (const lost of [false, true]) {
      rmSync(files, { recursive: true, force: true });
      [route, text] = [() => "orgs:a", "a"];
      let first = lost;
      const e = environment((c) => (!c.shard.startsWith("orgs:") ? undefined : first && c.path !== "ask" ? new Response("lost", { status: 502 }) : no(400, "bad_shard")));
      await expect(e.run(zip)).rejects.toThrow(lost ? "lost" : "bad_shard");
      first = false;
      [route, text] = [byOrg, "b"];
      e.calls.length = 0;
      // (Nobody knows what an older runtime did with it, nor this one with a request that got no answer.)
      const r = await e.run(zip, { fresh: lost });
      expect(e.calls.filter((c) => c.shard === "org:a").map((c) => c.path).at(-1)).toBe("finish");
      expect(r.tables.notes!.imported).toBe(1);
      e.calls.length = 0;
      await e.run(zip);
      expect(e.calls).toEqual([]);
    }
  });

  it("an address that answers with a page is refused at once, with what it said", async () => {
    const zip = await snapshot("page.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "a"];
    let asked = 0;
    const fetch = (async () => (asked++, new Response("<html>an app</html>"))) as typeof globalThis.fetch;
    await expect(importConvex({ project, zip, patienceMs: 300_000, target: { url: "http://127.0.0.1:4/", adminToken: "t", fetch } })).rejects.toThrow(/200 <html>an app.*an Ember deployment/);
    expect(asked).toBe(1);
  });

  it("has at most 1,000 documents in a request that is numbered, whatever --batch-docs says", async () => {
    const zip = await snapshot("cap.zip", { notes: Array.from({ length: 1500 }, () => ({ org: "a", title: "x" })), users: Array.from({ length: 600 }, () => ({ org: "a" })) });
    [route, text] = [byOrg, "a"];
    const e = environment();
    await e.run(zip, { batchDocs: 5000 });
    expect(e.calls.filter((c) => c.path === "write").map((c) => c.tables.map((t) => [t.table, t.docs.length]))).toEqual(modern ? [[["notes", 1000]], [["notes", 500], ["users", 500]], [["users", 100]]] : [[["notes", 1500]], [["users", 600]]]);
  });

  it("names a document that the shard refuses, also when its answer comes only to the run after", async () => {
    const zip = await snapshot("refused.zip", { notes: [{ org: "a", title: "x" }] });
    [route, text] = [byOrg, "a"];
    const refused = { table: "notes", written: 0, invalid: [{ index: 0, id: "the id", message: "not this one" }] };
    const answer = (c: Call) => (c.path === "write" || c.path === "ask" ? Response.json({ ok: true, value: modern ? { state: "applied", tables: [refused] } : refused }) : undefined);
    const told = { tables: { notes: { imported: 0, invalid: 1 } }, invalid: [{ table: "notes", shard: "org:a", id: "the id", message: "not this one" }] };
    expect(await environment(answer).run(zip)).toMatchObject(told);
    let lost = true;
    const e = environment((c) => (c.path === "write" && lost ? new Response("lost", { status: 502 }) : answer(c)));
    await expect(e.run(zip, { fresh: true })).rejects.toThrow("lost");
    lost = false;
    e.calls.length = 0;
    expect(await e.run(zip)).toMatchObject(told);
    expect(e.calls.filter((c) => c.path === "write")).toHaveLength(modern ? 0 : 1);
    // --fresh sends it again, and names it once.
    lost = true;
    await expect(e.run(zip, { fresh: true })).rejects.toThrow("lost");
    lost = false;
    const r = await e.run(zip, { fresh: true });
    expect(r.invalid).toHaveLength(1);
    expect(readFileSync(r.invalidFile!, "utf8").split("not this one")).toHaveLength(2);
  });

  it.runIf(modern)("a request without an answer is asked for once, and what the shard says counts: its documents are not sent again, and the next number follows", async () => {
    const zip = await snapshot("asked.zip", { notes: [{ org: "a", title: "x" }, { org: "a", title: "y" }, { org: "b", title: "z" }], users: [{ org: "a" }] });
    [route, text] = [byOrg, "a"];
    let lost = true;
    const e = environment((c) => (c.shard !== "org:a" ? undefined : c.path === "ask" ? did() : c.path === "write" && lost ? new Response("lost", { status: 502 }) : undefined));
    await expect(e.run(zip, { batchDocs: 1, concurrency: 1 })).rejects.toThrow("lost");
    lost = false;
    e.calls.length = 0;
    const r = await e.run(zip, { batchDocs: 1, concurrency: 1 });
    const plan = e.calls[0]!.plan;
    expect(e.calls.map((c) => [c.path, c.shard, c.number, c.tables?.map((t) => t.table)])).toEqual([
      ["ask", "org:a", 1, undefined], ["write", "org:a", 2, ["notes"]], ["write", "org:b", 1, ["notes"]], ["write", "org:a", 3, ["users"]],
      ["finish", "org:a", undefined, undefined], ["finish", "org:b", undefined, undefined],
    ]);
    expect(new Set(e.calls.slice(0, 4).map((c) => c.plan))).toEqual(new Set([plan]));
    expect([r.tables.notes!.imported, r.tables.users!.imported]).toEqual([3, 1]);
  });

  it.runIf(modern)("a shard that had a later request than this folder knows of stops the run, and --fresh takes over: its plan replaces the others in each request, also one that is gone", async () => {
    const zip = await snapshot("taken.zip", { notes: [{ org: "a", title: "x" }, { org: "b", title: "y" }] });
    [route, text] = [byOrg, "a"];
    let lost = true;
    const e = environment((c) => (c.path === "ask" ? Response.json({ ok: true, value: { state: "late" } }) : c.path === "write" && lost ? new Response("lost", { status: 502 }) : undefined));
    await expect(e.run(zip, { concurrency: 1 })).rejects.toThrow("lost");
    const plans = [e.calls[0]!.plan!];
    await expect(e.run(zip)).rejects.toThrow(/org:a has had a later request/);
    await expect(e.run(zip, { fresh: true, concurrency: 1 })).rejects.toThrow("lost");
    plans.push(e.calls.at(-1)!.plan!);
    expect(e.calls.at(-1)!.replaces).toEqual(plans.slice(0, 1));
    // The question says it too: the shard may have had nothing else of this plan.
    e.calls.length = 0;
    await expect(e.run(zip)).rejects.toThrow(/a later request/);
    expect(e.calls.map((c) => [c.path, c.plan, c.replaces])).toEqual([["ask", plans[1], plans.slice(0, 1)]]);
    // One more: the first plan may still have a request on its way to a shard that the second one never wrote to.
    await expect(e.run(zip, { fresh: true, concurrency: 1 })).rejects.toThrow("lost");
    plans.push(e.calls.at(-1)!.plan!);
    expect(e.calls.at(-1)!.replaces).toEqual(plans.slice(0, 2));
    rmSync(join(files, readdirSync(files).find((f) => f.endsWith(`.plan-${plans[2]}`))!), { recursive: true });
    lost = false;
    e.calls.length = 0;
    await e.run(zip, { fresh: true });
    expect(e.calls.filter((c) => c.path !== "finish").map((c) => [c.path, c.shard, c.replaces])).toEqual([["write", "org:a", plans.slice(2)], ["write", "org:b", plans.slice(2)]]);
    expect(plans).not.toContain(e.calls[0]!.plan);
  });

  it("a text with U+2028 in it is one line of the snapshot", async () => {
    const zip = await snapshot("separators.zip", { notes: [{ org: "a", title: "x\u2028y\u2029z" }] });
    [route, text] = [byOrg, "a"];
    const e = environment();
    await e.run(zip);
    expect(e.batches()[0]!.docs).toEqual([expect.objectContaining({ title: "x\u2028y\u2029z" })]);
  });

  it("a state file of a newer version stops the run", async () => {
    const zip = await snapshot("newer.zip", { notes: [] });
    const e = environment();
    const { stateFile } = await e.run(zip);
    writeFileSync(stateFile!, JSON.stringify({ ...JSON.parse(readFileSync(stateFile!, "utf8")), version: 3 }));
    await expect(e.run(zip)).rejects.toThrow(/newer version of the ember CLI/);
  });
});
