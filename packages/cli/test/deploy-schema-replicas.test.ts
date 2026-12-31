// #502: the schema a deploy records, waits for and plans is the one the shards run, with the replica tables of
// ember/auth.config.ts. A real Worker (Miniflare) answers what `ember deploy` asks it; the account is the fake one.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { preflightDeploy } from "../src/deploy/preflight.ts";
import { init } from "../src/init.ts";
import { startLocal } from "../src/local.ts";
import { fakeAccount } from "./fake-account.ts";
import { cleanup, TMP } from "./helpers.ts";

const auth = (indexes: string) => `import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  plugins: [organization()],
  ember: { replicate: { organization: true, member: { indexes: ${indexes} } } },
});
`;
const [WITH, WITHOUT] = [auth('{ by_role_user: ["role", "userId"] }'), auth("{}")];
const BASE = "https://ember-chat-prod.acme.workers.dev";

let project: Project;
let mf: Miniflare;
let local: URL;
/** The version the running Worker reports. */
let running: string;
const authConfig = (text: string) => writeFileSync(join(project.dir, "auth.config.ts"), text);
const ask = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  return mf.dispatchFetch(new URL(url.pathname + url.search, local).href, init as never);
}) as unknown as typeof fetch;

/** An account of its own, and `ember deploy` there: the Worker's URL is the running one. */
function world() {
  const cf = fakeAccount({ namespaces: true, versions: true });
  const lines: string[] = [];
  const run = (extra: Partial<DeployOptions> = {}) =>
    deploy(project, {
      env: "prod", token: "t", accountId: "acc", adminToken: "local-admin", sleep: async () => {}, log: (l) => lines.push(l),
      fetch: ((input: string | URL | Request, init?: RequestInit) => (String(input).startsWith(BASE) ? ask : cf.fetchImpl)(input, init)) as typeof fetch,
      ...extra,
    });
  const sql = (q: string, ...p: string[]) => [...cf.dbs.values()][0]!.db.prepare(q).all(...p) as Array<Record<string, unknown>>;
  return { cf, run, lines, sql };
}

beforeAll(async () => {
  const dir = join(TMP, `deploy-schema-replicas-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  project = loadProject(dir);
  authConfig(WITH);
  await codegen(project);
  const build = await buildWorker(project);
  ({ mf, url: local } = await startLocal(project, build, { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } }));
  const status = await ask("http://x/api/_ember/status?shard=global:main", { headers: { authorization: "Bearer local-admin" } });
  running = ((await status.json()) as { expectedVersion: string }).expectedVersion;
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
  if (project) cleanup(project);
});

describe("an app whose Better Auth organizations are replicated", () => {
  it("the version of codegen's schema, of the registry and of the Worker's status is the same, and --wait sees it", async () => {
    const gen = await codegen(project);
    expect(gen.schema.version).toBe(running);
    expect(Object.keys(gen.schema.tables)).toEqual(expect.arrayContaining(["auth:member", "auth:organization"]));
    expect(gen.manifest.schema.version).not.toBe(running); // the app's own tables: what the generated files have
    const w = world();
    // Ready at the first look: a wait that has to sleep compares with another version than the Worker's.
    const r = await w.run({ wait: true, sleep: () => Promise.reject(new Error("--wait had to look again")) });
    expect(r.shards).toMatchObject([{ shard: "global:main", schemaVersion: running, ready: true }]);
    expect(w.sql("SELECT schema_version FROM environments WHERE env = 'prod'")).toEqual([{ schema_version: running }]);
  }, 120_000);

  it("an index of a replica table that goes away is in the preflight, and going back to it is a schema rollback", async () => {
    const w = world();
    try {
      await w.run();
      authConfig(WITHOUT);
      const lines: string[] = [];
      const gen = await codegen(project);
      const report = await preflightDeploy({ url: local.href, adminToken: "local-admin", schema: gen.schema, fetch: ask, log: (l) => lines.push(l) });
      expect(report.exitCode).toBe(0);
      expect(lines.join("\n")).toMatch(/dropIndex auth:member\.by_role_user/);
      await w.run();
      expect(w.sql("SELECT schema_version FROM environments WHERE env = 'prod'")).toEqual([{ schema_version: gen.schema.version }]);
    } finally {
      authConfig(WITH);
    }
    await expect(w.run()).rejects.toThrow(/schema rollback/);
  }, 120_000);

  it("an environment that an earlier CLI recorded without the replica tables deploys without a flag, more than once", async () => {
    const w = world();
    const { manifest } = await codegen(project);
    await w.run();
    for (const t of ["environments", "deployments"]) w.sql(`UPDATE ${t} SET schema_version = ?`, manifest.schema.version);
    for (let i = 0; i < 2; i++) expect((await w.run()).schemaHistory).toMatchObject({ status: "ok", reason: i ? "same" : "new" });
  }, 120_000);
});
