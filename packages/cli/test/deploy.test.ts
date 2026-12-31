import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineApp, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { projectFrom, validateConfig, type EmberConfigFile } from "../src/config.ts";
import { buildMetadata, deploy, desiredExports, loadDeployments, MigrationRefusedError, MissingEnvError, missingEnv, NEW_MODULE_REGISTRY_DEFAULT_DATE, planDeploy, waitForShards, workerCompatibilityFlags, workerForm, workerObservability, type DeployOptions, type ShardStatus } from "../src/deploy/index.ts";
import { TMP } from "./helpers.ts";

const RUNTIME_VERSION = (JSON.parse(readFileSync(new URL("../../runtime/package.json", import.meta.url), "utf8")) as { version: string }).version;

const root = join(TMP, `deploy-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config: EmberConfigFile = { project: "chat", account: "acc123", compatibilityDate: "2026-10-01", environments: { prod: {}, dev: {} } };
const project = projectFrom(root, config);
const CODE = "export default { fetch() { return new Response('ok') } }";
const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
  hasCrons: true,
  schemaVersion: "a".repeat(64),
};

type Part = { name: string; type: string; text: string };
/** FormData's entries (the CLI's lib types have no DOM iterables). */
const formEntries = (fd: FormData) => [...(fd as unknown as { entries(): Iterable<[string, File | string]> }).entries()];
type Call = { method: string; path: string; json?: any; metadata?: any; module?: Part; parts?: Record<string, Part> };

/** A fake Cloudflare API. `state` decides what exists; every request is recorded. */
function fakeCloudflare(state: { exists: boolean; classes: string[]; versions?: Array<{ version_id: string; percentage: number }>; secrets?: string[]; subdomain?: { enabled: boolean; previews_enabled: boolean } }) {
  const calls: Call[] = [];
  /** A Script PUT of a Worker that was there put a version of its own in service. */
  let put = false;
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.href).toMatch(/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/acc123\//);
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-token");
    const path = url.pathname.replace("/client/v4/accounts/acc123", "") + url.search;
    const call: Call = { method: init?.method ?? "GET", path };
    if (init?.body instanceof FormData) {
      call.metadata = JSON.parse(await (init.body.get("metadata") as Blob).text());
      const mod = init.body.get("index.js");
      if (!(mod instanceof File)) throw new Error(`upload without an index.js part: ${formEntries(init.body).map(([k]) => k).join(", ")}`);
      call.module = { name: mod.name, type: mod.type, text: await mod.text() };
      call.parts = {};
      for (const [k, v] of formEntries(init.body)) if (k !== "metadata") call.parts[k] = { name: (v as File).name, type: (v as File).type, text: await (v as File).text() };
    } else if (typeof init?.body === "string") call.json = JSON.parse(init.body);
    calls.push(call);
    const W = "/workers/scripts/ember-chat-prod";
    if (call.method === "GET" && path === `${W}/deployments`) {
      return state.exists
        ? ok({ deployments: [{ id: "d1", versions: put ? [{ version_id: "put-version", percentage: 100 }] : (state.versions ?? [{ version_id: "old-version", percentage: 100 }]) }] })
        : new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }], result: null }), { status: 404 });
    }
    // Like the API: a live version's bindings (`resources.bindings`); none of these Workers binds a queue partition.
    if (call.method === "GET" && state.exists && path.startsWith(`${W}/versions/`)) return ok({ id: path.slice(`${W}/versions/`.length), resources: { bindings: [] } });
    if (call.method === "GET" && path.startsWith("/workers/durable_objects/namespaces"))
      return ok([
        ...state.classes.map((c) => ({ id: `ns-${c}`, name: `ember-chat-prod_${c}`, script: "ember-chat-prod", class: c, use_sqlite: true })),
        { id: "other", name: "other_Shard", script: "someone-else", class: "Shard" },
      ]);
    if (call.method === "GET" && path === `${W}/secrets`) return ok((state.secrets ?? []).map((name) => ({ name, type: "secret_text" })));
    if (call.method === "PUT" && path === `${W}/secrets`) return ok({ name: call.json.name, type: call.json.type });
    if (call.method === "PUT" && path === W) return (put = state.exists), ok({ id: "ember-chat-prod" });
    if (call.method === "POST" && path === `${W}/versions`) {
      // Like Cloudflare (2026-11-09): a version may not bind a class its `exports` only creates now (100406).
      const created = Object.entries(call.metadata?.exports ?? {}).filter(([, e]: [string, any]) => e.state === "created").map(([k]) => k);
      const bound = (call.metadata?.bindings ?? []).filter((b: any) => b.type === "durable_object_namespace" && created.includes(b.class_name));
      if (bound.length) return { status: 403, json: { success: false, errors: [{ code: 100406, message: `Durable Object binding '${bound[0].name}' references class '${bound[0].class_name}', which is declared in \`exports\` but not yet provisioned.` }], result: null } };
      return ok({ id: "new-version", number: 2 });
    }
    if (call.method === "POST" && path === `${W}/deployments`) return ok({ id: "d2" });
    if (call.method === "PUT" && path === `${W}/schedules`) return ok({ schedules: call.json });
    if (call.method === "POST" && path === `${W}/subdomain`) {
      state.subdomain = call.json;
      return ok({ enabled: true });
    }
    if (call.method === "GET" && path === `${W}/subdomain`)
      return state.exists && state.subdomain ? ok(state.subdomain) : new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "no route" }], result: null }), { status: 404 });
    if (call.method === "GET" && path === "/workers/subdomain") return ok({ subdomain: "acme" });
    return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: `unexpected ${call.method} ${path}` }] }), { status: 400 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

// The admin tokens of the shell that runs the tests are not theirs.
for (const k of Object.keys(process.env)) if (k.startsWith("EMBER_ADMIN_TOKEN")) delete process.env[k];

const run = (fetchImpl: typeof fetch, extra: Partial<DeployOptions> = {}) =>
  deploy(project, { env: "prod", token: "test-token", fetch: fetchImpl, prebuilt, registry: false, log: () => {}, ...extra });

describe("ember deploy (mocked Cloudflare API)", () => {
  it("workerForm: the minified build's source map goes up as <main_module>.map", async () => {
    const meta = { main_module: "index.js" } as Parameters<typeof workerForm>[0];
    const fd = workerForm(meta, `${CODE}\n//# sourceMappingURL=index.js.map`, '{"version":3}');
    const map = fd.get("index.js.map") as File;
    expect([map.name, map.type, await map.text()]).toEqual(["index.js.map", "application/source-map", '{"version":3}']);
    expect(workerForm(meta, CODE).has("index.js.map")).toBe(false);
  });

  it("workerForm: a split build's chunks go up as ES modules named as the main module imports them, each with its map", async () => {
    const meta = { main_module: "index.js" } as Parameters<typeof workerForm>[0];
    const fd = workerForm(meta, `import("./chunk-AB12.js");\n//# sourceMappingURL=index.js.map`, '{"version":3,"m":1}', [
      { name: "chunk-AB12.js", code: "export const a = 1;\n//# sourceMappingURL=chunk-AB12.js.map", map: '{"version":3,"c":1}' },
      { name: "chunk-CD34.js", code: "export const b = 2;" },
    ]);
    const parts = await Promise.all(formEntries(fd).map(async ([k, v]) => [k, typeof v === "string" ? v : [(v as File).name, (v as File).type, await (v as File).text()]]));
    expect(parts.map(([k]) => k)).toEqual(["metadata", "index.js", "index.js.map", "chunk-AB12.js", "chunk-AB12.js.map", "chunk-CD34.js"]);
    const byName = Object.fromEntries(parts) as Record<string, [string, string, string]>;
    expect(byName["chunk-AB12.js"]).toEqual(["chunk-AB12.js", "application/javascript+module", "export const a = 1;\n//# sourceMappingURL=chunk-AB12.js.map"]);
    expect(byName["chunk-AB12.js.map"]).toEqual(["chunk-AB12.js.map", "application/source-map", '{"version":3,"c":1}']);
    expect(byName["chunk-CD34.js"]![1]).toBe("application/javascript+module");
    expect(byName["index.js"]![1]).toBe("application/javascript+module");
    // A chunk can never replace the main module, its map, or the metadata, nor climb out of the module root.
    for (const name of ["index.js", "index.js.map", "metadata", "../x.js", "/abs.js", "sub/x.js", "x.mjs", ""]) {
      expect(() => workerForm(meta, CODE, "{}", [{ name, code: "" }]), name).toThrow(/workerForm/);
    }
    expect(() => workerForm(meta, CODE, undefined, [{ name: "chunk-A.js", code: "" }, { name: "chunk-A.js", code: "" }])).toThrow(/two parts/);
  });

  it("uploads every module of a split build (Script PUT and version upload)", async () => {
    const chunks = [{ name: "chunk-LAZY1234.js", code: "export const lazy = 1;", map: '{"version":3}' }];
    const split = { ...prebuilt, build: { ...prebuilt.build, code: `${CODE}\nconst l = () => import("./chunk-LAZY1234.js");`, modules: chunks } };
    for (const state of [{ exists: false, classes: [] }, { exists: true, classes: ["Shard", "System"] }]) {
      const cf = fakeCloudflare(state);
      await deploy(project, { env: "prod", token: "test-token", fetch: cf.fetchImpl, prebuilt: split, registry: false, log: () => {} });
      const upload = cf.calls.find((c) => c.parts)!;
      expect(upload.metadata.main_module).toBe("index.js");
      expect(Object.keys(upload.parts!)).toEqual(["index.js", "chunk-LAZY1234.js", "chunk-LAZY1234.js.map"]);
      expect(upload.parts!["chunk-LAZY1234.js"]).toEqual({ name: "chunk-LAZY1234.js", type: "application/javascript+module", text: "export const lazy = 1;" });
      // A split build before 2026-11-17 opts into the new module registry: chunks compile when first imported.
      expect(upload.metadata.compatibility_flags).toEqual(["nodejs_compat", "new_module_registry"]);
    }
  });

  it("new_module_registry: only for a split build dated before its default date, unless ember.json picks a registry", () => {
    const f = (o: Partial<Parameters<typeof workerCompatibilityFlags>[0]>) => workerCompatibilityFlags({ compatibilityDate: "2026-10-01", ...o });
    expect(f({})).toEqual(["nodejs_compat"]);
    expect(f({ splitModules: true })).toEqual(["nodejs_compat", "new_module_registry"]);
    // On and after 2026-11-17 Workers use the new registry by default: no flag.
    expect(f({ splitModules: true, compatibilityDate: NEW_MODULE_REGISTRY_DEFAULT_DATE })).toEqual(["nodejs_compat"]);
    // Compared as dates, not strings: an unpadded or impossible date is an error, never a silently skipped flag.
    expect(f({ splitModules: true, compatibilityDate: "2026-11-07" })).toEqual(["nodejs_compat", "new_module_registry"]);
    expect(f({ splitModules: true, compatibilityDate: "2026-11-18" })).toEqual(["nodejs_compat"]);
    expect(f({ splitModules: true, compatibilityDate: "2027-01-01" })).toEqual(["nodejs_compat"]);
    for (const bad of ["2026-11-7", "2026-1-20", "2026-02-30", "2026-13-01", "nope"]) expect(() => f({ splitModules: true, compatibilityDate: bad })).toThrow(/YYYY-MM-DD/);
    expect(f({ splitModules: true, compatibilityFlags: ["legacy_module_registry"] })).toEqual(["legacy_module_registry", "nodejs_als"]);
    expect(f({ splitModules: true, compatibilityFlags: ["new_module_registry"] })).toEqual(["new_module_registry", "nodejs_als"]);
    // The Auth DO still gets nodejs_compat; the input list is not mutated.
    const flags: string[] = [];
    expect(f({ splitModules: true, auth: true, compatibilityFlags: flags })).toEqual(["nodejs_compat", "new_module_registry"]);
    expect(flags).toEqual([]);
    expect(buildMetadata({ project: "p", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [], splitModules: true }).metadata.compatibility_flags).toEqual(["nodejs_compat", "new_module_registry"]);
    expect(buildMetadata({ project: "p", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [] }).metadata.compatibility_flags).toEqual(["nodejs_compat"]);
  });

  it("nodejs_als (AsyncLocalStorage for the runtime's per-operation singleton counts) unless nodejs_compat or nodejs_als is there", () => {
    const f = (o: Partial<Parameters<typeof workerCompatibilityFlags>[0]>) => workerCompatibilityFlags({ compatibilityDate: "2026-10-01", ...o });
    // The default (nodejs_compat) already has it.
    expect(f({})).toEqual(["nodejs_compat"]);
    expect(f({ compatibilityFlags: ["nodejs_compat", "streams_enable_constructors"] })).toEqual(["nodejs_compat", "streams_enable_constructors"]);
    // ember.json without either: added once.
    expect(f({ compatibilityFlags: [] })).toEqual(["nodejs_als"]);
    expect(f({ compatibilityFlags: ["streams_enable_constructors"] })).toEqual(["streams_enable_constructors", "nodejs_als"]);
    expect(f({ compatibilityFlags: ["nodejs_als"] })).toEqual(["nodejs_als"]);
    // The project's own auth brings nodejs_compat, which has AsyncLocalStorage.
    expect(f({ compatibilityFlags: [], auth: true })).toEqual(["nodejs_compat"]);
    // nodejs_compat_v2 is nodejs_compat: neither nodejs_als nor (with auth) a second nodejs_compat is added.
    expect(f({ compatibilityFlags: ["nodejs_compat_v2"] })).toEqual(["nodejs_compat_v2"]);
    expect(f({ compatibilityFlags: ["nodejs_compat_v2"], auth: true })).toEqual(["nodejs_compat_v2"]);
    expect(buildMetadata({ project: "p", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [], compatibilityFlags: ["streams_enable_constructors"] }).metadata.compatibility_flags).toEqual(["streams_enable_constructors", "nodejs_als"]);
  });

  it("first deploy: one Script PUT with the full exports map (no migrations), cron, workers.dev", async () => {
    const cf = fakeCloudflare({ exists: false, classes: [] });
    const r = await run(cf.fetchImpl);
    expect(r.plan.strategy).toBe("create");
    // The current state's reads go out at once (the Worker is not there: only the deployments answer counts).
    expect(cf.calls.slice(0, 5).map((c) => `${c.method} ${c.path}`).sort()).toEqual([
      "GET /workers/durable_objects/namespaces?per_page=1000",
      "GET /workers/scripts/ember-chat-prod/deployments",
      "GET /workers/scripts/ember-chat-prod/secrets",
      "GET /workers/scripts/ember-chat-prod/settings",
      "GET /workers/scripts/ember-chat-prod/subdomain",
    ]);
    expect(cf.calls.slice(5).map((c) => `${c.method} ${c.path}`)).toEqual([
      "PUT /workers/scripts/ember-chat-prod",
      "PUT /workers/scripts/ember-chat-prod/schedules",
      "POST /workers/scripts/ember-chat-prod/subdomain",
      "GET /workers/subdomain",
    ]);
    const put = cf.calls[5]!;
    expect(put.metadata.exports).toEqual({
      Shard: { type: "durable-object", storage: "sqlite", state: "created" },
      System: { type: "durable-object", storage: "sqlite", state: "created" },
    });
    expect(put.metadata).not.toHaveProperty("migrations");
    expect(put.metadata.main_module).toBe("index.js");
    expect(put.metadata.compatibility_date).toBe("2026-10-01");
    expect(put.metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: "durable_object_namespace", name: "SHARD", class_name: "Shard" },
        { type: "durable_object_namespace", name: "SYSTEM", class_name: "System" },
        { type: "plain_text", name: "EMBER_ENV", text: "prod" },
        // The Ember release the Worker runs (here the workspace's runtime).
        { type: "plain_text", name: "EMBER_RUNTIME_VERSION", text: RUNTIME_VERSION },
      ]),
    );
    expect(put.module).toEqual({ name: "index.js", type: "application/javascript+module", text: CODE });
    expect(cf.calls[6]!.json).toEqual([{ cron: "* * * * *" }]);
    expect(cf.calls[7]!.json).toEqual({ enabled: true, previews_enabled: false });
    expect(r.url).toBe("https://ember-chat-prod.acme.workers.dev");
    expect(loadDeployments(project).prod?.url).toBe(r.url);
  });

  it("code-only change: version upload with live exports, then a gradual deployment", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    const r = await run(cf.fetchImpl, { gradual: 10 });
    expect(r.plan.strategy).toBe("code-only");
    expect(r.plan.warnings).toEqual([]);
    const upload = cf.calls.find((c) => c.path.endsWith("/versions"))!;
    expect(upload.method).toBe("POST");
    expect(upload.metadata.exports).toEqual({
      Shard: { type: "durable-object", storage: "sqlite" },
      System: { type: "durable-object", storage: "sqlite" },
    });
    expect(upload.metadata).not.toHaveProperty("migrations");
    expect(cf.calls.some((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-chat-prod")).toBe(false);
    const dep = cf.calls.find((c) => c.method === "POST" && c.path.endsWith("/deployments"))!;
    expect(dep.json).toMatchObject({
      strategy: "percentage",
      versions: [
        { version_id: "new-version", percentage: 10 },
        { version_id: "old-version", percentage: 90 },
      ],
    });
    expect(r.versionId).toBe("new-version");
  });

  it("code-only redeploy: the current state is read in parallel, and workers.dev already on is not set again", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"], subdomain: { enabled: true, previews_enabled: false } });
    let inFlight = 0;
    let peak = 0;
    const slow: typeof fetch = async (input, init) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        return await cf.fetchImpl(input, init);
      } finally {
        inFlight--;
      }
    };
    const r = await run(slow);
    expect(r.plan.strategy).toBe("code-only");
    expect(peak).toBe(5); // deployments, DO namespaces, secrets, workers.dev route, settings
    const writes = cf.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
    expect(writes).toEqual(["POST /workers/scripts/ember-chat-prod/versions", "POST /workers/scripts/ember-chat-prod/deployments", "PUT /workers/scripts/ember-chat-prod/schedules"]);
    expect(r.url).toBe("https://ember-chat-prod.acme.workers.dev");
    // The route off (or unreadable): set as before.
    for (const subdomain of [{ enabled: false, previews_enabled: false }, { enabled: true, previews_enabled: true }, undefined]) {
      const again = fakeCloudflare({ exists: true, classes: ["Shard", "System"], ...(subdomain ? { subdomain } : {}) });
      await run(again.fetchImpl);
      expect(again.calls.filter((c) => c.method === "POST" && c.path.endsWith("/subdomain"))).toHaveLength(1);
      // The route it set is read back by the next deploy, which leaves it.
      await run(again.fetchImpl);
      expect(again.calls.filter((c) => c.method === "POST" && c.path.endsWith("/subdomain"))).toHaveLength(1);
    }
  });

  it("declared env vars (defineApp({ env })) must be set: a redeploy stops before uploading, naming the missing ones", async () => {
    const env = [
      { name: "STRIPE_KEY", optional: false },
      { name: "RESEND_KEY", optional: false },
      { name: "SENTRY_DSN", optional: true },
    ];
    const withEnv = { ...prebuilt, env };
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"], secrets: ["STRIPE_KEY"] });
    const err = await run(cf.fetchImpl, { prebuilt: withEnv }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MissingEnvError);
    expect((err as MissingEnvError).missing).toEqual(["RESEND_KEY"]);
    expect((err as Error).message).toMatch(/RESEND_KEY/);
    expect((err as Error).message).toMatch(/ember env set RESEND_KEY --env prod/);
    expect((err as Error).message).toMatch(/--allow-missing-env/);
    expect((err as Error).message).not.toMatch(/STRIPE_KEY|SENTRY_DSN/);
    expect(cf.calls.filter((c) => c.method !== "GET")).toEqual([]);

    // --allow-missing-env: deploys, and says what is missing.
    const lines: string[] = [];
    const forced = fakeCloudflare({ exists: true, classes: ["Shard", "System"], secrets: ["STRIPE_KEY"] });
    await run(forced.fetchImpl, { prebuilt: withEnv, allowMissingEnv: true, log: (l) => lines.push(l) });
    expect(forced.calls.some((c) => c.path.endsWith("/versions"))).toBe(true);
    expect(lines.join("\n")).toMatch(/warning: RESEND_KEY .*not set on ember-chat-prod \(--allow-missing-env\)/);

    // A var in ember.json counts too.
    const varsProject = projectFrom(root, { ...config, environments: { prod: { vars: { RESEND_KEY: "re_test" } }, dev: {} } });
    const ok = fakeCloudflare({ exists: true, classes: ["Shard", "System"], secrets: ["STRIPE_KEY"] });
    await deploy(varsProject, { env: "prod", token: "test-token", fetch: ok.fetchImpl, prebuilt: withEnv, registry: false, log: () => {} });
    expect(ok.calls.some((c) => c.path.endsWith("/versions"))).toBe(true);

    // A first deploy cannot have secrets yet: it warns and goes on.
    const first: string[] = [];
    const fresh = fakeCloudflare({ exists: false, classes: [] });
    await run(fresh.fetchImpl, { prebuilt: withEnv, log: (l) => first.push(l) });
    expect(fresh.calls.some((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-chat-prod")).toBe(true);
    expect(first.join("\n")).toMatch(/warning: RESEND_KEY, STRIPE_KEY .*first deploy/);

    // The dry run names the ones ember.json does not set.
    const dry: string[] = [];
    await run(fresh.fetchImpl, { prebuilt: withEnv, dryRun: true, log: (l) => dry.push(l) });
    expect(dry.join("\n")).toMatch(/env: RESEND_KEY, STRIPE_KEY/);
    expect(missingEnv(env, ["RESEND_KEY", "STRIPE_KEY"])).toEqual([]);
  });

  it("defineApp({ origins }): an entry that is no exact origin stops the deploy before anything is written; one of a secret is a warning", async () => {
    const env = { WEB_URL: v.string(), ADMIN_URL: v.string() };
    const { origins } = defineApp({ env, origins: (e) => [e.WEB_URL, e.ADMIN_URL] });
    const go = async (vars: Record<string, string>, o: { secrets?: string[]; exists?: boolean } & Partial<DeployOptions> = {}) => {
      const { secrets = [], exists = true, ...more } = o;
      const cf = fakeCloudflare({ exists, classes: exists ? ["Shard", "System"] : [], secrets });
      const lines: string[] = [];
      const project = projectFrom(root, { ...config, environments: { prod: { vars }, dev: {} } });
      const err = await deploy(project, { env: "prod", token: "test-token", fetch: cf.fetchImpl, prebuilt: { ...prebuilt, origins }, registry: false, log: (l) => lines.push(l), ...more }).then(() => null, (e: Error) => e);
      return { err, writes: cf.calls.filter((c) => c.method !== "GET").length, said: lines.filter((l) => l.includes("origins")) };
    };
    const [WEB_URL, ADMIN_URL] = ["https://app.example.com", "https://admin.example.com"];
    const good = await go({ WEB_URL, ADMIN_URL });
    expect([good.err, good.writes > 0, good.said]).toEqual([null, true, []]);

    for (const exists of [true, false]) {
      const wrong = await go({ WEB_URL: `${WEB_URL}/`, ADMIN_URL }, { exists });
      expect([wrong.err?.name, wrong.writes]).toEqual(["OriginsError", 0]);
      expect(wrong.err!.message).toMatch(/^defineApp\(\{ origins \}\): entry 1, from WEB_URL, is not an exact origin/);
      const unset = await go({ WEB_URL }, { exists });
      expect([unset.err?.message, unset.writes]).toEqual([
        "defineApp({ origins }): entry 2 is not set (no value: ADMIN_URL).\n  Set ADMIN_URL as a var in ember.json (`ember env set ADMIN_URL <value> --var --env prod`: an origin is no secret),\n  or deploy anyway with --allow-missing-env (the origin is left out: its pages cannot call Ember over HTTP).",
        0,
      ]);
    }
    // --allow-missing-env is about what is missing, not about what is wrong.
    const allowed = await go({ WEB_URL }, { allowMissingEnv: true });
    expect([allowed.err, allowed.writes > 0, allowed.said]).toEqual([null, true, ["  warning: defineApp({ origins }): entry 2 is not set (no value: ADMIN_URL): it is left out (--allow-missing-env)"]]);
    const still = await go({ WEB_URL: "x" }, { allowMissingEnv: true });
    expect([still.err?.message, still.writes]).toEqual(["defineApp({ origins }): entry 1, from WEB_URL, is not an origin, such as https://app.example.com.", 0]);

    const unknown = "entry 2 comes from ADMIN_URL, a secret: whether it is an exact origin could not be checked. If it is not, it is left out at run time, and logged";
    const secret = await go({ WEB_URL }, { secrets: ["ADMIN_URL"] });
    expect([secret.err, secret.writes > 0, secret.said]).toEqual([null, true, [`  warning: defineApp({ origins }): ${unknown}`]]);

    // The dry run knows no secrets: what ember.json does not set may be one.
    const declared = Object.keys(env).map((name) => ({ name, optional: false }));
    const dry = await go({ WEB_URL }, { dryRun: true, prebuilt: { ...prebuilt, origins, env: declared } });
    expect([dry.err, dry.said]).toEqual([null, [`  origins: ${unknown}`]]);
    expect((await go({ WEB_URL: "*", ADMIN_URL }, { dryRun: true })).err?.message).toContain("has a wildcard");

    // The developer's own machine, left in what is deployed.
    const local = await go({ WEB_URL: "http://localhost:3000", ADMIN_URL });
    expect([local.err, local.writes > 0, local.said]).toEqual([null, true, ["  warning: defineApp({ origins }): entry 1, from WEB_URL, is an origin of the visitor's own machine: whatever listens there on a visitor's machine is let in. Leave it to `ember dev`, with a variable of its .dev.vars"]]);
  });

  it("defineApp({ origins }) of the project's own ember.config.ts is what a deploy checks", async () => {
    const dir = join(TMP, `deploy-origins-${process.pid}`);
    mkdirSync(join(dir, "ember"), { recursive: true });
    try {
      writeFileSync(join(dir, "ember/schema.ts"), `import { defineSchema } from "@freecorps/ember-server";\nexport default defineSchema({ tables: {} });\n`);
      const origins = (list: string) => writeFileSync(join(dir, "ember/ember.config.ts"), `import { defineApp } from "@freecorps/ember-server";\nexport default defineApp({ origins: [${list}] });\n`);
      const dry = () => deploy(projectFrom(dir, { ...config, environments: { prod: {} } }), { env: "prod", dryRun: true, log: () => {} });
      origins(`"https://app.example.com/"`);
      await expect(dry()).rejects.toThrow('defineApp({ origins }): entry 1 "https://app.example.com/" is not an exact origin');
      origins(`"https://app.example.com"`);
      expect((await dry()).dryRun).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports change (new class): one Script PUT at 100% (a version binding the new class is refused), even when --gradual is asked", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard"] });
    const r = await run(cf.fetchImpl, { gradual: 10 });
    expect(r.plan.strategy).toBe("exports-change");
    expect(r.plan.createdClasses).toEqual(["System"]);
    expect(r.plan.warnings[0]).toMatch(/100405/);
    const upload = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-chat-prod")!;
    expect(upload.metadata.exports.System).toEqual({ type: "durable-object", storage: "sqlite", state: "created" });
    expect(upload.metadata.exports.Shard).toEqual({ type: "durable-object", storage: "sqlite" });
    expect(upload.metadata.bindings).toContainEqual({ type: "durable_object_namespace", name: "SYSTEM", class_name: "System" });
    expect(cf.calls.some((c) => c.path.endsWith("/versions") || (c.method === "POST" && c.path.endsWith("/deployments")))).toBe(false);
    expect(r.versionId).toBe("put-version");
  });

  it("exports change: a failed read-back of the version after the Script PUT does not fail the deploy", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard"] });
    let puts = 0;
    const flaky: typeof fetch = async (input, init) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if ((init?.method ?? "GET") === "PUT" && u.pathname.endsWith("/workers/scripts/ember-chat-prod")) puts++;
      if (puts && (init?.method ?? "GET") === "GET" && u.pathname.endsWith("/deployments")) return new Response("upstream down", { status: 502 });
      return cf.fetchImpl(input, init);
    };
    const lines: string[] = [];
    const r = await run(flaky, { log: (l: string) => lines.push(l) });
    expect(puts).toBe(1);
    expect(r.versionId).toBeNull();
    expect(lines.join("\n")).toMatch(/at 100% \(version id not read back\)/);
  });

  it("refuses to drop a provisioned class and dry-run makes no API calls", async () => {
    expect(() => desiredExports(["Shard", "System", "Legacy"])).toThrow(/Legacy/);
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    const lines: string[] = [];
    const r = await run(cf.fetchImpl, { dryRun: true, log: (l) => lines.push(l) });
    expect(r.dryRun).toBe(true);
    expect(cf.calls).toEqual([]);
    expect(lines.join("\n")).toContain("PUT /accounts/:account/workers/scripts/ember-chat-prod");
  });

  it("retries 5xx with backoff", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    let failed = 0;
    const flaky = (async (input: any, init?: RequestInit) => {
      if (String(input).endsWith("/versions") && failed++ === 0) return new Response("upstream error", { status: 502 });
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    const r = await run(flaky, { sleep: async () => {} });
    expect(failed).toBe(2);
    expect(r.versionId).toBe("new-version");
  });

  it("uploads EMBER_ADMIN_TOKEN as a secret (redacted in dry runs) and keeps existing secrets", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    await run(cf.fetchImpl, { adminToken: "s3cret" });
    const upload = cf.calls.find((c) => c.path.endsWith("/versions"))!;
    expect(upload.metadata.bindings).toContainEqual({ type: "secret_text", name: "EMBER_ADMIN_TOKEN", text: "s3cret" });
    expect(upload.metadata.keep_bindings).toEqual(["secret_text", "secret_key"]);
    const lines: string[] = [];
    await run(cf.fetchImpl, { dryRun: true, adminToken: "s3cret", log: (l) => lines.push(l) });
    expect(lines.join("\n")).not.toContain("s3cret");
    expect(lines.join("\n")).toContain("<redacted>");
  });

  it("--wait polls global:main + --shard until ready; fails loudly on a refused migration", async () => {
    const V = prebuilt.schemaVersion;
    const st = (shard: string, over: Partial<ShardStatus> = {}): ShardStatus => ({
      shard, expectedVersion: V, schemaVersion: V, ready: true, staged: [], migrationError: null, lastMigrationError: null, version: 1, databaseSize: 1, ...over,
    });
    const responses: Array<(shards: string[]) => unknown> = [
      () => ({ ok: true, expectedVersion: "old".padEnd(64, "0"), shards: [] }), // old version still serving
      (s) => ({ ok: true, expectedVersion: V, shards: s.map((x) => st(x, x === "org:a" ? { ready: false, staged: [{ table: "t", index: "i", kind: "db", cursor: 10, until: 50 }] } : {})) }),
      (s) => ({ ok: true, expectedVersion: V, shards: s.map((x) => st(x)) }),
    ];
    const seen: Array<{ url: string; auth: string | null }> = [];
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    const fetchImpl = (async (input: any, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname.endsWith("workers.dev")) {
        seen.push({ url: u.pathname + u.search, auth: new Headers(init?.headers).get("authorization") });
        const body = responses[Math.min(seen.length - 1, responses.length - 1)]!(u.searchParams.getAll("shard"));
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    const lines: string[] = [];
    const r = await run(fetchImpl, { adminToken: "tok", wait: { shards: ["org:a"] }, sleep: async () => {}, log: (l) => lines.push(l) });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toEqual({ url: "/api/_ember/status?shard=global%3Amain&shard=org%3Aa", auth: "Bearer tok" });
    expect(r.shards!.map((s) => s.shard)).toEqual(["global:main", "org:a"]);
    expect(lines.join("\n")).toMatch(/backfilling t\.i \(40 rows left\)/);

    // refused: throws with the shard and the reason
    const refused = (async (input: any, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname.endsWith("workers.dev"))
        return new Response(JSON.stringify({ ok: true, expectedVersion: V, shards: [st("global:main", { ready: false, schemaVersion: "x", migrationError: { at: 1, fromVersion: "x", toVersion: V, code: "MigrationRefused", message: "messages.mandatory: required field added to a table with data" } })] }));
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    const err = await run(refused, { adminToken: "tok", wait: true, sleep: async () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(MigrationRefusedError);
    expect(err.message).toMatch(/global:main: MigrationRefused: messages\.mandatory/);

    await expect(run(cf.fetchImpl, { wait: true, adminToken: "" })).rejects.toThrow(/admin token/);
  });

  it("the token of the environment's own variable goes up before EMBER_ADMIN_TOKEN (#1076)", async () => {
    const uploaded = async () => {
      const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
      await run(cf.fetchImpl);
      return cf.calls.find((c) => c.path.endsWith("/versions"))!.metadata.bindings.find((b: { name: string }) => b.name === "EMBER_ADMIN_TOKEN")?.text;
    };
    try {
      vi.stubEnv("EMBER_ADMIN_TOKEN", "any");
      expect(await uploaded()).toBe("any");
      vi.stubEnv("EMBER_ADMIN_TOKEN__PROD", "live");
      expect(await uploaded()).toBe("live");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("--wait and the version of the code (#1142)", () => {
    const V = prebuilt.schemaVersion;
    /** Status answers, one a poll (the last one again and again): the version of the Worker, and of `global:main`. The schema is the new one in all. */
    const answers = (polls: Array<[worker: string | undefined, shard: string | undefined, over?: Partial<ShardStatus>]>) => {
      let n = 0;
      const fetch = (async () => {
        const [worker, shard, over] = polls[Math.min(n++, polls.length - 1)]!;
        const s: ShardStatus = { shard: "global:main", expectedVersion: V, ...(shard ? { codeVersion: shard } : {}), schemaVersion: V, ready: true, staged: [], migrationError: null, lastMigrationError: null, version: 1, databaseSize: 1, ...over };
        return Response.json({ ok: true, expectedVersion: V, ...(worker ? { codeVersion: worker } : {}), shards: [s] });
      }) as unknown as typeof globalThis.fetch;
      return { fetch, asked: () => n };
    };
    const waits = async (polls: Parameters<typeof answers>[0], later: string[] = []) => {
      const a = answers(polls);
      const lines: string[] = [];
      let t = 0;
      const end = await waitForShards({ url: "https://x.workers.dev", adminToken: "t", expectedVersion: V, code: { version: "new-version", later: async () => new Set(later) }, fetch: a.fetch, sleep: async (ms) => void (t += ms), now: () => t, timeoutMs: 20_000, log: (l) => lines.push(l) }).then(() => "ready", (e: Error) => e.message);
      return { end, asked: a.asked(), lines: lines.join("\n") };
    };

    it("goes on until the Worker and the shard both run what was uploaded, though the schema is the same", async () => {
      const r = await waits([["old-version", "old-version"], ["new-version", "old-version"], ["new-version", undefined], ["new-version", "new-version"]]);
      expect([r.end, r.asked]).toEqual(["ready", 4]);
      expect(r.lines).toContain("waiting for the new version to serve requests (version old-vers still live)");
      expect(r.lines).toContain("global:main: still runs the code of version old-vers");
      expect(r.lines).toContain("global:main: still runs the code of an older version");
      expect((await waits([["new-version", "old-version"]])).end).toBe("Timed out waiting for shards (global:main): global:main: still runs the code of version old-vers");
    });

    it("a runtime that does not say its version is waited for by its schema alone, as before", async () => {
      expect(await waits([[undefined, undefined]])).toMatchObject({ end: "ready", asked: 1 });
    });

    it("a version that came after it has its code too: a secret written since makes one", async () => {
      expect(await waits([["with-a-secret", "with-a-secret"]], ["with-a-secret"])).toMatchObject({ end: "ready", asked: 1 });
    });

    it("what a shard on the older code refused is not this deploy's refusal", async () => {
      const refused = { ready: false, migrationError: { at: 1, fromVersion: "x", toVersion: V, code: "MigrationRefused", message: "no" } };
      expect(await waits([["new-version", "old-version", refused], ["new-version", "new-version"]])).toMatchObject({ end: "ready", asked: 2 });
      expect((await waits([["new-version", "new-version", refused]])).end).toMatch(/Schema migration refused on 1 shard/);
    });

    /**
     * `ember deploy --wait` over a Worker with `old-version` (#2) in service, after `older` (#1). `inService`: what the list of deployments
     * has on top once the new version is out, one a read (the last one again and again); undefined: a 429 that asks for ten minutes. `versions`: those uploaded, the oldest first.
     */
    const deployed = async (polls: Parameters<typeof answers>[0], o: Partial<DeployOptions> & { classes?: string[]; inService?: string[] | undefined; versions?: string[]; status?: typeof fetch; lookup?: () => Response; deploymentId?: string | null | undefined } = {}) => {
      const { classes = ["Shard", "System"], versions = ["older", "old-version", "new-version"], status, lookup, deploymentId, ...opts } = o;
      const inService = "inService" in o ? o.inService : ["old-version"];
      delete opts.inService;
      const cf = fakeCloudflare({ exists: true, classes });
      const a = answers(polls);
      const slept: number[] = [];
      let polled = 0;
      let lookups = 0;
      let out = false;
      const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
      const fetchImpl = (async (input: any, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.hostname.endsWith("workers.dev")) return polled++, (status ?? a.fetch)(input, init);
        const method = init?.method ?? "GET";
        const list = method === "GET" && /\/(deployments|versions)$/.exec(u.pathname)?.[1];
        if (list && polled) {
          lookups++;
          if (lookup) return lookup();
        }
        if (list === "versions") return ok({ items: versions.slice(0, out ? undefined : 2).map((id, i) => ({ id, number: i + 1 })).reverse() });
        if (list === "deployments" && out && !inService) return new Response("{}", { status: 429, headers: { "retry-after": "600" } });
        if (list === "deployments" && out && inService) return ok({ deployments: [{ versions: [{ version_id: inService.length > 1 ? inService.shift() : inService[0], percentage: 100 }] }] });
        if ((method === "POST" && u.pathname.endsWith("/deployments")) || (method === "PUT" && u.pathname.endsWith("/ember-chat-prod"))) out = true;
        const res = await cf.fetchImpl(input, init);
        return method === "PUT" && u.pathname.endsWith("/ember-chat-prod") ? ok({ id: "ember-chat-prod", ...(deploymentId === undefined ? {} : { deployment_id: deploymentId }) }) : res;
      }) as typeof fetch;
      const sleep = async (ms: number) => {
        slept.push(ms);
        if (polled > 5) throw new Error("--wait still waits after 5 answers");
      };
      const r = await run(fetchImpl, { adminToken: "tok", wait: true, sleep, ...opts });
      return { polled, lookups, slept, versionId: r.versionId };
    };

    it("a deploy asks for the version it uploaded, and does not take the one before it for a later one while the list lags", async () => {
      expect(await deployed([["new-version", "old-version"], ["new-version", "new-version"]])).toMatchObject({ polled: 2 });
      expect(await deployed([["old-version", "old-version"], ["later", "later"]], { versions: ["older", "old-version", "new-version", "later"], inService: ["old-version", "later"] })).toMatchObject({ polled: 2 });
    });

    it("an older version put back in service meanwhile is not a later one", async () => {
      expect(await deployed([["older", "older"], ["new-version", "new-version"]], { inService: ["older"] })).toMatchObject({ polled: 2 });
    });

    it("a gradual deploy compares no version: its shards may stay on the one before", async () => {
      expect(await deployed([["old-version", "old-version"]], { gradual: 10 })).toMatchObject({ polled: 1, lookups: 0 });
    });

    describe("a Script PUT", () => {
      const NEW = "0a8de945-d2b4-4b6a-8ce4-9884fc919ead";
      const put = { classes: ["Shard"], versions: ["older", "old-version", "between", NEW] };
      const polls = (was: string): Parameters<typeof answers>[0] => [[was, was], [NEW, was], [NEW, NEW]];

      it("its answer has the version, as Cloudflare gave it (r1-exports.json), whatever the list of deployments says", async () => {
        // Another upload went in between the snapshot and the PUT, and the list has that one still.
        expect(await deployed(polls("between"), { ...put, deploymentId: NEW.replaceAll("-", ""), inService: ["between"] })).toMatchObject({ polled: 3, versionId: NEW });
        expect(await deployed(polls("old-version"), { ...put, deploymentId: NEW })).toMatchObject({ polled: 3, versionId: NEW });
      });

      it("without it the list is asked, and the version from before is not taken for this one", async () => {
        for (const deploymentId of [undefined, null, "not-an-id"]) expect(await deployed(polls("old-version"), { ...put, deploymentId, inService: [NEW] })).toMatchObject({ polled: 3, versionId: NEW });
        expect(await deployed(polls("old-version"), { ...put, inService: ["old-version"] })).toMatchObject({ polled: 3, versionId: null });
      });

      it("and for a bounded time, whatever Cloudflare asks to wait", async () => {
        const r = await deployed([[undefined, undefined]], { ...put, inService: undefined });
        expect(r).toMatchObject({ polled: 1, versionId: null });
        expect(r.slept.reduce((x, y) => x + y, 0)).toBeLessThan(15_000);
      });
    });

    /** `global:main` and eleven more, all on `code`, behind a Worker of the new version. */
    const twelve = (code: () => string) =>
      (async () => {
        const shards = Array.from({ length: 12 }, (_, i): ShardStatus => ({ shard: i ? `org:${i}` : "global:main", expectedVersion: V, codeVersion: code(), schemaVersion: V, ready: true, staged: [], migrationError: null, lastMigrationError: null, version: 1, databaseSize: 1 }));
        return Response.json({ ok: true, expectedVersion: V, codeVersion: "new-version", shards });
      }) as unknown as typeof fetch;

    it("Cloudflare is asked once a poll, however many shards are behind", async () => {
      let polls = 0;
      expect(await deployed([], { status: twelve(() => (Math.ceil(++polls / 12) > 3 ? "new-version" : "old-version")) })).toMatchObject({ polled: 4, lookups: 3 });
    });

    it("a Cloudflare that asks to wait longer than what is left of it does not hold the wait", async () => {
      let polls = 0;
      const r = await deployed([], { status: twelve(() => (Math.ceil(++polls / 12) > 1 ? "new-version" : "old-version")), lookup: () => new Response("{}", { status: 429, headers: { "retry-after": "600" } }) });
      expect(r).toMatchObject({ polled: 2, lookups: 1 });
      expect(Math.max(...r.slept)).toBeLessThan(300_000);
    });
  });

  describe("--wait ends when its time does", () => {
    const status = (ready: boolean, codeVersion = "new") => Response.json({ ok: true, expectedVersion: "v", codeVersion, shards: [{ shard: "global:main", expectedVersion: "v", codeVersion, schemaVersion: "v", ready, staged: [] }] });
    /** 100 ms of it, polled every 2 s; `poll(n)` answers the n-th poll, and `takes` is how long each answer takes. */
    const timed = async (poll: (n: number) => Response, takes = 0) => {
      let t = 0, polls = 0, lookups = 0;
      const slept: number[] = [];
      const end = await waitForShards({
        url: "https://x.workers.dev", adminToken: "t", expectedVersion: "v", timeoutMs: 100, intervalMs: 2_000, log: () => {}, now: () => t,
        sleep: async (ms) => void (slept.push(ms), (t += ms)),
        code: { version: "new", later: async () => (lookups++, new Set<string>()) },
        fetch: (async () => ((t += takes), poll(++polls))) as unknown as typeof fetch,
      }).then(() => "ready", (e: Error) => e.message);
      return { end, polls, lookups, slept };
    };

    it("no sleep goes past it, and no poll or lookup begins after it", async () => {
      expect(await timed((n) => status(n > 1))).toEqual({ end: expect.stringMatching(/^Timed out waiting for shards/), polls: 1, lookups: 0, slept: [100] });
      expect(await timed((n) => status(true, n > 1 ? "new" : "old"))).toMatchObject({ end: expect.stringMatching(/^Timed out/), polls: 1, lookups: 1 });
      expect(await timed(() => status(true, "old"), 150)).toEqual({ end: expect.stringMatching(/^Timed out/), polls: 1, lookups: 0, slept: [] });
    });

    it("an answer that comes after it is not taken; one in time is", async () => {
      expect(await timed(() => status(true), 150)).toMatchObject({ end: expect.stringMatching(/^Timed out/) });
      expect(await timed(() => status(true), 50)).toMatchObject({ end: "ready", polls: 1 });
    });

    it("a time longer than a timer takes does not end each request at once", async () => {
      const timers = vi.spyOn(AbortSignal, "timeout");
      try {
        await waitForShards({ url: "https://x.workers.dev", adminToken: "t", expectedVersion: "v", timeoutMs: 30 * 86_400_000, fetch: (async () => status(true)) as unknown as typeof fetch, log: () => {} });
        expect(timers.mock.calls).toEqual([[2 ** 31 - 1]]);
      } finally {
        timers.mockRestore();
      }
    });

    it("a request without an answer is given up with it", async () => {
      const hangs = ((_: unknown, init?: RequestInit) => new Promise((_ok, no) => init?.signal?.addEventListener("abort", () => no(init.signal!.reason)))) as unknown as typeof fetch;
      await expect(waitForShards({ url: "https://x.workers.dev", adminToken: "t", expectedVersion: "v", timeoutMs: 30, fetch: hangs, log: () => {} })).rejects.toThrow(/^Timed out waiting for shards/);
    });
  });

  it("waitForShards names the shards that the runtime did not open, and asks for them all the same with --unlisted (#1156)", async () => {
    const lines: string[] = [];
    const main = { shard: "global:main", expectedVersion: "v", schemaVersion: "v", ready: true, staged: [], migrationError: null };
    const answer = async (url: string) => Response.json({ ok: true, expectedVersion: "v", ...(new URL(url).searchParams.get("unlisted") === "1" ? { shards: [main, { ...main, shard: "old:x" }] } : { shards: [main], unknown: ["old:x"] }) });
    const o = { url: "https://x.workers.dev", adminToken: "t", expectedVersion: "v", shards: ["old:x"], fetch: answer as unknown as typeof fetch, log: (l: string) => lines.push(l) };
    await waitForShards(o);
    expect(lines).toEqual(["  shards ready: global:main", "  not checked, not in the environment's shard catalog and of a kind that the app does not declare: old:x (--unlisted asks them all the same)"]);
    lines.length = 0;
    await waitForShards({ ...o, unlisted: true });
    expect(lines).toEqual(["  shards ready: global:main, old:x"]);
  });

  it("waitForShards: admin disabled, wrong token and timeout are errors", async () => {
    const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const base = { url: "https://x.workers.dev", adminToken: "t", expectedVersion: "v", sleep: async () => {}, log: () => {} };
    await expect(waitForShards({ ...base, fetch: reply(403, { ok: false, error: { code: "admin_disabled", message: "" } }) })).rejects.toThrow(/no EMBER_ADMIN_TOKEN/);
    await expect(waitForShards({ ...base, fetch: reply(401, { ok: false }) })).rejects.toThrow(/rejected the admin token/);
    let t = 0;
    await expect(waitForShards({ ...base, timeoutMs: 10, now: () => (t += 6), fetch: reply(503, {}) })).rejects.toThrow(/Timed out/);
  });
});

describe("ember deploy with ember/auth.config.ts (mocked Cloudflare API)", () => {
  const authBuild: NonNullable<DeployOptions["prebuilt"]> = { ...prebuilt, build: { ...prebuilt.build, auth: { kind: "local", project: "chat", syncShard: "global:main" } } };
  const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", x: "abc", kid: "k1", alg: "EdDSA" }] };
  /** The fake API plus the deployed Worker's public /api/auth/jwks (unreachable for the first `down` calls). */
  const withWorker = (cf: ReturnType<typeof fakeCloudflare>, down = 0, jwks: { keys: unknown[]; order?: string } = JWKS) => {
    const hits: string[] = [];
    const fetchImpl = (async (input: any, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname.endsWith("workers.dev") || u.hostname === "app.example.com") {
        hits.push(u.href);
        if (hits.length <= down) return new Response("not yet", { status: 404 });
        return new Response(JSON.stringify(jwks), { status: 200 });
      }
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    return { fetchImpl, hits };
  };
  const secretPuts = (cf: ReturnType<typeof fakeCloudflare>) => cf.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/secrets"));

  it("first deploy: Auth DO export + AUTH binding, nodejs_compat, generated secret, issuer URL, then the JWKS secret", async () => {
    const cf = fakeCloudflare({ exists: false, classes: [] });
    const w = withWorker(cf, 2);
    const lines: string[] = [];
    const r = await run(w.fetchImpl, { prebuilt: authBuild, sleep: async () => {}, log: (l) => lines.push(l) });
    const put = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-chat-prod")!;
    expect(put.metadata.exports.Auth).toEqual({ type: "durable-object", storage: "sqlite", state: "created" });
    expect(put.metadata.bindings).toContainEqual({ type: "durable_object_namespace", name: "AUTH", class_name: "Auth" });
    expect(put.metadata.compatibility_flags).toContain("nodejs_compat");
    expect(put.metadata.bindings).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_URL", text: "https://ember-chat-prod.acme.workers.dev" });
    const secret = put.metadata.bindings.find((b: any) => b.name === "EMBER_AUTH_SECRET");
    expect(secret.type).toBe("secret_text");
    expect(secret.text.length).toBeGreaterThanOrEqual(40);
    expect(lines.join("\n")).not.toContain(secret.text);
    expect(w.hits).toEqual(Array(3).fill("https://ember-chat-prod.acme.workers.dev/api/auth/jwks"));
    expect(secretPuts(cf).map((c) => c.json)).toEqual([{ name: "EMBER_AUTH_JWKS", text: JSON.stringify(JWKS), type: "secret_text" }]);
    expect(r.auth).toEqual({ url: "https://ember-chat-prod.acme.workers.dev", generatedSecret: true, jwks: "embedded" });
  });

  it("a JWKS over 5 KB (#298): the newest keys that fit when the set says its order (else its first and last, then from the end), a warning, never a failed deploy", async () => {
    const key = (i: number) => ({ alg: "EdDSA", crv: "Ed25519", kty: "OKP", x: `${String(i).padStart(6, "0")}${"x".repeat(37)}`, kid: `${String(i).padStart(6, "0")}${"k".repeat(26)}` });
    const keys = Array.from({ length: 80 }, (_, i) => key(i));
    for (const [jwks, expected, note] of [
      [{ keys, order: "newest-first" }, keys.slice(0, 35), "the 35 newest of 80 keys"],
      [{ keys }, [keys[0]!, ...keys.slice(46)], "35 of 80 keys (the set came without its order: its first and last, then from the end)"],
    ] as const) {
      const cf = fakeCloudflare({ exists: false, classes: [] });
      const w = withWorker(cf, 0, jwks);
      const lines: string[] = [];
      const r = await run(w.fetchImpl, { prebuilt: authBuild, sleep: async () => {}, log: (l) => lines.push(l) });
      expect(r.auth?.jwks).toBe("embedded");
      const [put] = secretPuts(cf).map((c) => c.json as { name: string; text: string });
      expect(put!.name).toBe("EMBER_AUTH_JWKS");
      expect(Buffer.byteLength(put!.text)).toBeLessThanOrEqual(4_800);
      const written = (JSON.parse(put!.text) as { keys: unknown[] }).keys;
      expect(written).toEqual(expected);
      expect(lines.join("\n")).toMatch(/embedded the JWKS \(35 keys\) as EMBER_AUTH_JWKS/);
      expect(lines.join("\n")).toContain(`warning: EMBER_AUTH_JWKS holds ${note} (Cloudflare caps a secret at 5 KB)`);
    }
  });

  it("code-only redeploy keeps EMBER_AUTH_SECRET/JWKS (not re-sent; keep_bindings) and skips the JWKS step", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System", "Auth"], secrets: ["EMBER_AUTH_SECRET", "EMBER_AUTH_JWKS", "EMBER_ADMIN_TOKEN"] });
    const w = withWorker(cf);
    const r = await run(w.fetchImpl, { prebuilt: authBuild });
    expect(r.plan.strategy).toBe("code-only");
    const upload = cf.calls.find((c) => c.path.endsWith("/versions"))!;
    expect(upload.metadata.bindings.map((b: any) => b.name)).not.toContain("EMBER_AUTH_SECRET");
    expect(upload.metadata.keep_bindings).toContain("secret_text");
    expect(upload.metadata.exports.Auth).toEqual({ type: "durable-object", storage: "sqlite" });
    expect(secretPuts(cf)).toEqual([]);
    expect(w.hits).toEqual([]);
    expect(r.auth).toEqual({ url: "https://ember-chat-prod.acme.workers.dev", generatedSecret: false, jwks: "kept" });
  });

  it("adding auth to a live project creates the Auth class at 100%; an unreachable JWKS is a warning, retried next deploy", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"], secrets: [] });
    const w = withWorker(cf, Infinity);
    const lines: string[] = [];
    const r = await run(w.fetchImpl, { prebuilt: authBuild, gradual: 10, sleep: async () => {}, jwksTimeoutMs: 0, log: (l) => lines.push(l) });
    expect(r.plan.strategy).toBe("exports-change");
    expect(r.plan.createdClasses).toEqual(["Auth"]);
    expect(r.auth?.jwks).toBe("failed");
    expect(lines.join("\n")).toMatch(/EMBER_AUTH_JWKS not set/);
    expect(secretPuts(cf)).toEqual([]);
  });

  it("auth.url (custom domain) pins the issuer; removing auth.config.ts from a live project is refused", async () => {
    const custom = projectFrom(root, { ...config, auth: { url: "https://app.example.com/" } });
    const cf = fakeCloudflare({ exists: false, classes: [] });
    const w = withWorker(cf);
    const r = await deploy(custom, { env: "prod", token: "test-token", fetch: w.fetchImpl, prebuilt: authBuild, registry: false, log: () => {} });
    const put = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-chat-prod")!;
    expect(put.metadata.bindings).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_URL", text: "https://app.example.com" });
    expect(w.hits).toEqual(["https://app.example.com/api/auth/jwks"]);
    expect(r.auth?.url).toBe("https://app.example.com");

    const live = fakeCloudflare({ exists: true, classes: ["Shard", "System", "Auth"] });
    await expect(run(live.fetchImpl)).rejects.toThrow(/Auth/);
  });

  describe("auth.url that does not lead to the Worker yet", () => {
    const WORKER = "https://ember-chat-prod.acme.workers.dev/api/_ember/keys/rotate-emergency";
    const PUBLIC = "https://app.example.com/api/auth/jwks";
    const OTHER = { keys: [{ ...JWKS.keys[0]!, kid: "of-another-app" }] };
    /** A first deploy with an admin token; `worker` and `open` answer the admin API and the public URL, by the number of the call. */
    const first = async (worker: (i: number) => Response, open: () => Response, jwksTimeoutMs?: number) => {
      const cf = fakeCloudflare({ exists: false, classes: [] });
      const hits: string[] = [];
      const lines: string[] = [];
      const fetchImpl = (async (input: any, init?: RequestInit) => {
        const url = String(input);
        if (url !== WORKER && url !== PUBLIC) return cf.fetchImpl(input, init);
        hits.push(url);
        if (url === PUBLIC) return open();
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer adm");
        return worker(hits.filter((h) => h === WORKER).length);
      }) as typeof fetch;
      const custom = projectFrom(root, { ...config, auth: { url: "https://app.example.com" } });
      const r = await deploy(custom, { env: "prod", token: "test-token", adminToken: "adm", fetch: fetchImpl, prebuilt: authBuild, registry: false, sleep: async () => {}, ...(jwksTimeoutMs !== undefined ? { jwksTimeoutMs } : {}), log: (l) => lines.push(l) });
      return { jwks: r.auth?.jwks, put: secretPuts(cf).map((c) => JSON.parse((c.json as { text: string }).text)), hits, lines };
    };
    const notYet = () => new Response("error code: 1042", { status: 404 });
    const refuses = (status: number, code: string) => () => Response.json({ ok: false, error: { code, message: code } }, { status });

    it("the keys come from the Worker's own address, never from the app that still answers there", async () => {
      const r = await first((i) => (i < 3 ? notYet() : Response.json({ ok: true, ...JWKS, order: "newest-first" })), () => Response.json(OTHER));
      expect(r).toMatchObject({ jwks: "embedded", put: [JWKS], hits: [WORKER, WORKER, WORKER] });
    });

    it("N Auth shards: each one's live key first", async () => {
      const keys = ["a1", "a2", "b1"].map((kid) => ({ ...JWKS.keys[0]!, kid }));
      const shards = [{ shard: 0, kids: ["a1", "a2"], order: "newest-first" }, { shard: 1, kids: ["b1"], order: "newest-first" }];
      const r = await first(() => Response.json({ ok: true, keys, shards }), notYet, 0);
      expect(r.put[0].keys.map((k: { kid: string }) => k.kid)).toEqual(["a1", "b1", "a2"]);
    });

    it.each([[404, "not_found"], [501, "jwks_read_unsupported"]])("a runtime without that read (%i %s): the public URL, as before", async (status, code) => {
      const r = await first(refuses(status, code), () => Response.json(JWKS));
      expect(r).toMatchObject({ jwks: "embedded", put: [JWKS], hits: [WORKER, PUBLIC] });
    });

    it("neither answers in time: a warning, and nothing is written", async () => {
      const r = await first(refuses(503, "auth_unavailable"), notYet, 0);
      expect(r).toMatchObject({ jwks: "failed", put: [], hits: [WORKER, PUBLIC] });
      expect(r.lines.join("\n")).toMatch(/EMBER_AUTH_JWKS not set/);
    });
  });
});

describe("component bindings", () => {
  it("a component's Workers AI binding is not repeated when a vectorIndex with embed already binds EMBER_AI", () => {
    const base = { project: "chat", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [] as string[], componentBindings: [{ type: "ai" as const, name: "EMBER_AI" }] };
    const ai = (m: ReturnType<typeof buildMetadata>) => m.metadata.bindings.filter((b) => b.type === "ai");
    expect(ai(buildMetadata(base))).toEqual([{ type: "ai", name: "EMBER_AI" }]);
    expect(ai(buildMetadata({ ...base, aiIndexes: { vectorize: [], aiSearch: [], ai: true, queue: null } }))).toEqual([{ type: "ai", name: "EMBER_AI" }]);
  });
});

describe("resources.browser (ctx.browser)", () => {
  it("binds Browser Rendering as EMBER_BROWSER and needs a quick-actions compatibility date", () => {
    const { metadata } = buildMetadata({ project: "pdfs", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [], resources: { browser: true } });
    expect(metadata.bindings).toContainEqual({ type: "browser", name: "EMBER_BROWSER" });
    expect(buildMetadata({ project: "pdfs", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [] }).metadata.bindings.some((b) => b.type === "browser")).toBe(false);
    const base = { project: "pdfs", environments: { prod: {} } };
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-10-01", resources: { browser: true } })).not.toThrow();
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-01-01", resources: { browser: true } })).toThrow(/>= 2026-03-24/);
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-10-01", resources: { pdf: true } })).toThrow(/resources.pdf" is unknown/);
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-10-01", build: { keepNames: true } })).not.toThrow();
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-10-01", build: { minify: true } })).toThrow(/build.minify" is unknown/);
    expect(() => validateConfig({ ...base, compatibilityDate: "2026-10-01", build: { keepNames: "yes" } })).toThrow(/build.keepNames" must be a boolean/);
  });
});

describe("Cron Trigger derived from the manifest's crons (PR 4A-3)", () => {
  const plan = (input: Partial<Parameters<typeof planDeploy>[0]>) =>
    planDeploy({ worker: "ember-chat-prod", current: { exists: true, provisionedClasses: ["Shard", "System"], activeVersions: [{ version_id: "v1", percentage: 100 }] }, metadata: buildMetadata({ project: "chat", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: ["Shard", "System"] }).metadata, createdClasses: [], hasCrons: false, now: Date.UTC(2026, 0, 1), ...input });
  const schedules = (p: ReturnType<typeof planDeploy>) => p.steps.find((s) => s.kind === "schedules") as Extract<(typeof p.steps)[number], { kind: "schedules" }>;

  it("a daily cron gets a daily trigger (its minute + the catch-up heartbeat), not every minute", () => {
    expect(schedules(plan({ hasCrons: true, crons: [{ schedule: "0 4 * * *" }] })).body).toEqual([{ cron: "*/10 4 * * *" }]);
    expect(schedules(plan({ hasCrons: true, crons: [{ schedule: "0 9 * * *", tz: "America/New_York" }] })).body).toEqual([{ cron: "*/10 13,14 * * *" }]);
    expect(schedules(plan({ hasCrons: true, crons: [{ schedule: "*/5 * * * *" }, { schedule: "0 4 * * *" }] })).body).toEqual([{ cron: "*/5 * * * *" }]);
  });

  it("no crons: no trigger; crons unknown (an old prebuilt): every minute; an invalid schedule: every minute and a warning", () => {
    expect(schedules(plan({ hasCrons: false })).body).toEqual([]);
    expect(schedules(plan({ hasCrons: true })).body).toEqual([{ cron: "* * * * *" }]);
    const bad = plan({ hasCrons: true, crons: [{ schedule: "nope" }] });
    expect(schedules(bad).body).toEqual([{ cron: "* * * * *" }]);
    expect(bad.warnings.join("\n")).toMatch(/"nope".*invalid/);
  });

  it("deploy PUTs the derived trigger", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    await run(cf.fetchImpl, { prebuilt: { ...prebuilt, crons: [{ schedule: "0 4 * * *" }] } });
    expect(cf.calls.find((c) => c.method === "PUT" && c.path.endsWith("/schedules"))!.json).toEqual([{ cron: "*/10 4 * * *" }]);
  });
});

describe("ember.json observability (Workers Logs)", () => {
  const base = { project: "logs", compatibilityDate: "2026-10-01", environments: { prod: {} } };
  it("defaults to on, every invocation (as before); false = off; an object sets the head sampling rate", () => {
    expect(workerObservability(undefined)).toEqual({ enabled: true });
    expect(workerObservability(true)).toEqual({ enabled: true });
    expect(workerObservability(false)).toEqual({ enabled: false });
    expect(workerObservability({ head_sampling_rate: 0.1 })).toEqual({ enabled: true, head_sampling_rate: 0.1 });
    expect(workerObservability({ enabled: false, head_sampling_rate: 0.1 })).toEqual({ enabled: false });
    expect(buildMetadata({ project: "logs", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [] }).metadata.observability).toEqual({ enabled: true });
    expect(buildMetadata({ project: "logs", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [], observability: { enabled: true, head_sampling_rate: 0.05 } }).metadata.observability).toEqual({ enabled: true, head_sampling_rate: 0.05 });
  });

  it("is validated", () => {
    for (const ok of [true, false, {}, { enabled: false }, { head_sampling_rate: 0 }, { enabled: true, head_sampling_rate: 1 }]) expect(() => validateConfig({ ...base, observability: ok }), JSON.stringify(ok)).not.toThrow();
    expect(() => validateConfig({ ...base, observability: "on" })).toThrow(/"observability" must be a boolean or an object/);
    expect(() => validateConfig({ ...base, observability: [] })).toThrow(/"observability" must be a boolean or an object/);
    expect(() => validateConfig({ ...base, observability: { enabled: "yes" } })).toThrow(/observability.enabled" must be a boolean/);
    expect(() => validateConfig({ ...base, observability: { head_sampling_rate: 2 } })).toThrow(/head_sampling_rate" must be a number in \[0, 1\]/);
    expect(() => validateConfig({ ...base, observability: { logs: true } })).toThrow(/observability.logs" is unknown/);
  });

  it("deploy uploads the configured observability", async () => {
    const cf = fakeCloudflare({ exists: true, classes: ["Shard", "System"] });
    const sampled = projectFrom(root, { ...config, observability: { head_sampling_rate: 0.25 } });
    await deploy(sampled, { env: "prod", token: "test-token", fetch: cf.fetchImpl, prebuilt, registry: false, log: () => {} });
    expect(cf.calls.find((c) => c.metadata)!.metadata.observability).toEqual({ enabled: true, head_sampling_rate: 0.25 });
  });
});
