// Mutations run on the client (Brigade RFC 0016 gap G5): the server's handler over an overlay of a replica.
import { describe, expect, it } from "vitest";
import {
  defineTxnState,
  EmberError,
  mutationGeneric,
  overlayReader,
  prepareLocalDatabase,
  queryGeneric,
  runLocalMutation,
  runLocalQuery,
  sqlLocalReader,
  sqlReplicaWriter,
  v,
  type Doc,
  type LocalReader,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { schema } from "./fixtures.ts";

const EMPTY: LocalReader = { scan: () => [], get: () => null };
const mutation = (handler: (ctx: any, args: any) => unknown, args: Record<string, any> = {}) => mutationGeneric({ args, handler: handler as any }) as any;
const query = (handler: (ctx: any, args: any) => unknown, args: Record<string, any> = {}) => queryGeneric({ args, handler: handler as any }) as any;

const byChannel = query((ctx, { channel }) => ctx.db.query("messages").withIndex("by_channel", (r: any) => r.eq("channel", channel)).collect(), { channel: v.string() });
const newest = query((ctx, { channel }) => ctx.db.query("messages").withIndex("by_channel", (r: any) => r.eq("channel", channel)).order("desc").take(2), { channel: v.string() });

describe("runLocalMutation", () => {
  it("ctx.txn.get works and lasts one run; nothing is flushed, as no trigger runs either", () => {
    let flushed = 0;
    const slot = defineTxnState("ids", { create: () => [] as string[], flush: () => void flushed++ });
    const send = mutation((ctx, { x }) => {
      ctx.txn.get(slot).push(x);
      return ctx.txn.get(slot);
    }, { x: v.string() });
    for (const x of ["a", "b"]) expect(runLocalMutation(send, { x }, { schema, reader: overlayReader(EMPTY, schema) }).value).toEqual([x]);
    expect(flushed).toBe(0);
    // Refused as in a real run.
    const using = (x: unknown) => () => runLocalMutation(mutation((ctx) => void ctx.txn.get(x)), {}, { schema, reader: overlayReader(EMPTY, schema) });
    expect(using({})).toThrow(expect.objectContaining({ code: "InvalidTxnState" }));
    expect(using(defineTxnState("late", { create: async () => 1 }))).toThrow(expect.objectContaining({ code: "AsyncHandler" }));
  });

  it("inserts, patches and deletes in an overlay; queries over it see the writes in index order", () => {
    const r = overlayReader(EMPTY, schema);
    const author = runLocalMutation(mutation((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.dev", admin: false })), {}, { schema, reader: r }).value as string;
    const send = mutation((ctx, a) => ctx.db.insert("messages", { ...a, author }), { channel: v.string(), body: v.string(), likes: v.number() });
    const ids = ["one", "two", "three"].map((body, i) => runLocalMutation(send, { channel: "a", body, likes: i }, { schema, reader: r, now: 10 + i }).value as string);
    expect((runLocalQuery(byChannel, { channel: "a" }, { schema, reader: r }).value as Doc[]).map((m) => m.body)).toEqual(["one", "two", "three"]);
    expect((runLocalQuery(newest, { channel: "a" }, { schema, reader: r }).value as Doc[]).map((m) => m.body)).toEqual(["three", "two"]);
    const edit = mutation((ctx, { id }) => {
      ctx.db.patch(id, { body: "uno" });
      return ctx.db.get(id).body; // reads see the mutation's own writes
    }, { id: v.id("messages") });
    expect(runLocalMutation(edit, { id: ids[0] }, { schema, reader: r }).value).toBe("uno");
    const out = runLocalMutation(mutation((ctx, { id }) => ctx.db.delete(id), { id: v.id("messages") }), { id: ids[1] }, { schema, reader: r });
    expect(out.changes).toEqual([{ table: "messages", id: ids[1], before: expect.objectContaining({ body: "two" }), after: null }]);
    expect((runLocalQuery(byChannel, { channel: "a" }, { schema, reader: r }).value as Doc[]).map((m) => m.body)).toEqual(["uno", "three"]);
    expect(r.get("messages", ids[0]!)).toMatchObject({ _id: ids[0], body: "uno", channel: "a", author });
  });

  it("runs over a local SQLite replica: every way to read a few rows of an index", () => {
    const local = createNodeSqliteDriver();
    prepareLocalDatabase(local, schema);
    const r = overlayReader(EMPTY, schema);
    const author = runLocalMutation(mutation((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.dev", admin: false })), {}, { schema, reader: r }).value as string;
    const send = mutation((ctx) => ["a", "b", "c"].forEach((body) => ctx.db.insert("messages", { channel: "a", body, likes: 0, author })));
    const w = sqlReplicaWriter(local, schema);
    for (const c of runLocalMutation(send, {}, { schema, reader: r }).changes) w.upsert(c.table, c.after!);
    const read = mutation((ctx) => {
      const all = () => ctx.db.query("messages").withIndex("by_channel", (x: any) => x.eq("channel", "a"));
      const page = all().paginate({ numItems: 2, cursor: null });
      const next = all().paginate({ numItems: 2, cursor: page.continueCursor });
      return [[all().first()], all().take(2), page.page, next.page, all().collect()].map((docs) => docs.map((d: any) => d.body).join(""));
    });
    expect(runLocalMutation(read, {}, { schema, reader: overlayReader(sqlLocalReader(local, schema), schema) }).value).toEqual(["a", "ab", "ab", "c", "abc"]);
  });

  it("lastCreationTime: rows of runs in one millisecond come in the order of the runs", () => {
    const r = overlayReader(EMPTY, schema);
    const author = runLocalMutation(mutation((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.dev", admin: false })), {}, { schema, reader: r }).value as string;
    const send = mutation((ctx, { bodies }) => bodies.forEach((body: string) => ctx.db.insert("messages", { channel: "a", body, likes: 0, author })), { bodies: v.array(v.string()) });
    let last = 0;
    const all = ["a", "b", "c", "d", "e", "f"].map((x) => [`${x}1`, `${x}2`]);
    for (const [i, bodies] of all.entries()) {
      last = runLocalMutation(send, { bodies }, { schema, reader: r, now: 10, seed: i, lastCreationTime: last }).lastCreationTime;
    }
    // A run that inserts nothing gives back what it was given.
    expect(runLocalMutation(send, { bodies: [] }, { schema, reader: r, now: 99, lastCreationTime: last }).lastCreationTime).toBe(last);
    const rows = runLocalQuery(byChannel, { channel: "a" }, { schema, reader: r }).value as Doc[];
    expect(rows.map((m) => m.body)).toEqual(all.flat());
    expect(rows.at(-1)!._creationTime).toBe(last);
  });

  it("insert(table, (id) => doc) builds the document from its id, as on the server", () => {
    const r = overlayReader(EMPTY, schema);
    const id = runLocalMutation(mutation((ctx) => ctx.db.insert("users", (id: string) => ({ name: id, email: "a@x.dev", admin: false }))), {}, { schema, reader: r }).value as string;
    expect(r.get("users", id)).toMatchObject({ _id: id, name: id });
    expect(() => runLocalMutation(mutation((ctx) => ctx.db.insert("users", () => ({ name: 1 }))), {}, { schema, reader: r })).toThrow(/invalid/);
  });

  it("insert(table, (id) => doc): a refused document undoes what the callback wrote and scheduled, even when caught", () => {
    const r = overlayReader(EMPTY, schema);
    const out = runLocalMutation(
      mutation((ctx: any) => {
        const kept = ctx.db.insert("users", { name: "kept", email: "k@x.dev", admin: false });
        try {
          ctx.db.insert("users", (id: string) => {
            ctx.db.insert("users", { name: `child of ${id}`, email: "c@x.dev", admin: false });
            ctx.db.patch(kept, { name: "overwritten" });
            ctx.scheduler.runAfter(0, "users:noop", {});
            return { name: 1 };
          });
        } catch {
          // swallowed: the mutation goes on
        }
        return kept;
      }),
      {},
      { schema, reader: r },
    );
    expect(out.changes.map((c) => c.after?.name)).toEqual(["kept"]);
    expect(out.jobs).toEqual([]);
    expect(r.get("users", out.value as string)).toMatchObject({ name: "kept" });
  });

  it("validates like the engine: arguments, system fields, the document shape, missing documents", () => {
    const r = overlayReader(EMPTY, schema);
    const write = (fn: any, args: unknown = {}) => () => runLocalMutation(fn, args, { schema, reader: r });
    expect(write(mutation(() => null, { n: v.number() }), { n: "x" })).toThrow(/Invalid arguments/);
    expect(write(mutation((ctx) => ctx.db.insert("users", { _id: "x", name: "a", email: "a@x.dev", admin: false })))).toThrow(/System field _id/);
    expect(write(mutation((ctx) => ctx.db.insert("users", { name: 1, email: "a@x.dev", admin: false })))).toThrow(/invalid/);
    expect(write(mutation((ctx) => ctx.db.patch("users_01J0000000000000000000000", { name: "a" })))).toThrow(EmberError);
    expect(write(mutation((ctx) => ctx.storage.generateUploadUrl()))).toThrow(/not available/);
    expect(write(mutation((ctx) => ctx.tokens.mint({ purpose: "p", ttlMs: 1 })))).toThrow(/ctx\.tokens\.mint.*not available/);
  });

  it("a system field that is undefined is no field, as on the server", () => {
    const r = overlayReader(EMPTY, schema);
    const go = (f: (ctx: any) => unknown) => runLocalMutation(mutation(f), {}, { schema, reader: r }).value as any;
    const NONE = { _id: undefined, _creationTime: undefined };
    const id = go((ctx) => ctx.db.insert("users", { ...NONE, name: "Ada", email: "a@x.dev", admin: false }));
    go((ctx) => ctx.db.patch(id, { ...NONE, name: "Bea" }));
    expect(r.get("users", id)).toEqual({ _id: id, _creationTime: expect.any(Number), name: "Bea", email: "a@x.dev", admin: false });
    go((ctx) => ctx.db.replace(id, { ...NONE, name: "Cid", email: "a@x.dev", admin: false }));
    expect(r.get("users", id)).toMatchObject({ _id: id, name: "Cid" });
    expect(() => go((ctx) => ctx.db.insert("users", { _id: null, name: "Ada", email: "a@x.dev", admin: false }))).toThrow("System field _id cannot be written");
  });

  it("a handler that throws leaves the caller's overlay as it was", () => {
    const r = overlayReader(EMPTY, schema);
    expect(() =>
      runLocalMutation(
        mutation((ctx) => {
          ctx.db.insert("users", { name: "half", email: "h@x.dev", admin: false });
          throw new Error("rule");
        }),
        {},
        { schema, reader: r },
      ),
    ).toThrow("rule");
    expect(r.changes()).toEqual([]);
  });

  it("increment and the scheduler check their input like the engine", () => {
    const r = overlayReader(EMPTY, schema);
    const author = runLocalMutation(mutation((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.dev", admin: false })), {}, { schema, reader: r }).value as string;
    const id = runLocalMutation(mutation((ctx) => ctx.db.insert("messages", { channel: "a", author, body: "b", likes: 1 })), {}, { schema, reader: r }).value as string;
    const run = (h: (ctx: any) => unknown) => runLocalMutation(mutation(h), {}, { schema, reader: r });
    expect(run((ctx) => ctx.db.increment(id, "likes", 2)).value).toBe(3);
    expect(() => run((ctx) => ctx.db.increment(id, "likes", "2"))).toThrow(/finite number or a bigint/);
    expect(() => run((ctx) => ctx.db.increment(id, "likes", 1n))).toThrow(/not an int64/);
    expect(() => run((ctx) => ctx.db.increment(id, "body", 1))).toThrow(/not a number/);
    expect(() => run((ctx) => ctx.scheduler.runAfter(Number.NaN, "x:y"))).toThrow(/finite/);
    const out = run((ctx) => {
      ctx.scheduler.runAfter(-50, "x:soon");
      const later = ctx.scheduler.runAfter(10, "x:later");
      ctx.scheduler.cancel(later);
    });
    expect(out.jobs.map((j) => [j.fn, j.runAt >= Date.now() - 1000])).toEqual([["x:soon", true]]);
  });

  it("records scheduled jobs without running them; ctx.random is seeded", () => {
    const r = overlayReader(EMPTY, schema);
    const fn = mutation((ctx) => {
      ctx.scheduler.runAfter(1000, "jobs:later", { x: 1 });
      return [ctx.random(), ctx.random()];
    });
    const a = runLocalMutation(fn, {}, { schema, reader: r, now: 5_000, seed: 42 });
    const b = runLocalMutation(fn, {}, { schema, reader: r, now: 5_000, seed: 42 });
    expect(a.value).toEqual(b.value);
    expect(a.jobs).toEqual([{ id: expect.stringMatching(/^job_/), fn: "jobs:later", args: { x: 1 }, runAt: 6_000 }]);
  });

  it("an overlay over a base hides the base's rewritten rows and keeps the rest of its range", () => {
    const base = overlayReader(EMPTY, schema);
    const send = mutation((ctx, a) => ctx.db.insert("messages", a), { channel: v.string(), body: v.string(), author: v.string(), likes: v.number() });
    const author = runLocalMutation(mutation((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@x.dev", admin: false })), {}, { schema, reader: base }).value as string;
    const [x, y] = ["x", "y"].map((body, i) => runLocalMutation(send, { channel: "a", body, author, likes: i }, { schema, reader: base, now: 100 + i }).value as string);
    const top = overlayReader(base, schema);
    runLocalMutation(mutation((ctx, { id }) => ctx.db.patch(id, { channel: "b" }), { id: v.id("messages") }), { id: x }, { schema, reader: top });
    expect((runLocalQuery(byChannel, { channel: "a" }, { schema, reader: top }).value as Doc[]).map((m) => m._id)).toEqual([y]);
    expect((runLocalQuery(byChannel, { channel: "b" }, { schema, reader: top }).value as Doc[]).map((m) => m._id)).toEqual([x]);
    // The base is untouched.
    expect((runLocalQuery(byChannel, { channel: "a" }, { schema, reader: base }).value as Doc[]).map((m) => m._id)).toEqual([x, y]);
  });
});
