// What a projection's bucket writes for a call, by the counter that Cloudflare bills (`rowsWritten`, indexes included; node's
// `total_changes()` leaves those out). docs/design/projections.md §4, #249.
import { runInDurableObject } from "cloudflare:test";
import { GIDX_BUCKET_DDL, GidxBucket, gidxKeyOf, PROJECTION_BUCKET_DDL, PROJECTION_SOURCE_DDL, ProjectionBucket, ProjectionSource, type ProjectionManifest, type ProjectionMessage } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const ID = "00000000000000aa";
type Says = { n: number; plan: string } | "none" | "failing";

it("a new value is one row, and two more for each ordered field that changed; a repeat is none", () =>
  runInDurableObject(shardStub("room:projection-rows"), (_o, state) => {
    const d = new DoSqlDriver(state.storage);
    for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) d.exec(s);
    const registry = new GidxBucket(d, () => "own", undefined, () => 0);
    const bucket = new ProjectionBucket(d, registry);
    const { inc } = registry.announce(ID, 1, "");
    registry.ready(ID, 1, inc, "");
    let v = 0;
    let was = inc;
    const written = (says: Says, build = 1, repeat = false) => {
      const m = { shard: "org:1", proj: ID, build, version: 1, nonce: "a", was, v: repeat ? v : ++v } as const;
      const call: ProjectionMessage = typeof says === "string" ? { ...m, says } : { ...m, says: "value", value: says, order: { n: gidxKeyOf([says.n]), plan: gidxKeyOf([says.plan]) } };
      const before = d.rowsWritten;
      expect(d.transaction(() => bucket.receive(call, v))).toEqual({ ok: true });
      was = "a";
      return d.rowsWritten - before;
    };
    // The row, its places in the indexes of builds and versions, and two ordered fields.
    expect(written({ n: 1, plan: "a" })).toBe(5);
    expect(written({ n: 1, plan: "a" })).toBe(1);
    expect(written({ n: 2, plan: "a" })).toBe(3);
    expect(written({ n: 2, plan: "a" }, 1, true)).toBe(0);
    // Said at each slow try: written the first time, and after a commit, whose version is a higher one.
    expect(written("failing")).toBeLessThanOrEqual(5);
    expect(written("failing", 1, true)).toBe(0);
    expect(written("failing")).toBe(3);
    expect(written({ n: 2, plan: "a" })).toBeLessThanOrEqual(5);
    expect(written({ n: 3, plan: "b" })).toBe(5);
  }));

it("the source: a mark and its answer are one row each, whatever is written in the window", () =>
  runInDurableObject(shardStub("room:projection-source-rows"), (_o, state) => {
    const d = new DoSqlDriver(state.storage);
    for (const s of PROJECTION_SOURCE_DDL) d.exec(s);
    const p: ProjectionManifest = { name: "p", id: ID, version: 1, shard: "org", from: ["orders"], debounceMs: 1_000, orderBy: [], digest: "" };
    const source = new ProjectionSource(d, { projections: [p], buildOf: () => 1, backoffMs: () => 0, empty: () => false });
    source.open("e", 0);
    const cost = <R>(f: () => R): [number, number, R] => {
      const [r, w] = [d.rowsRead, d.rowsWritten];
      const x = f();
      return [d.rowsRead - r, d.rowsWritten - w, x];
    };
    const turn = (at: number) => {
      expect(source.begin(at)).toMatchObject({ sync: false });
      return source.call(ID, at, at, () => ({ value: {}, order: {} }))!;
    };
    source.answer(turn(0), { ok: true }, 0);
    expect(cost(() => source.touched(new Set(["orders"]), 0))[1]).toBe(1);
    for (let i = 0; i < 100; i++) expect(cost(() => source.touched(new Set(["orders"]), i)).slice(0, 2)).toEqual([0, 0]);
    const [, sent, call] = cost(() => turn(1_000));
    expect(sent).toBe(0);
    expect(cost(() => source.answer(call, { ok: true }, 1_000))[1]).toBe(1);
  }));

it("a page of a list reads what it shows, however many rows the projection has; one whose `version` nobody sent yet passes them all", () =>
  runInDurableObject(shardStub("room:projection-list-rows"), (_o, state) => {
    const d = new DoSqlDriver(state.storage);
    for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) d.exec(s);
    const registry = new GidxBucket(d, () => "own", undefined, () => 0);
    const bucket = new ProjectionBucket(d, registry);
    const { inc } = registry.announce(ID, 1, "");
    registry.ready(ID, 1, inc, "");
    d.transaction(() => bucket.receive({ shard: "org:0", proj: ID, build: 1, version: 1, nonce: "a", was: inc, v: 1, says: "value", value: { n: 0 }, order: { n: gidxKeyOf([0]) } }, 1));
    const many = "WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < 30000)";
    d.exec(`${many} INSERT INTO _ember_proj SELECT ix, 'org:' || x, nonce, v, build, version, value, ord, at, gone, failing FROM _ember_proj, i`);
    d.exec(`${many} INSERT INTO _ember_proj_ord SELECT ix, f, key, 'org:' || x FROM _ember_proj_ord, i`);
    const read = (fn: () => unknown): number => {
      const [before, own] = [d.rowsRead, bucket.rowsRead];
      fn();
      // The bucket charges by its own count: all of it but the registry's row.
      expect(d.rowsRead - before - (bucket.rowsRead - own)).toBeLessThanOrEqual(1);
      return d.rowsRead - before;
    };
    const list = (version: number, order: string | null) => () => bucket.list({ proj: ID, build: 1, version, order, desc: false, after: null, limit: 10 }, 2);
    expect(read(list(1, "n"))).toBeLessThan(40);
    expect(read(list(1, null))).toBeLessThan(30);
    const standing = (version: number) => () => bucket.standing(ID, version, 6);
    expect(read(standing(1))).toBeLessThan(10);
    expect(read(() => bucket.get({ proj: ID, build: 1, version: 1, shards: ["org:5"] }, 2))).toBeLessThan(5);
    expect(read(() => bucket.nextAt(2))).toBeLessThan(20);
    // Failing shards, with a value and without: each is found by the index, and counted.
    d.exec("UPDATE _ember_proj SET failing = 1 WHERE shard IN ('org:7', 'org:8')");
    d.exec("UPDATE _ember_proj SET failing = 2 WHERE shard = 'org:9'");
    expect(list(1, "n")()).toMatchObject({ complete: false, failing: 3 });
    expect(read(list(1, "n"))).toBeLessThan(40);
    expect(standing(1)()).toEqual({ without: ["org:9"], failing: ["org:7", "org:8"] });
    for (const version of [1, 2]) expect(read(standing(version))).toBeLessThan(20);
    // A `version` that is still being built: docs/design/projections.md §4.
    expect(read(list(2, "n"))).toBeGreaterThan(60_000);
  }));

it("a named target: what a changed row, the notice, the question and the receipt write in the bucket, and that a question reads only its page", () =>
  runInDurableObject(shardStub("room:projection-hop-rows"), (_o, state) => {
    const d = new DoSqlDriver(state.storage);
    for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) d.exec(s);
    const registry = new GidxBucket(d, () => "own", undefined, () => 0);
    const bucket = new ProjectionBucket(d, registry);
    const { inc } = registry.announce(ID, 1, "");
    registry.ready(ID, 1, inc, "");
    const cost = <R>(f: () => R): [number, number, R] => {
      const [r, w] = [d.rowsRead, d.rowsWritten];
      const x = d.transaction(f);
      return [d.rowsRead - r, d.rowsWritten - w, x];
    };
    const v = new Map<string, number>();
    const put = (shard: string, n: number, to = true) => {
      const next = (v.get(shard) ?? 0) + 1;
      v.set(shard, next);
      return cost(() => bucket.receive({ shard, proj: ID, build: 1, version: 1, nonce: "a", was: next === 1 ? inc : "a", v: next, says: "value", value: { n }, order: {}, ...(to ? { to: true as const } : {}) }, 0))[1];
    };
    const ask = (token: string | null, o: object = { news: true }) => cost(() => bucket.hop({ proj: ID, version: 1, ask: { token, ...o } as never }, 0));
    const many = Array.from({ length: 100 }, (_, i) => `org:${i}`);
    // The feed's own row is written with the first change.
    for (const s of many) put(s, 0);
    let token = (ask(null)[2] as { token: string }).token;
    for (let more = true; more; ) {
      const a = ask(token)[2] as unknown as { token: string; rows: unknown[] };
      token = a.token;
      more = a.rows.length > 0;
    }
    expect(ask(token)[1], "a question with nothing to answer").toBe(0);

    // The value, its entry, and the first one the time of the notice.
    expect([put("org:1", 1), put("org:2", 1), put("org:1", 2)]).toEqual([3, 2, 1]);
    const [, notice, projs] = cost(() => bucket.feed.notice(2_000));
    expect([notice, projs.map((x) => x.proj)]).toEqual([1, [ID]]);
    const [read, answered, a] = ask(token);
    expect(a).toMatchObject({ rows: [{ shard: "org:1" }, { shard: "org:2" }], gone: [] });
    // The two entries, and the token.
    expect(answered).toBe(3);
    expect(read).toBeLessThan(20);
    expect(ask((a as { token: string }).token)[1], "the receipt").toBe(1);
  }));
