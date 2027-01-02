// The host supplies fetch only. The bundled SDK constructs the POST and
// classifies the actual private Worker's response after the owner turn.
import { Isolate, type Program } from "./isolate.ts";
import type { RangeRuntime } from "./ranges.ts";
import type { Disk } from "./storage.ts";
import type { World } from "./world.ts";

type Worker = ReturnType<ReturnType<RangeRuntime["groupRpc"]>["worker"]>;

export async function checkRangeClient(world: World, program: Program, worker: Worker, disk: Disk,
  shard: string, id: string, other: string) {
  const isolate = new Isolate(world, "range client", program, world.random("range HTTP client"));
  const { EmberClient, mutateOverHttp, unsafeRef } = isolate.exports as typeof import("./entry-client.ts");
  let posts = 0, drop = false, lost = false;
  const page = "https://page.test";
  const reads: string[] = [];
  let readable = true;
  const before = worker.metrics().mutation;
  const value = () => disk.exec("SELECT n FROM items WHERE _id = ?", id).one().n;
  const tables = disk.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*'").toArray();
  const retained = () => tables.reduce((sum, { name }) => {
    if (typeof name !== "string" || !/^_ember_range_results_[0-9]+$/.test(name)) throw new Error("invalid outcome table");
    return sum + Number(disk.exec("SELECT count(*) AS n FROM " + name).one().n);
  }, 0);
  const original = retained();
  const client = new EmberClient({
    url: "https://app.test", auth: () => "writer", defaultShard: shard, WebSocket: null, connectivity: null,
    async fetch(url, init) {
      const request = new Request(url, init);
      request.headers.set("origin", page);
      const path = new URL(request.url).pathname;
      const write = path === "/api/mutation";
      if (write) posts++;
      const reply = await worker.fetch(request, {}, {
        waitUntil() { throw new Error("unexpected client background work"); },
      });
      readable &&= reply.headers.get("access-control-allow-origin") === page &&
        !reply.headers.has("access-control-allow-credentials") && reply.headers.get("vary") === "Origin";
      if (!write) {
        reads.push(path + " " + reply.status);
        return reply;
      }
      const changed = disk.dirty;
      disk.flush();
      if (drop && changed && reply.ok) {
        lost = true;
        throw new Error("lost committed range response");
      }
      return reply;
    },
  });
  const touch = (mode: string) => mutateOverHttp(client, unsafeRef<"mutation">("items:touch"), { id, other, mode });
  const failure = async (mode: string) => {
    try { await touch(mode); } catch (error) {
      return error as { code: string; kind: string; outcome: string; data?: { operation?: string } | bigint };
    }
    throw new Error("unexpected range client success for " + mode);
  };
  try {
    if (value() !== null || tables.length !== 2 || original !== 1) throw new Error("expected only the earlier reattachment");
    for (const mode of ["nonlocal id", "scan", "sql", "app"]) {
      const e = await failure(mode);
      const code = mode === "sql" ? "SplitSql" : "RangeCoordinatorRequired";
      const data = mode === "app" ? e.kind === "app" && e.data === 1n
        : e.kind === "system" && typeof e.data === "object" && e.data?.operation === (mode === "sql" ? "ctx.db.sql" : mode);
      if (value() !== null || retained() !== original || e.code !== code || !data || e.outcome !== "rejected")
        throw new Error("wrong range client rollback for " + mode + ": " + e.outcome);
    }
    if (await touch("commit") !== 1 || value() !== 1) throw new Error("wrong range client commit");
    drop = true;
    const e = await failure("commit");
    if (!lost || e.code !== "network_error" || e.outcome !== "unknown" || value() !== 2 || retained() !== original + 2)
      throw new Error("wrong range client outcome after loss");
    const after = worker.metrics().mutation;
    if (posts !== 6 || after.calls - before.calls !== 6 || after.ownerCalls - before.ownerCalls !== 6 ||
        after.refreshes !== before.refreshes || after.loads !== before.loads || after.hits - before.hits !== 2)
      throw new Error("wrong range client traffic");
    // Two concurrent reads first discover that batching is unavailable.
    // On the next pair the SDK must go straight to the same two point queries.
    const start = worker.metrics().query;
    const parent = disk.exec("SELECT root FROM items WHERE _id = ?", id).one().root;
    for (let round = 1; round <= 2; round++) {
      const [count, root] = await Promise.all([
        client.query(unsafeRef<"query">("items:count"), { id }),
        client.query(unsafeRef<"query">("items:parent"), { id, skip: false }),
      ]);
      if (!readable) throw new Error("unreadable range client response");
      if (count !== 2 || root !== parent || disk.dirty || value() !== count || retained() !== original + 2)
        throw new Error("wrong range client read after loss");
      if (reads.join(",") !== "/api/query/batch 404" + ",/api/query 200".repeat(2 * round))
        throw new Error("wrong range client batch fallback: " + reads.join(","));
    }
    const end = worker.metrics();
    if (end.query.calls - start.calls !== 4 || end.query.ownerCalls - start.ownerCalls !== 4 ||
        end.query.hits - start.hits !== 4 || end.query.loads !== start.loads || end.query.refreshes !== start.refreshes ||
        end.mutation.calls !== after.calls || posts !== 6) throw new Error("wrong range client read traffic");
    world.count("range HTTP client");
  } finally {
    client.close();
    isolate.dead = true;
  }
}
