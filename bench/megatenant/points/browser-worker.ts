// Loopback test only. The page gets the SDK and one native note id per owner.
// Only the test runner uses the setup and audit paths.
import { makeIdMicros, seededRandom, type GenericId } from "@freecorps/ember-server";
import { groupToken } from "../../../packages/server/src/groups.ts";
import { rangeDirectoryName, rangeOwnerName } from "../../../packages/runtime/src/ranges.ts";
import { browserInstallation, PointOwner } from "./worker.ts";
export { PointOwner };

type Env = { POINTS: DurableObjectNamespace<PointOwner>; PAGE: string };
const shard = "org:a", width = 65536 / 4;
const entries = Array.from({ length: 4 }, (_, i) => ({
  lo: i * width, hi: (i + 1) * width, owner: i + 1, epoch: 1,
}));
const random = seededRandom(225);
const candidates = Array.from({ length: 64 }, (_, i) =>
  makeIdMicros("note", 1_800_000_000_000_000 - i, random) as GenericId<"notes">);
const ids = entries.map(({ lo, hi }) => {
  const id = candidates.find(id => lo <= groupToken(id) && groupToken(id) < hi);
  if (!id) throw new Error("No note for range");
  return id;
});

function open(env: Env) {
  const runtime = {
    get SHARD(): never { throw new Error("Unexpected ordinary shard access"); },
  };
  const rpc = browserInstallation(entries, env.PAGE).boundWorker(runtime, env.POINTS);
  const stub = (name: string) => env.POINTS.get(env.POINTS.idFromName(name));
  const directory = () => stub(rangeDirectoryName(shard));
  const ownerOf = (owner: number) => stub(rangeOwnerName({ shard, generation: 1, owner }));
  const traffic: { origin: string | null; method: string; path: string; status: number }[] = [];
  return {
    async setup() {
      for (const [i, entry] of entries.entries())
        await ownerOf(entry.owner).setup([ids[i]!], entry, true, entries);
      await directory().publish(entries, 1, true);
      return Response.json(ids);
    },
    async audit() {
      const owners = await Promise.all(entries.map(({ owner }, i) => ownerOf(owner).audit([ids[i]!])));
      return Response.json({ owners, traffic, metrics: rpc.metrics(), loads: await directory().directoryReads() });
    },
    async serve(request: Request, ctx: ExecutionContext) {
      const reply = await rpc.fetch(request, runtime, ctx);
      traffic.push({ origin: request.headers.get("origin"), method: request.method,
        path: new URL(request.url).pathname, status: reply.status });
      return reply;
    },
  };
}

let run: ReturnType<typeof open> | undefined;
export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/setup" && !run) {
      run = open(env);
      return run.setup();
    }
    if (!run) throw new Error("Missing browser fixture");
    return path === "/audit" ? run.audit() : run.serve(request, ctx);
  },
} satisfies ExportedHandler<Env>;
