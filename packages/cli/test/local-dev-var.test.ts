// EMBER_LOCAL_DEV (#285): the one signal that turns Better Auth's rate limiter off by default. Only `ember dev`'s local
// Worker carries it; a deploy, even of an environment named `local` (which sets EMBER_ENV=local), never does.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_DEV_VAR as AUTH_LOCAL_DEV_VAR } from "@freecorps/ember-auth";
import { afterAll, describe, expect, it } from "vitest";
import { projectFrom, validateConfig, type EmberConfigFile, type Project } from "../src/config.ts";
import { buildMetadata, componentBindings, deploy, type DeployOptions } from "../src/deploy/index.ts";
import { LOCAL_DEV_VAR } from "../src/deploy/plan.ts";
import { miniflareOptions } from "../src/local.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

/** The runtime's own reading of a Worker's variables (by URL: its files are not in this project's types). */
const TOKENS = new URL("../../runtime/src/tokens.ts", import.meta.url).href;

const root = join(TMP, `local-dev-var-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function repo(extra: Partial<EmberConfigFile> = {}): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { local: {}, prod: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}
const CODE = "export default { fetch() { return new Response('ok') } }";
const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
};
const run = (cf: ReturnType<typeof fakeAccount>, project: Project, env: string) =>
  deploy(project, { env, token: "t", accountId: "acc", fetch: cf.fetchImpl, prebuilt, registry: false, log: () => {} });
const uploaded = (cf: ReturnType<typeof fakeAccount>) => cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>;

describe("EMBER_LOCAL_DEV: ember dev only", () => {
  it("is the name @freecorps/ember-auth reads", () => {
    expect(LOCAL_DEV_VAR).toBe("EMBER_LOCAL_DEV");
    expect(AUTH_LOCAL_DEV_VAR).toBe(LOCAL_DEV_VAR);
  });

  it("ember dev's local Worker carries it (with EMBER_ENV=local)", () => {
    const options = miniflareOptions(repo(), prebuilt.build, { persist: false }) as unknown as { workers: Array<{ config: { env: Record<string, unknown> } }> };
    expect(options.workers[0]!.config.env).toMatchObject({ EMBER_ENV: { type: "text", value: "local" }, EMBER_LOCAL_DEV: { type: "text", value: "1" } });
  });

  it("a deploy plan for an environment named `local` does not carry it (EMBER_ENV=local alone does not turn the limiter off)", async () => {
    const bindings = buildMetadata({ project: "chat", env: "local", compatibilityDate: "2026-10-01", provisionedClasses: [] }).metadata.bindings;
    expect(bindings).toContainEqual({ type: "plain_text", name: "EMBER_ENV", text: "local" });
    expect(bindings.map((b) => b.name)).not.toContain(LOCAL_DEV_VAR);
    const cf = fakeAccount({ namespaces: true, versions: true });
    await run(cf, repo(), "local");
    expect(uploaded(cf).map((b) => b.name)).toContain("EMBER_ENV");
    expect(uploaded(cf).map((b) => b.name)).not.toContain(LOCAL_DEV_VAR);
  });

  it("so what the repository publishes signs no token there: only the secret that the deploy generated does", async () => {
    const { tokenKeysOf } = (await import(TOKENS)) as { tokenKeysOf(env: Record<string, unknown>): { newest: number } };
    const cf = fakeAccount({ namespaces: true, versions: true });
    await run(cf, repo(), "local");
    const vars = Object.fromEntries(uploaded(cf).flatMap((b) => (b.text === undefined ? [] : [[b.name, b.text]])));
    expect(vars.EMBER_ENV).toBe("local");
    expect(tokenKeysOf(vars).newest).toBe(0);
    const { EMBER_TOKEN_SECRET: generated, ...without } = vars;
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(() => tokenKeysOf(without)).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
    expect(tokenKeysOf({ ...without, [LOCAL_DEV_VAR]: "1" }).newest).toBe(0);
  });

  it("ember deploy refuses a token secret in ember.json vars (a committed file), and offers no command that would replace a bound one", async () => {
    for (const name of ["EMBER_TOKEN_SECRET", "EMBER_TOKEN_SECRET_R3", "EMBER_TOKEN_SECRET_R0", "EMBER_TOKEN_SECRET_R01"]) {
      const cf = fakeAccount({ namespaces: true, versions: true });
      const e = (await run(cf, repo({ environments: { prod: { vars: { [name]: "x".repeat(40) } } } }), "prod").catch((x: Error) => x)) as Error;
      expect(e.message).toContain(`ember.json vars: ${name} would hold a key of ctx.tokens in a committed file; remove it and do not reuse the value`);
      expect(e.message).not.toContain("secret put");
      expect(e.message.includes(`${name} is not a valid name`), name).toBe(/_R0/.test(name));
      expect(cf.calls).toEqual([]);
    }
  });

  it("ember deploy refuses it in ember.json vars (before any Cloudflare call), and as a component binding", async () => {
    const cf = fakeAccount({ namespaces: true, versions: true });
    await expect(run(cf, repo({ environments: { prod: { vars: { EMBER_LOCAL_DEV: "1" } } } }), "prod")).rejects.toThrow(/ember\.json vars: EMBER_LOCAL_DEV marks the Worker `ember dev` runs \(it turns Better Auth's rate limiter off, signs ctx\.tokens with a key anybody can read/);
    expect(cf.calls).toEqual([]);
    expect(() => componentBindings({ x: { bindings: [{ type: "ratelimit", name: LOCAL_DEV_VAR, limit: 1, period: 60 }] } }, "chat", "prod")).toThrow(/reserved/);
  });

  it("ember deploy refuses a Worker that has it as a secret (uploads keep secrets), before anything is uploaded", async () => {
    const cf = fakeAccount({ namespaces: true, versions: true });
    const project = repo();
    await run(cf, project, "prod");
    const [worker, ...others] = [...cf.workers.keys()];
    expect(others).toEqual([]);
    // Set outside ember (wrangler secret put, the dashboard): `ember env` refuses every EMBER_* name.
    cf.secretsOf(worker!).set(LOCAL_DEV_VAR, "1");
    const uploads = cf.calls.filter((c) => c.metadata).length;
    const writes = cf.calls.filter((c) => c.method !== "GET").length;
    await expect(run(cf, project, "prod")).rejects.toThrow(new RegExp(`${worker} has a secret EMBER_LOCAL_DEV, which marks the Worker \`ember dev\` runs`));
    expect(cf.calls.filter((c) => c.metadata).length).toBe(uploads);
    expect(cf.calls.filter((c) => c.method !== "GET").length).toBe(writes);
    // Deleted, the next deploy goes through.
    cf.secretsOf(worker!).delete(LOCAL_DEV_VAR);
    await run(cf, project, "prod");
    expect(cf.calls.filter((c) => c.metadata).length).toBeGreaterThan(uploads);
  });
});
