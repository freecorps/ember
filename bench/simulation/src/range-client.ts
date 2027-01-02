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
      posts++;
      const reply = await worker.fetchMutation(new Request(url, init), {}, {
        waitUntil() { throw new Error("unexpected client background work"); },
      });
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
    world.count("range HTTP client");
  } finally {
    client.close();
    isolate.dead = true;
  }
}
