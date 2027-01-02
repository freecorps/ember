// Local transport only. The Worker has its own fixed deployment. Only the
// fixture can prepare a bucket, and recovery can never request preparation.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CatalogReply, CatalogScope, CreationJournal } from "@freecorps/ember-server";
import * as esbuild from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { WORKER_BUILD_OPTIONS } from "../src/build.ts";

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function localBucket(first: CatalogScope, fleet: readonly CatalogScope[] = [first]) {
  const contents = `
import { DurableObject } from "cloudflare:workers";
import { DIR_PROTOCOL, bucketOf } from "@freecorps/ember-server";
import { DirBucket } from "../runtime/src/directory.ts";
import { prepareCatalog, readCatalogPreparation, enableCatalog, catalogPermit } from "../runtime/src/range-enrollment.ts";
import { RangePublications } from "../runtime/src/range-owner.ts";
import { inspectRangeCatalog } from "../runtime/src/range-inventory.ts";
const fleet = new Map(${JSON.stringify(fleet.map(pin => [String(pin.bucket), pin]))});
export class Bucket extends DurableObject {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const { storage, ...deployment } = fleet.get(this.ctx.id.name);
    const { layout, n, incarnation, bucket: b } = deployment;
    const record = { layout, n, incarnation };
    const c = new DirBucket(this.ctx.storage, { kind: "bucket", b }, path !== "/setup",
      async () => ({ ok: true, adopted: true, p: DIR_PROTOCOL, record, state: "open", dirDoId: "root" }), [deployment]);
    if (path === "/setup") {
      let i = 0;
      while (bucketOf("team:" + i, n) !== b) i++;
      if (!(await c.register({ ...record, b, p: DIR_PROTOCOL, shard: "team:" + i })).ok)
        throw new Error("Bucket adoption failed");
      prepareCatalog(c, deployment, () => storage);
      return Response.json(null);
    }
    if (path === "/inventory") {
      const { pin, after } = await request.json();
      return Response.json(c.rangeInventory(pin, after));
    }
    if (path === "/claim") {
      const { plan, shard, schema, id } = await request.json();
      const key = { plan, shard, schema, id };
      const scope = { ...deployment, storage };
      const claim = await c.claimRange(0, { ...key, phase: "claim", copy: null }, { ...key, scope, pristine: true });
      if (!claim.ok) throw new Error("Claim failed");
      return Response.json(null);
    }
    if (path === "/prepared") {
      const scope = readCatalogPreparation(c, deployment);
      return Response.json(scope && { kind: "prepared", scope });
    }
    if (path === "/enable") {
      if (!enableCatalog(c, deployment, await request.json())) return Response.json(null);
    } else if (path !== "/permit") throw new Error("Unexpected request");
    const scope = c.db.transaction(() => catalogPermit(c, deployment));
    return Response.json(scope && { kind: "enabled", scope });
  }
}
export default { async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/inspect") return env.CATALOG.getByName(url.searchParams.get("b")).fetch(request);
  const { publication, pins, root, occupied } = await request.json();
  const { layout, n, incarnation } = fleet.values().next().value;
  const publications = new RangePublications(publication.schema, publication);
  const result = await inspectRangeCatalog(publications, pins, async (pin, after) => {
    const response = await env.CATALOG.getByName(String(pin.bucket)).fetch("http://local/inventory", {
      method: "POST", body: JSON.stringify({ pin, after }),
    });
    if (!response.ok) throw new Error("Inventory failed");
    return response.json();
  }, { id: root, read: async kind => ({ id: "root", kind, record: { layout, n, incarnation }, buckets: occupied }) });
  return Response.json(result);
} };
`;
  const out = await esbuild.build({ ...WORKER_BUILD_OPTIONS, absWorkingDir: cliDir, write: false,
    stdin: { contents, resolveDir: cliDir, loader: "js", sourcefile: "entry.js" } });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: join(cliDir, "index.js"), contents: out.outputFiles[0]!.text }],
    compatibilityDate: "2025-06-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { CATALOG: { className: "Bucket", useSQLite: true } },
  }));
  async function send<T>(path: string, b: number, body?: unknown) {
    const response = await mf.dispatchFetch("http://local/" + path + "?b=" + b, { method: "POST", body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.text());
    return response.json() as Promise<T>;
  }
  function at(b: number) {
    return {
      setup: () => send("setup", b),
      permit: () => send<CatalogReply | null>("permit", b),
      prepared: () => send<CatalogReply | null>("prepared", b),
      enable: (target: CatalogScope) => send<CatalogReply | null>("enable", b, target),
      claim: (publication: CreationJournal) => send("claim", b, publication),
    };
  }
  return {
    ...at(first.bucket), at, dispose: () => mf.dispose(),
    inspect: (publication: CreationJournal, pins: readonly CatalogScope[], root: string, occupied: number[]) =>
      send("inspect", first.bucket, { publication, pins, root, occupied }),
  };
}
