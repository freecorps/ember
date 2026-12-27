// `t.run` of `@freecorps/ember-testing/convex-test` (#242): one transaction whatever its callback awaits, as convex-test's,
// with `ctx.storage.store` and `get` in it. The app is a gym: classes, bookings, posters.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionGeneric as action,
  anyApi,
  defineApp,
  defineSchema,
  defineShard,
  defineTable,
  defineTriggers,
  defineTxnState,
  internalMutationGeneric as internalMutation,
  mutationGeneric as mutation,
  queryGeneric as query,
  unsafeRef,
  v,
  type ApiFromModules,
  type MutationCtx,
} from "@freecorps/ember-server";
import { convexTest } from "../src/convex-test.ts";
import { emberTest } from "../src/index.ts";

const schema = defineSchema({
  shards: { gym: defineShard({ key: v.string() }) },
  tables: {
    classes: defineTable({ name: v.string(), poster: v.optional(v.file()) }),
    log: defineTable({ what: v.string() }),
    prices: defineTable({ plan: v.string() }).replicated(),
  },
});

const names = defineTxnState("names", {
  create: () => [] as string[],
  flush: (ctx, list) => void ctx.db.insert("log", { what: `flushed ${list.join(",")}` }),
});
const triggers = defineTriggers({
  classes: (ctx, change) => {
    const doc = change.newDoc as { name: string } | null;
    if (doc?.name === "refused") throw new Error("the trigger refuses it");
    ctx.db.insert("log", { what: `${change.operation} ${doc?.name}` });
  },
});

const gym = {
  classes: query({ handler: (ctx) => ctx.db.query("classes").collect().map((c) => c.name) }),
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((l) => l.what) }),
  prices: query({ handler: (ctx) => ctx.db.query("prices").collect().map((p) => p.plan) }),
  add: mutation({ args: { name: v.string() }, handler: (ctx, a) => ctx.db.insert("classes", a) }),
  fail: internalMutation({ handler: (ctx) => {
    ctx.db.insert("classes", { name: "of a mutation that fails" });
    throw new Error("nested");
  } }),
  price: mutation({ args: { plan: v.string() }, handler: (ctx, a) => ctx.db.insert("prices", a) }),
  addFromAction: action({ args: { name: v.string() }, handler: async (ctx, a) => ctx.runMutation(unsafeRef<"mutation">("gym:add"), a) }),
  posterInQuery: query({ args: { id: v.string() }, handler: (ctx, { id }) => ({ url: ctx.storage.getUrl(id), meta: ctx.storage.getMetadata(id) }) }),
  posterInMutation: mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ({ url: ctx.storage.getUrl(id), size: ctx.storage.getMetadata(id)?.size }) }),
  posterInAction: action({ args: { id: v.string() }, handler: async (ctx, { id }) => new TextDecoder().decode(await (await ctx.storage.get(id))?.arrayBuffer()) }),
  posterAsBlob: action({
    args: { id: v.string() },
    handler: async (ctx, { id }) => {
      const blob = await (await ctx.storage.get(id))!.blob();
      return [await (await ctx.storage.get(id))!.text(), blob instanceof Blob, blob.type, blob.size, await blob.slice(2).text()];
    },
  }),
};
const api = anyApi as unknown as ApiFromModules<{ gym: typeof gym }>;

const open: Array<{ close(): void }> = [];
const start = () => {
  const t = convexTest(schema, { gym }, { triggers });
  open.push(t);
  return t;
};
afterEach(() => {
  vi.useRealTimers();
  for (const t of open.splice(0)) t.close();
});
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

it("an error after an await undoes everything the run did, its triggers' writes included", async () => {
  const t = start();
  const run = t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "yoga" });
    await later();
    await ctx.db.insert("classes", { name: "boxing" });
    throw new Error("the callback failed");
  });
  await expect(run).rejects.toThrow("the callback failed");
  expect(await t.query(api.gym.classes, {})).toEqual([]);
  expect(await t.query(api.gym.log, {})).toEqual([]);
});

it("a write that fails after an await undoes the ones before it", async () => {
  const t = start();
  await expect(t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "yoga" });
    await ctx.db.insert("classes", { name: 3 } as never);
  })).rejects.toThrow(/Expected string/);
  expect(await t.query(api.gym.classes, {})).toEqual([]);
});

it("an error the callback catches undoes only its part", async () => {
  const t = start();
  await t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "yoga" });
    await later();
    try {
      await ctx.runMutation(unsafeRef<"mutation">("gym:fail"), {});
    } catch {
      await ctx.db.insert("classes", { name: "boxing" });
    }
    try {
      await ctx.db.insert("classes", { name: "refused" });
    } catch {
      // the trigger's
    }
  });
  expect(await t.query(api.gym.classes, {})).toEqual(["yoga", "boxing"]);
  expect(await t.query(api.gym.log, {})).toEqual(["insert yoga", "insert boxing"]);
});

it("reads its own writes across awaits, and a mutation it runs is in the same transaction", async () => {
  const t = start();
  const seen = await t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "yoga" });
    await later();
    await ctx.runMutation(api.gym.add, { name: "boxing" });
    return { rows: await ctx.runQuery(api.gym.classes, {}), own: (await ctx.db.query("classes").collect()).length };
  });
  expect(seen).toEqual({ rows: ["yoga", "boxing"], own: 2 });
});

it("runs, queries, mutations and the calls of an action wait for the open one", async () => {
  const t = start();
  const run = (n: string) => t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: `${n}1` });
    await later();
    await ctx.db.insert("classes", { name: `${n}2` });
  });
  const failed = t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "undone" });
    await later();
    throw new Error("undo");
  });
  const others = [run("a"), run("b"), t.mutation(api.gym.add, { name: "m" }), t.action(api.gym.addFromAction, { name: "from an action" })];
  const read = t.query(api.gym.classes, {});
  await expect(failed).rejects.toThrow("undo");
  expect(await read).not.toContain("undone");
  await Promise.all(others);
  const rows = await t.query(api.gym.classes, {});
  // Each run whole, and what was not a run kept though the first one was undone.
  expect([...rows].sort()).toEqual(["a1", "a2", "b1", "b2", "from an action", "m"]);
  expect(rows.indexOf("a2")).toBe(rows.indexOf("a1") + 1);
  expect(rows.indexOf("b2")).toBe(rows.indexOf("b1") + 1);
});

it("`t` inside the callback is an error that says what to use, and the run is undone", async () => {
  const t = start();
  for (const call of [() => t.mutation(api.gym.add, { name: "x" }), () => t.query(api.gym.classes, {}), () => t.run(() => null)]) {
    await expect(t.run(async (ctx) => {
      await ctx.db.insert("classes", { name: "yoga" });
      await call();
    })).rejects.toThrow(/inside t\.run's callback.*Use its ctx/);
  }
  expect(await t.query(api.gym.classes, {})).toEqual([]);
});

it("its ctx ends with it", async () => {
  const t = start();
  let kept: { db: { insert(table: "classes", doc: { name: string }): unknown }; storage: { store(b: Blob): Promise<unknown> } } | undefined;
  await t.run(async (ctx) => {
    kept = ctx;
    await later();
  });
  expect(() => kept!.db.insert("classes", { name: "late" })).toThrow(/ctx was used after its function/);
  await expect(kept!.storage.store(new Blob(["late"]))).rejects.toThrow(/t\.run has ended/);
  expect(await t.query(api.gym.classes, {})).toEqual([]);
});

it("transaction state is flushed once, at the end", async () => {
  const t = start();
  await t.run(async (ctx) => {
    ctx.txn.get(names).push("yoga");
    await later();
    ctx.txn.get(names).push("boxing");
  });
  expect(await t.query(api.gym.log, {})).toEqual(["flushed yoga,boxing"]);
});

it("a `.replicated()` row written after an await reaches the other shards", async () => {
  const t = start();
  const at = { shard: "gym:north" };
  expect(await t.query(api.gym.prices, {}, at)).toEqual([]);
  const ember = await t.ember();
  await ember.syncReplicas();
  await t.run(async (ctx) => {
    await ctx.db.insert("prices", { plan: "monthly" });
    await later();
    await ctx.db.insert("prices", { plan: "yearly" });
  });
  await ember.syncReplicas();
  expect(await t.query(api.gym.prices, {}, at)).toEqual(["monthly", "yearly"]);
});

it("finishAllScheduledFunctions gives the shards the `.replicated()` rows, also of what a job wrote, and counts no round for it", async () => {
  vi.useFakeTimers();
  const t = start();
  const at = { shard: "gym:north" };
  expect(await t.query(api.gym.prices, {}, at)).toEqual([]);
  await t.mutation(api.gym.price, { plan: "monthly" });
  await t.finishAllScheduledFunctions(vi.runAllTimers, 1);
  expect(await t.query(api.gym.prices, {}, at)).toEqual(["monthly"]);
  await t.run((ctx) => void ctx.scheduler.runAfter(1000, api.gym.price, { plan: "yearly" }));
  await t.finishAllScheduledFunctions(vi.runAllTimers, 2);
  expect(await t.query(api.gym.prices, {}, at)).toEqual(["monthly", "yearly"]);
  // A run that is open, and waits for a timer, ends meanwhile.
  let run!: Promise<void>;
  let ended = false;
  await new Promise<void>((opened) => {
    run = t.run(async (ctx) => {
      opened();
      await new Promise((r) => setTimeout(r, 1000));
      ctx.db.insert("prices", { plan: "daily" });
    });
    void run.then(() => (ended = true));
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(ended).toBe(true);
  expect(await t.query(api.gym.prices, {}, at)).toEqual(["monthly", "yearly", "daily"]);
  // A job that starts once the shards were given what there was.
  await t.run((ctx) => void ctx.scheduler.runAfter(0, api.gym.price, { plan: "weekly" }));
  let calls = 0;
  await t.finishAllScheduledFunctions(() => void (calls++ && vi.runAllTimers()));
  expect(await t.query(api.gym.prices, {}, at)).toEqual(["monthly", "yearly", "daily", "weekly"]);
});

it("a job that a trigger on a `.replicated()` table schedules in the other shards runs", async () => {
  vi.useFakeTimers();
  const priced = defineTriggers({ prices: (ctx: MutationCtx, change: { newDoc: { plan: string } | null }) => void ctx.scheduler.runAfter(1000, unsafeRef<"mutation">("gym:add"), { name: `sells ${change.newDoc!.plan}` }) } as never);
  const t = convexTest(schema, { gym }, { triggers: priced });
  open.push(t);
  const at = { shard: "gym:north" };
  expect(await t.query(api.gym.classes, {}, at)).toEqual([]);
  for (const plan of ["monthly", "yearly"]) {
    await t.mutation(api.gym.price, { plan });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  }
  expect(await t.query(api.gym.classes, {}, at)).toEqual(["sells monthly", "sells yearly"]);
});

it("jobs scheduled after an await run, and those of a run that fails never do", async () => {
  vi.useFakeTimers();
  const t = start();
  await t.run(async (ctx) => {
    await Promise.resolve();
    ctx.scheduler.runAfter(0, api.gym.add, { name: "kept" });
  });
  await expect(t.run(async (ctx) => {
    ctx.scheduler.runAfter(0, api.gym.add, { name: "undone" });
    await Promise.resolve();
    throw new Error("undo");
  })).rejects.toThrow("undo");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await t.query(api.gym.classes, {})).toEqual(["kept"]);
});

it("a job whose timer fires while a run is open runs after it", async () => {
  const t = start();
  await t.mutation(api.gym.add, { name: "first" });
  await t.run((ctx) => void ctx.scheduler.runAfter(0, api.gym.add, { name: "job" }));
  await expect(t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "undone" });
    await later();
    await later();
    throw new Error("undo");
  })).rejects.toThrow("undo");
  await t.finishInProgressScheduledFunctions();
  expect(await t.query(api.gym.classes, {})).toEqual(["first", "job"]);
});

it("the callback may be synchronous, and one that returns nothing answers null", async () => {
  const t = start();
  expect(await t.run((ctx) => void ctx.db.insert("classes", { name: "yoga" }))).toBeNull();
  expect(await t.run(async () => {})).toBeNull();
  await expect(t.run((ctx) => {
    ctx.db.insert("classes", { name: "undone" });
    throw new Error("sync");
  })).rejects.toThrow("sync");
  expect(await t.query(api.gym.classes, {})).toEqual(["yoga"]);
});

it("a harness closed while a run is open keeps nothing and says so", async () => {
  const t = start();
  await expect(t.run(async (ctx) => {
    await ctx.db.insert("classes", { name: "yoga" });
    t.close();
  })).rejects.toThrow(/closed/);
});

it("ctx.storage.store: the file is there for queries, mutations, actions and its URL", async () => {
  const t = start();
  const id = await t.run(async (ctx) => {
    const poster = await ctx.storage.store(new Blob(["a poster"], { type: "text/plain" }));
    await ctx.db.insert("classes", { name: "yoga", poster });
    expect(new TextDecoder().decode(await (await ctx.storage.get(poster))!.arrayBuffer())).toBe("a poster");
    return poster;
  });
  const { url, meta } = await t.query(api.gym.posterInQuery, { id });
  expect(meta).toMatchObject({ size: 8, contentType: "text/plain" });
  expect(await t.mutation(api.gym.posterInMutation, { id })).toMatchObject({ url: expect.any(String), size: 8 });
  expect(await t.action(api.gym.posterInAction, { id })).toBe("a poster");
  expect(await (await t.fetch(url!)).text()).toBe("a poster");
  // A row refers to it: deleted all the same, as in Convex (`deleteInUse: "allow"`).
  await t.run(async (ctx) => ctx.storage.delete(id));
  expect((await t.query(api.gym.posterInQuery, { id })).meta).toBeNull();
  expect((await t.fetch(url!)).status).toBe(404);
});

it("ctx.storage.get of t.run gives a Blob, as Convex's, with what Ember's file has too; an app's action gets the latter", async () => {
  const t = start();
  const plain = await t.run(async (ctx) => {
    const id = await ctx.storage.store(new Blob(["a poster"], { type: "text/plain" }));
    const file = (await ctx.storage.get(id))!;
    expect(file).toBeInstanceOf(Blob);
    expect([await file.text(), file.type, file.size]).toEqual(["a poster", "text/plain", 8]);
    expect([await file.slice(2).text(), await new Response(file.stream()).text()]).toEqual(["poster", "a poster"]);
    expect(file).toMatchObject({ storageId: id, contentType: "text/plain", sha256: ctx.storage.getMetadata(id)!.sha256 });
    expect(await new Response(file.body).text()).toBe("a poster");
    const plain = await ctx.storage.store(new Blob(["x"]));
    expect((await ctx.storage.get(plain))!.type).toBe("");
    return plain;
  });
  await t.run(async (ctx) => {
    await ctx.storage.delete(plain);
    // (convex-test: no file without its `_storage` row, from this line on.)
    expect(await ctx.storage.get(plain)).toBeNull();
  });
  expect(await t.run(async (ctx) => ctx.storage.get(plain))).toBeNull();
  const typed = await t.run(async (ctx) => ctx.storage.store(new Blob(["a poster"], { type: "text/plain" })));
  expect(await t.action(api.gym.posterAsBlob, { id: typed })).toEqual(["a poster", true, "text/plain", 8, "poster"]);
  const typeless = await t.run(async (ctx) => {
    const id = await ctx.storage.store(new Blob(["my poster"]));
    expect(await (await ctx.storage.get(id))!.blob()).toBeInstanceOf(Blob);
    return id;
  });
  expect(await t.action(api.gym.posterAsBlob, { id: typeless })).toEqual(["my poster", true, "", 9, " poster"]);
});

it("a file of a run that fails is gone, and one the run deletes is back when it fails", async () => {
  const t = start();
  let id = "";
  let url = "";
  await expect(t.run(async (ctx) => {
    id = await ctx.storage.store(new Blob(["undone"]));
    url = ctx.storage.getUrl(id)!;
    throw new Error("undo");
  })).rejects.toThrow("undo");
  expect((await t.query(api.gym.posterInQuery, { id })).meta).toBeNull();
  expect((await t.fetch(url)).status).toBe(404);

  const kept = await t.run(async (ctx) => ctx.storage.store(new Blob(["kept"])));
  await expect(t.run(async (ctx) => {
    await ctx.storage.delete(kept);
    throw new Error("undo");
  })).rejects.toThrow("undo");
  expect(await t.action(api.gym.posterInAction, { id: kept })).toBe("kept");
  const link = (await t.query(api.gym.posterInQuery, { id: kept })).url!;
  await t.run(async (ctx) => ctx.storage.delete(kept));
  expect((await t.query(api.gym.posterInQuery, { id: kept })).meta).toBeNull();
  expect((await t.fetch(link)).status).toBe(404);
});

const fileWarnings = async (rule: "fileIds" | "unreferenced" | "deleteInUse", fn: () => Promise<void>) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fn();
    return warn.mock.calls.map(String).filter((x) => x.includes(rule)).length;
  } finally {
    warn.mockRestore();
  }
};

describe("a stored file that no v.file() names", () => {
  /** Whether it is there a day later. */
  const stays = async (t: ReturnType<typeof start>) => {
    const [id, other] = await t.run(async (ctx) => [await ctx.storage.store(new Blob(["a"])), await ctx.storage.store(new Blob(["b"]))]);
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    // (The shard's collector has its turn.)
    await t.run(async (ctx) => ctx.storage.delete(other!));
    return t.run(async (ctx) => [(await ctx.storage.get(id!)) !== null, (await ctx.storage.get(other!)) !== null]);
  };

  it("stays, as in Convex; the console says once what production does", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await fileWarnings("unreferenced", async () => {
      const t = start();
      expect(await stays(t)).toEqual([true, false]);
      expect(await stays(t)).toEqual([true, false]);
    })).toBe(1);
    // An app that says something else of files says nothing of this.
    expect(await fileWarnings("unreferenced", async () => {
      const t = convexTest(schema, { gym }, { triggers, app: defineApp({ storage: { fileIds: "shared" } }) });
      open.push(t);
      expect(await stays(t)).toEqual([true, false]);
    })).toBe(1);
  });

  it("does what the app says, without a word", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await fileWarnings("unreferenced", async () => {
      for (const unreferenced of ["keep", "collect"] as const) {
        const t = convexTest(schema, { gym }, { triggers, app: defineApp({ storage: { unreferenced } }) });
        open.push(t);
        expect(await stays(t)).toEqual([unreferenced === "keep", false]);
      }
    })).toBe(0);
  });
});

describe("the same bytes stored twice", () => {
  const twice = async (t: ReturnType<typeof start>) => {
    const ids = await t.run(async (ctx) => [await ctx.storage.store(new Blob(["x"], { type: "image/png" })), await ctx.storage.store(new Blob(["x"], { type: "text/plain" }))]);
    return { ids, same: ids[0] === ids[1] };
  };

  it("are two files, as in Convex: each with its type, and one stays when the other goes; the console says once what production does", async () => {
    expect(await fileWarnings("fileIds", async () => {
      const t = start();
      const { ids: [a, b], same } = await twice(t);
      expect(same).toBe(false);
      expect(await t.run(async (ctx) => [(await ctx.storage.get(a!))!.type, (await ctx.storage.get(b!))!.type])).toEqual(["image/png", "text/plain"]);
      await t.run(async (ctx) => ctx.storage.delete(a!));
      expect(await t.run(async (ctx) => [await ctx.storage.get(a!), await (await ctx.storage.get(b!))!.text()])).toEqual([null, "x"]);
      await twice(t);
    })).toBe(1);
  });

  it("are what the app says, without a word", async () => {
    expect(await fileWarnings("fileIds", async () => {
      for (const fileIds of ["unique", "shared"] as const) {
        const t = convexTest(schema, { gym }, { triggers, app: defineApp({ storage: { fileIds } }) });
        open.push(t);
        expect((await twice(t)).same).toBe(fileIds === "shared");
      }
    })).toBe(0);
  });
});

describe("ctx.storage.delete of a file that a document names", () => {
  // The shape that Convex apps have: the refusal would be swallowed, the row go, and the file stay.
  const schema = defineSchema({ tables: { sheets: defineTable({ name: v.string(), fileId: v.optional(v.file()) }) } });
  const sheets = {
    add: mutation({ args: { fileId: v.file() }, handler: (ctx, a) => ctx.db.insert("sheets", { name: "a", ...a }) }),
    see: query({ args: { fileId: v.string() }, handler: (ctx, { fileId }) => [ctx.storage.getUrl(fileId) !== null, ctx.storage.getMetadata(fileId) !== null] }),
    drop: mutation({
      args: { id: v.id("sheets"), row: v.boolean() },
      handler: (ctx, { id, row }) => {
        const { fileId } = ctx.db.get(id)!;
        try {
          ctx.storage.delete(fileId!);
        } catch {}
        const url = ctx.storage.getUrl(fileId!);
        if (row) ctx.db.delete(id);
        return url === null;
      },
    }),
    dropInAction: action({ args: { fileId: v.string() }, handler: async (ctx, { fileId }) => ctx.storage.delete(fileId).then(() => "deleted", (e: { code?: string }) => e.code) }),
  };
  const make = (storage?: Parameters<typeof defineApp>[0] extends infer O ? NonNullable<O> extends { storage?: infer S } ? S : never : never) => {
    const t = convexTest(schema, { sheets }, storage ? { app: defineApp({ storage }) } : {});
    open.push(t as never);
    return t;
  };
  const kept = async (t: ReturnType<typeof make>) => {
    const fileId = (await t.run(async (ctx) => ctx.storage.store(new Blob(["x"])))) as never;
    const id = await t.mutation("sheets:add" as never, { fileId } as never);
    return { fileId, id };
  };

  it("deletes it, as in Convex, and the row goes in the same transaction or in another; the console says once what production does", async () => {
    expect(await fileWarnings("deleteInUse", async () => {
      const t = make();
      for (const row of [true, false]) {
        const { fileId, id } = await kept(t);
        expect(await t.mutation("sheets:drop" as never, { id, row } as never)).toBe(true);
        expect(await t.query("sheets:see" as never, { fileId } as never)).toEqual([false, false]);
        expect(await t.run(async (ctx) => [await ctx.storage.get(fileId), await ctx.db.system.get(fileId)])).toEqual([null, null]);
        if (!row) await t.run(async (ctx) => ctx.db.delete(id as never));
        // A second delete is for a file that is not there.
        expect(await t.action("sheets:dropInAction" as never, { fileId } as never)).toBe("FileNotFound");
        // An id of a file that is gone is an id: Convex takes it.
        await t.mutation("sheets:add" as never, { fileId } as never);
      }
    })).toBe(1);
  });

  it("does what the app says, without a word; never with ids that others may have", async () => {
    expect(await fileWarnings("deleteInUse", async () => {
      for (const [storage, deleted] of [[{ fileIds: "unique", deleteInUse: "allow" }, true], [{ deleteInUse: "refuse" }, false], [{ fileIds: "shared" }, false]] as const) {
        const t = make(storage);
        const { fileId } = await kept(t);
        expect(await t.action("sheets:dropInAction" as never, { fileId } as never)).toBe(deleted ? "deleted" : "FileInUse");
        expect(await t.query("sheets:see" as never, { fileId } as never)).toEqual([!deleted, !deleted]);
      }
    })).toBe(0);
  });
});

it("emberTest's own t.run is as before: what follows the first await is after the commit", async () => {
  using t = emberTest({ schema, modules: { gym }, triggers });
  await expect(t.run(async (ctx) => {
    ctx.db.insert("classes", { name: "yoga" });
    await Promise.resolve();
    throw new Error("late");
  })).rejects.toThrow("late");
  expect(await t.query(api.gym.classes, {})).toEqual(["yoga"]);
});
