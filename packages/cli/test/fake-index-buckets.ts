// The Worker's index buckets for the CLI's tests: `POST /api/_ember/directory/buckets` (runtime index-admin.ts) over the
// engine's own `GidxBucket`, each bucket in a SQLite of its own.
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { GIDX_BUCKET_DDL, GidxBucket } from "@freecorps/ember-server";

export function fakeIndexBuckets(n: number) {
  const all = new Map<number, { driver: ReturnType<typeof createNodeSqliteDriver>; bucket: GidxBucket }>();
  const bucket = (b: number): GidxBucket => {
    let x = all.get(b);
    if (!x) {
      const driver = createNodeSqliteDriver();
      for (const ddl of GIDX_BUCKET_DDL) driver.exec(ddl);
      all.set(b, (x = { driver, bucket: new GidxBucket(driver) }));
    }
    return x.bucket;
  };
  const w = {
    bucket,
    /** Every call, and what runs before one is applied. */
    calls: [] as Array<Record<string, any>>, before: null as null | ((body: Record<string, any>) => void),
    /** Buckets that do not answer, and how many more calls fail as a whole. */
    dead: new Set<number>(), down: 0,
    /** Whether the buckets' alarm runs, a turn each time somebody looks. */
    sweeps: true,
    /** The buckets in which `index` is ready for `build`. */
    ready: (index: string, build: number) => [...all.values()].filter((x) => x.driver.exec("SELECT 1 FROM _ember_gidx_indexes WHERE index_id = ? AND ready = ?", index, build).rows.length).length,
    /** The bucket is emptied (its Durable Object was reset). */
    lose: (b: number) => void all.delete(b),
    answer(body: Record<string, any>, o: { check?: string | null; indexes?: Array<{ id: string; name: string }> } = {}): Response {
      w.calls.push(body);
      w.before?.(body);
      if (w.down > 0) return w.down--, Response.json({ ok: false, error: { code: "Unavailable", message: "busy" } }, { status: 503 });
      const { from = 0, limit, ops } = body;
      const end = Math.min(n, from + limit);
      const check = o.check === undefined ? "check" : o.check;
      if (check === null && ops.some((x: { op: string }) => x.op === "announce" || x.op === "ready")) return Response.json({ ok: false, error: { code: "no_directory_secret", message: "EMBER_DIRECTORY_SECRET is not set" } }, { status: 409 });
      const answer = (b: number) => {
        if (w.dead.has(b)) return { b, error: `index bucket ${b}: no answer` };
        const x = bucket(b);
        if (!ops.length && w.sweeps) x.work(1_000);
        const run = (op: any) => op.op === "announce" ? x.announce(op.index, op.build, check!, op.since) : op.op === "ready" ? x.ready(op.index, op.build, op.incs[b - from], check!) : op.op === "inspect" ? x.inspect(op.index) : op.op === "known" ? x.known(op.shard) : op.op === "forget" ? x.forget(op.shard) : op.op === "remove" ? x.remove(op.index, op.upTo) : x.withdraw(op.index, op.upTo);
        return { b, answers: ops.map(run), busy: x.erasing() };
      };
      return Response.json({ ok: true, n, incarnation: "i1", check, indexes: o.indexes ?? [], buckets: Array.from({ length: end - from }, (_, i) => answer(from + i)), next: end < n ? end : null });
    },
  };
  return w;
}
