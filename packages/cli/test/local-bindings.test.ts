// The bindings that installed components ask for, as `ember dev` gives them to the Worker (`componentLocal` in local.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, expect, it } from "vitest";
import { miniflareOptions } from "../src/local.ts";
import type { WorkerBuild } from "../src/build.ts";
import type { Project } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "ember-local-bindings-"));
let mf: Miniflare | undefined;
afterAll(async () => {
  await mf?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

it("ember dev has the rateLimit component's binding, so edgeLimit counts there as deployed", async () => {
  const project = { dir, stateDir: join(dir, ".ember"), config: { project: "t", compatibilityDate: "2026-06-01" } } as unknown as Project;
  const code = `import { DurableObject } from "cloudflare:workers";
export class Shard extends DurableObject {} export class System extends DurableObject {}
export default { fetch: async (r, env) => Response.json(await env.LOOKUPS.limit({ key: new URL(r.url).pathname })) };`;
  const bindings = [{ type: "ratelimit", name: "LOOKUPS", limit: 2, period: 60 }];
  mf = new Miniflare(miniflareOptions(project, { outFile: join(dir, "worker.js"), code } as WorkerBuild, { persist: false, components: { rateLimit: { bindings } } }));
  const at = async (path: string) => ((await (await mf!.dispatchFetch(`http://ember.test${path}`)).json()) as { success: boolean }).success;
  expect([await at("/a"), await at("/a"), await at("/a"), await at("/b")]).toEqual([true, true, false, true]);
});
