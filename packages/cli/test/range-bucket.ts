// Local transport only. The Worker has its own fixed deployment. Only the
// fixture can prepare a bucket, and recovery can never request preparation.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CatalogReply, CatalogScope } from "@freecorps/ember-server";
import * as esbuild from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { WORKER_BUILD_OPTIONS } from "../src/build.ts";

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function localBucket({ storage, ...deployment }: CatalogScope) {
  const contents = `
import { DurableObject } from "cloudflare:workers";
import { DIR_PROTOCOL, bucketOf } from "@freecorps/ember-server";
import { DirBucket } from "../runtime/src/directory.ts";
import { prepareCatalog, readCatalogPreparation, enableCatalog, catalogPermit } from "../runtime/src/range-enrollment.ts";
const deployment = ${JSON.stringify(deployment)};
const { layout, n, incarnation, bucket: b } = deployment;
const record = { layout, n, incarnation };
export class Bucket extends DurableObject {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const c = new DirBucket(this.ctx.storage, { kind: "bucket", b }, path !== "/setup",
      async () => ({ ok: true, adopted: true, p: DIR_PROTOCOL, record, state: "open", dirDoId: "root" }), [deployment]);
    if (path === "/setup") {
      let i = 0;
      while (bucketOf("team:" + i, n) !== b) i++;
      if (!(await c.register({ ...record, b, p: DIR_PROTOCOL, shard: "team:" + i })).ok)
        throw new Error("Bucket adoption failed");
      prepareCatalog(c, deployment, () => ${JSON.stringify(storage)});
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
export default { fetch(request, env) { return env.CATALOG.getByName("first").fetch(request); } };
`;
  const out = await esbuild.build({ ...WORKER_BUILD_OPTIONS, absWorkingDir: cliDir, write: false,
    stdin: { contents, resolveDir: cliDir, loader: "js", sourcefile: "entry.js" } });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: join(cliDir, "index.js"), contents: out.outputFiles[0]!.text }],
    compatibilityDate: "2025-06-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { CATALOG: { className: "Bucket", useSQLite: true } },
  }));
  async function send(path: string, target?: CatalogScope) {
    const response = await mf.dispatchFetch("http://local/" + path, { method: "POST", body: JSON.stringify(target) });
    if (!response.ok) throw new Error(await response.text());
    return response.json() as Promise<CatalogReply | null>;
  }
  return {
    setup: () => send("setup"), permit: () => send("permit"), dispose: () => mf.dispose(),
    prepared: () => send("prepared"), enable: (target: CatalogScope) => send("enable", target),
  };
}
