// #261: a shard that the scrub of a table's archives did not know of writes none of what was taken out back to R2. Each
// test looks at the bucket. The crossings stop one side at each of its calls to R2 in turn and run the whole other side
// there, so that no order of the two is left to chance.
import { actionGeneric, anyComponents, defineApp, defineSchema, mutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { encodeJson } from "@freecorps/ember-values";
import { describe, expect, test, vi } from "vitest";
import { Audit, audit, gunzipNdjson, REDACTED, type AuditEntry } from "../src/index.ts";
import { MARK_REACH_MS, readMarks, writeMark } from "../src/marks.ts";
import { memoryBucket } from "./fakes.ts";

const DAY = 86_400_000;
const log = new Audit(anyComponents.audit);
const vMode = v.union(v.literal("redact"), v.literal("delete"));
const modules = {
  t: {
    // One mutation, so all of its rows have one `at`.
    write: mutationGeneric({
      args: { table: v.string(), values: v.array(v.string()) },
      handler: (ctx: any, a: any) => {
        for (const x of a.values) ctx.runMutation(anyComponents.audit.lib.record, { table: a.table, docId: x, op: "insert", diff: { title: { to: x }, folder: { to: "inbox" } } });
      },
    }),
    purge: actionGeneric({
      args: { table: v.string(), mode: vMode, archives: v.boolean() },
      handler: (ctx: any, a: any) => log.purgeTable(ctx, { ...a, fields: ["title"] }),
    }),
  },
};
type Run = { archived: number; deleted: number; more: boolean; held?: number; key: string | null };
type Stats = { rows: number; held: number; heldTables: string | null; pending: string | null };

/** `before`/`after`: called around each call to R2 of the shard named by `on`. */
function setup(o: { config?: Record<string, unknown> } = {}) {
  const bucket = memoryBucket();
  const hook: { before?: (op: string, key: string) => Promise<void> | void; after?: (op: string, key: string) => Promise<void> | void } = {};
  const call = async <T>(op: string, key: string, run: () => Promise<T>): Promise<T> => {
    await hook.before?.(op, key);
    const r = await run();
    await hook.after?.(op, key);
    return r;
  };
  const r2 = {
    head: (k: string) => call("head", k, () => bucket.head(k)),
    get: (k: string) => call("get", k, () => bucket.get(k)),
    put: (k: string, b: Uint8Array, p: never) => call("put", k, () => bucket.put(k, b, p)),
    list: (l: { prefix?: string }) => call("list", l.prefix ?? "", () => bucket.list(l)),
    delete: (k: string) => call("delete", k, () => bucket.delete(k)),
  };
  const ember = emberTest({ schema: defineSchema({ tables: {} }), modules, app: defineApp().use(audit, { config: { retainDays: 1, ...o.config } }), env: { EMBER_FILES: r2 } });
  const write = (shard: string, table: string, ...values: string[]) => ember.mutation(unsafeRef<"mutation">("t:write"), { table, values }, { shard });
  const purge = (shard: string, archives = false, mode: "redact" | "delete" = "redact", table = "mail") => ember.action(unsafeRef<"action">("t:purge"), { table, mode, archives }, { shard });
  const archive = (shard: string) => (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action("@audit/lib:archive", {}, shard) as Promise<Run>;
  /** The run, then the ones it scheduled. */
  const archiveAll = async (shard: string) => {
    const r = await archive(shard);
    await ember.finishScheduled();
    return r;
  };
  const stats = (shard: string) => ember.query(unsafeRef<"query">("@audit/dashboard:stats"), {}, { shard }) as Promise<Stats>;
  const inShard = async (shard: string) => ((await ember.query(unsafeRef<"query">("@audit/lib:list"), { paginationOpts: { numItems: 1000, cursor: null } }, { shard })) as { page: AuditEntry[] }).page.map((r) => r.docId).sort();
  const inR2 = async () => {
    const out: AuditEntry[] = [];
    for (const x of bucket.objects.values()) out.push(...((await gunzipNdjson(x.body)) as AuditEntry[]));
    return out;
  };
  const docs = async () => (await inR2()).map((r) => r.docId).sort();
  /** Whether a title of `mail` stands in clear in R2. */
  const leaked = async () => (await inR2()).some((r) => r.table === "mail" && r.diff?.title?.to !== REDACTED);
  const batches = async (shard: string) => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 100, cursor: null } }, { shard })) as { page: Array<{ _id: string; state: string; count: number }> }).page;
  return { ember, bucket, hook, batches, write, purge, archive, archiveAll, stats, inShard, inR2, docs, leaked };
}
/** The scrub as the CLI runs it over the shards it knows of. */
const scrub = async (w: ReturnType<typeof setup>, mode: "redact" | "delete" = "redact") => {
  await w.purge("org:a", false, mode);
  await w.purge("global:main", true, mode);
};
vi.spyOn(console, "warn").mockImplementation(() => {});

describe("a shard left out of the scrub", () => {
  for (const mode of ["redact", "delete"] as const) {
    test(`writes no plaintext of the table to R2, archives its other tables, and all of it once it is purged (${mode})`, async () => {
      const w = setup();
      await w.write("org:a", "mail", "a-1");
      await w.write("org:lost", "mail", "lost-0");
      await w.ember.advance(2 * DAY);
      await w.archiveAll("org:a");
      await w.archiveAll("org:lost");
      await w.write("org:a", "mail", "a-2");
      await w.write("org:lost", "mail", "lost-1", "lost-2");
      await w.write("org:lost", "other", "kept-1");
      expect(await w.leaked()).toBe(true);
      await scrub(w, mode);
      expect(await w.leaked()).toBe(false);
      await w.ember.advance(2 * DAY);

      expect(await w.archiveAll("org:lost")).toMatchObject({ archived: 1, held: 2, more: false });
      expect(await w.leaked()).toBe(false);
      expect(await w.docs()).toContain("kept-1");
      // Not lost, and counted.
      expect(await w.inShard("org:lost")).toEqual(["lost-1", "lost-2"]);
      expect(await w.stats("org:lost")).toMatchObject({ held: 2, heldTables: "mail", pending: null });
      // A shard that was purged is as before.
      expect(await w.archiveAll("org:a")).toMatchObject(mode === "redact" ? { archived: 1, deleted: 1 } : { archived: 0 });
      expect(await w.stats("org:a")).toMatchObject({ held: 0, heldTables: null });

      await w.purge("org:lost", false, mode);
      await w.archiveAll("org:lost");
      expect(await w.leaked()).toBe(false);
      expect(await w.inShard("org:lost")).toEqual([]);
      expect(await w.docs()).toEqual(mode === "redact" ? ["a-1", "a-2", "kept-1", "lost-0", "lost-1", "lost-2"] : ["kept-1"]);
      expect(await w.stats("org:lost")).toMatchObject({ held: 0, heldTables: null });
    });
  }

  test("rows held back stop no later row, however many: also with one `at` for all, and each row lands once", async () => {
    const w = setup({ config: { batchSize: 3 } });
    await w.write("org:lost", "mail", ...Array.from({ length: 8 }, (_, i) => `m${i}`));
    await w.write("org:lost", "other", "o1", "o2", "o3", "o4");
    await w.write("org:lost", "mail", "m8", "m9");
    await w.write("org:lost", "other", "o5");
    await scrub(w);
    await w.ember.advance(2 * DAY);
    await w.archiveAll("org:lost");
    expect(await w.docs()).toEqual(["o1", "o2", "o3", "o4", "o5"]);
    expect(await w.stats("org:lost")).toMatchObject({ rows: 10, held: 10, pending: null });
    // A batch that was held back whole left no archive, neither in the list nor in the dashboard's.
    const listed = (await w.ember.action(unsafeRef<"action">("@audit/lib:archives"), {})) as { objects: Array<{ count: number }> };
    expect(listed.objects.reduce((n, x) => n + x.count, 0)).toBe(5);
    expect(listed.objects.every((x) => x.count > 0)).toBe(true);
    expect((await w.batches("org:lost")).map((x) => x.state)).toEqual(listed.objects.map(() => "archived"));
    // Nothing is left to look at: the next run claims no batch and reads nothing of R2.
    w.bucket.reads.length = 0;
    expect(await w.archiveAll("org:lost")).toMatchObject({ key: null, more: false });
    expect(w.bucket.reads).toEqual([]);
    // What comes later goes on.
    await w.write("org:lost", "other", "o6");
    await w.ember.advance(2 * DAY);
    await w.archiveAll("org:lost");
    expect(await w.docs()).toContain("o6");
    await w.purge("org:lost");
    await w.archiveAll("org:lost");
    expect(await w.docs()).toEqual([...Array.from({ length: 10 }, (_, i) => `m${i}`), "o1", "o2", "o3", "o4", "o5", "o6"].sort());
    expect(await w.leaked()).toBe(false);
    expect(await w.inShard("org:lost")).toEqual([]);
  });

  test("a `delete` without `fields` takes every row out: every row recorded up to it is held, and none recorded after", async () => {
    const w = setup();
    const args = { table: "mail", mode: "delete" };
    const redactTable = (shard: string) => w.ember.mutation(unsafeRef<"mutation">("@audit/lib:redactTable"), args, { shard });
    await w.write("org:lost", "mail", "lost-1");
    await w.write("org:lost", "other", "kept-1");
    await redactTable("org:a");
    await w.ember.action(unsafeRef<"action">("@audit/lib:scrubArchives"), args);
    await w.ember.advance(1);
    await w.write("org:lost", "mail", "after-1");
    await w.ember.advance(2 * DAY);
    expect(await w.archiveAll("org:lost")).toMatchObject({ archived: 2, held: 1 });
    expect(await w.docs()).toEqual(["after-1", "kept-1"]);
    expect(await w.inShard("org:lost")).toEqual(["lost-1"]);
    // A purge that leaves the row leaves it held; the same purge as the scrub's takes it out.
    await w.purge("org:lost");
    await w.archiveAll("org:lost");
    expect(await w.inShard("org:lost")).toEqual(["lost-1"]);
    await redactTable("org:lost");
    expect(await w.stats("org:lost")).toMatchObject({ rows: 0, held: 0 });
  });

  test("the run says which rows wait and for what", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "m1");
    await scrub(w);
    await w.ember.advance(2 * DAY);
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    await w.archiveAll("org:lost");
    expect(warn.mock.calls.flat()).toEqual(["audit: org:lost holds back 1 old row(s) of mail (title): the archives were scrubbed of that. They stay in its log until this shard gets the same purge of mail (mode and fields), also if it was purged before"]);
  });

  test("only what the scrub took out is held: not a row without it, nor one recorded after (a shard made later, a table decrypted since)", async () => {
    const w = setup();
    await w.ember.mutation(unsafeRef<"mutation">("@audit/lib:record"), { table: "mail", docId: "clean", op: "insert", diff: { title: { to: REDACTED }, folder: { to: "inbox" } } }, { shard: "org:new" });
    await scrub(w);
    await w.ember.advance(MARK_REACH_MS + 1);
    await w.write("org:new", "mail", "later");
    await w.ember.advance(2 * DAY);
    expect((await w.archiveAll("org:new")).held).toBeUndefined();
    expect(await w.docs()).toEqual(["clean", "later"]);
  });
});

/** Runs `side` once for each of its calls to R2 (before it and after it), with `other` run there; `check` after each. */
async function crossings(side: (w: ReturnType<typeof setup>) => Promise<unknown>, other: (w: ReturnType<typeof setup>) => Promise<unknown>, check: (w: ReturnType<typeof setup>, at: string) => Promise<void>, die = false) {
  const seen: string[] = [];
  for (const when of ["before", "after"] as const) {
    for (let n = 0; ; n++) {
      const w = setup();
      await w.write("org:lost", "mail", "lost-1");
      await w.write("org:lost", "other", "kept-1");
      await w.ember.advance(2 * DAY);
      let i = 0;
      let at = "";
      w.hook[when] = async (op, key) => {
        if (i++ !== n) return;
        at = `${when} ${op} ${key.startsWith("audit/") ? "archive" : "marks"}`;
        delete w.hook[when];
        await other(w);
        if (die) throw new Error("died here");
      };
      await side(w).catch((e: Error) => {
        if (!die || !/died here/.test(e.message)) throw e;
      });
      if (!at) break;
      seen.push(at);
      await check(w, at);
    }
  }
  return seen;
}

describe("the archiver of a shard left out crosses the scrub", () => {
  const settled = async (w: ReturnType<typeof setup>, at: string) => {
    await w.archiveAll("org:lost");
    expect(await w.leaked(), at).toBe(false);
    // Nothing is lost: the row of the table is held in the shard, or was archived before the scrub, which redacted it.
    const [there, here] = [await w.docs(), await w.inShard("org:lost")];
    expect([...new Set([...there, ...here])].sort(), at).toEqual(["kept-1", "lost-1"]);
    expect(there.filter((x) => x === "kept-1"), at).toHaveLength(1);
    expect(await w.stats("org:lost"), at).toMatchObject({ pending: null });
    await w.purge("org:lost");
    await w.archiveAll("org:lost");
    expect(await w.leaked(), at).toBe(false);
    expect(await w.inShard("org:lost"), at).toEqual([]);
    expect(await w.docs(), at).toEqual(["kept-1", "lost-1"]);
  };

  test("the whole scrub at each call of the archiver", async () => {
    const seen = await crossings((w) => w.archive("org:lost"), scrub, async (w, at) => {
      // Already when that run ends, not only after the next.
      expect(await w.leaked(), at).toBe(false);
      await settled(w, at);
    });
    expect(seen).toEqual(["before get marks", "before put archive", "before head marks", "after get marks", "after put archive", "after head marks"]);
  });

  test("the whole archive run at each call of the scrub", async () => {
    const seen = await crossings(scrub, (w) => w.archive("org:lost"), async (w, at) => {
      expect(await w.leaked(), at).toBe(false);
      await settled(w, at);
    });
    expect(seen).toEqual(expect.arrayContaining(["before put marks", "after put marks", "before list archive", "after list archive"]));
  });

  test("an archiver that dies at any of its calls, the scrub run just before: the next run of the shard leaves no plaintext", async () => {
    expect(await crossings((w) => w.archive("org:lost"), scrub, settled, true)).toHaveLength(6);
  });

  test("the scrub goes by before the write, and the archiver dies right after it: the next run writes that archive again", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "lost-1");
    await w.write("org:lost", "other", "kept-1");
    await w.ember.advance(2 * DAY);
    w.hook.before = async (op, key) => {
      if (op !== "put" || !key.startsWith("audit/")) return;
      delete w.hook.before;
      await scrub(w);
      w.hook.after = () => {
        delete w.hook.after;
        throw new Error("died here");
      };
    };
    await expect(w.archive("org:lost")).rejects.toThrow("died here");
    expect(await w.leaked()).toBe(true); // what a death right there leaves, until the job runs again
    await settled(w, "resumed");
  });

  test("two runs of one batch: a row that the second held, before it died, is not archived twice by the first", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "lost-1");
    await w.write("org:lost", "other", "kept-1");
    await w.ember.advance(2 * DAY);
    w.hook.after = async (op) => {
      if (op !== "head") return;
      // The first run wrote its archive and found no mark. Now the scrub, and a second run up to its own write.
      delete w.hook.after;
      await scrub(w);
      w.hook.before = (o, key) => {
        if (o !== "put" || !key.startsWith("audit/")) return;
        delete w.hook.before;
        throw new Error("died here");
      };
      await expect(w.archive("org:lost")).rejects.toThrow("died here");
    };
    await w.archive("org:lost");
    await settled(w, "two runs");
  });

  test("a scrub that dies at any of its calls: from its mark on no plaintext is written, and the scrub run again finishes", async () => {
    await crossings(
      scrub,
      async () => {},
      async (w, at) => {
        const marked = w.bucket.marks.size > 0;
        await w.archiveAll("org:lost");
        expect(await w.leaked(), at).toBe(!marked);
        await scrub(w);
        await settled(w, at);
      },
      true,
    );
  });

  test("the shard's own purge at each call of its archiver: no row that is clean now is left behind the archive's position", async () => {
    await crossings(
      async (w) => {
        const hook = { ...w.hook };
        delete w.hook.before;
        delete w.hook.after;
        await scrub(w);
        Object.assign(w.hook, hook);
        return w.archive("org:lost");
      },
      (w) => w.purge("org:lost"),
      async (w, at) => {
        await w.archiveAll("org:lost");
        expect(await w.leaked(), at).toBe(false);
        expect(await w.inShard("org:lost"), at).toEqual([]);
        expect(await w.docs(), at).toEqual(["kept-1", "lost-1"]);
      },
    );
  });
});

describe("the archive's position", () => {
  test("a purge while a later batch waits: the rows it cleaned, older than that batch, are archived, not passed over", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "m1", "m2");
    await scrub(w);
    await w.ember.advance(2 * DAY);
    await w.archiveAll("org:lost");
    expect(await w.stats("org:lost")).toMatchObject({ held: 2, heldTables: "mail" });
    await w.write("org:lost", "post", "p1", "p2", "p3");
    await w.purge("global:main", true, "redact", "post");
    await w.ember.advance(2 * DAY);
    // The batch of `post` is named, and its run dies.
    w.hook.before = () => {
      delete w.hook.before;
      throw new Error("died here");
    };
    await expect(w.archive("org:lost")).rejects.toThrow("died here");
    await w.purge("org:lost");
    await w.archiveAll("org:lost");
    expect(await w.docs()).toEqual(["m1", "m2"]);
    expect(await w.stats("org:lost")).toMatchObject({ held: 3, heldTables: "post", pending: null });
    expect(await w.leaked()).toBe(false);
  });

  test("clean rows behind the position (a release without `held` purged them) are archived after the next purge, though it finds nothing to change", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "m1");
    await w.purge("org:lost");
    await w.ember.advance(2 * DAY);
    w.hook.before = () => {
      delete w.hook.before;
      throw new Error("died here");
    };
    await expect(w.archive("org:lost")).rejects.toThrow("died here");
    // As that release leaves it: the row holds nothing in clear, and the position is after it.
    const [batch] = await w.batches("org:lost");
    const { page } = (await w.ember.query(unsafeRef<"query">("@audit/lib:list"), { paginationOpts: { numItems: 9, cursor: null } }, { shard: "org:lost" })) as { page: AuditEntry[] };
    expect(await w.ember.mutation(unsafeRef<"mutation">("@audit/lib:hold"), { id: batch!._id, ids: page.map((r) => r._id), gen: 1 }, { shard: "org:lost" })).toBe(true);
    await w.archiveAll("org:lost");
    expect(await w.stats("org:lost")).toMatchObject({ rows: 1, held: 1, pending: null });
    await w.purge("org:lost");
    await w.archiveAll("org:lost");
    expect(await w.docs()).toEqual(["m1"]);
    expect(await w.stats("org:lost")).toMatchObject({ rows: 0, held: 0 });
  });

  test("rows read before a purge of their shard are not held: they may be clean", async () => {
    const w = setup();
    await w.write("org:lost", "mail", "m1");
    await w.ember.advance(2 * DAY);
    w.hook.before = () => {
      delete w.hook.before;
      throw new Error("died here");
    };
    await expect(w.archive("org:lost")).rejects.toThrow("died here");
    const [batch] = await w.batches("org:lost");
    const hold = (gen: number) => w.ember.mutation(unsafeRef<"mutation">("@audit/lib:hold"), { id: batch!._id, ids: [], gen }, { shard: "org:lost" });
    expect(batch).toMatchObject({ state: "pending" });
    expect(await hold(0)).toBe(true);
    await w.ember.mutation(unsafeRef<"mutation">("@audit/lib:redactTable"), { table: "mail", mode: "redact", fields: ["title"] }, { shard: "org:lost" });
    expect(await hold(0)).toBe(false);
    expect(await hold(1)).toBe(true);
  });
});

describe("the marks", () => {
  test("unreadable before or after the write: no plaintext stays in R2, no row leaves the shard, and the next run archives", async () => {
    for (const op of ["get", "head"]) {
      const w = setup();
      await w.write("org:x", "mail", "x-1");
      await w.write("org:x", "other", "x-2");
      await w.ember.advance(2 * DAY);
      w.hook.before = (o, key) => {
        if (o === op && !key.startsWith("audit/")) throw new Error("R2 is away");
      };
      await expect(w.archive("org:x"), op).rejects.toThrow("R2 is away");
      expect(await w.docs(), op).toEqual([]);
      expect(await w.inShard("org:x"), op).toEqual(["x-1", "x-2"]);
      delete w.hook.before;
      await w.archiveAll("org:x");
      expect(await w.docs(), op).toEqual(["x-1", "x-2"]);
    }
  });

  test("an object that this version did not write: nothing is archived, and no scrub begins", async () => {
    for (const body of ["{", "null", '{"v":2,"tables":{}}', '{"v":1,"tables":{"mail":{"at":"now","fields":{}}}}', '{"v":1,"tables":{"mail":null}}', '{"v":1,"tables":{"mail":{"at":1,"fields":{},"rows":"now"}}}']) {
      const w = setup();
      await w.write("org:x", "mail", "x-1");
      await w.ember.advance(2 * DAY);
      await w.bucket.put("audit-scrubbed/audit/audit.json", body);
      await expect(w.archive("org:x"), body).rejects.toThrow(/audit-scrubbed\/audit\/audit\.json .* is not readable by this version/);
      await expect(w.purge("org:x", true), body).rejects.toThrow(/not readable by this version/);
      expect(w.bucket.objects.size, body).toBe(0);
    }
  });

  test("scrubs of two tables at once keep both; a later one moves only the fields it names", async () => {
    const b = memoryBucket();
    await Promise.all([writeMark(b, "k", "mail", "redact", new Set(["title"]), 10), writeMark(b, "k", "__proto__", "delete", new Set(["body"]), 20)]);
    await writeMark(b, "k", "mail", "delete", new Set(), 25);
    await writeMark(b, "k", "mail", "redact", new Set(["body"]), 30);
    const { tables } = await readMarks(b, "k");
    expect(Object.entries(tables).sort()).toEqual([["__proto__", { at: 20, fields: { body: 20 } }], ["mail", { at: 30, fields: { title: 10, body: 30 }, rows: 25 }]]);
  });

  test("an install that never scrubbed: two reads of one object for each batch, whatever its tables, and no other call", async () => {
    const w = setup();
    for (const table of ["a", "b", "c"]) await w.write("org:x", table, table);
    await w.ember.advance(2 * DAY);
    w.bucket.reads.length = 0;
    await w.archive("org:x");
    expect(w.bucket.reads).toEqual(["get audit-scrubbed/audit/audit.json", "head audit-scrubbed/audit/audit.json"]);
    expect(w.bucket.puts).toBe(1);
    expect(encodeJson([...w.bucket.objects.values()][0]!.customMetadata)).not.toContain("marks");
  });
});
