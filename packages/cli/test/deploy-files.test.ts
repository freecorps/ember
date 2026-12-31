// `ember deploy` with `resources.files` against a mocked Cloudflare API: bucket, CORS, lifecycle, queue, consumer,
// event notifications (idempotent on re-deploy), bindings and secrets (never printed).
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { projectFrom, type EmberConfigFile } from "../src/config.ts";
import { CORS_RULES, deploy, EVENT_ACTIONS, LIFECYCLE_RULES, sameLifecycle, sameRules, type DeployOptions } from "../src/deploy/index.ts";
import { CfClient } from "../src/deploy/cf.ts";
import { ensureFilesResources } from "../src/deploy/files.ts";
import { miniflareOptions } from "../src/local.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-files-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.EMBER_R2_ACCESS_KEY_ID;
  delete process.env.EMBER_R2_SECRET_ACCESS_KEY;
});

const config: EmberConfigFile = { project: "pics", account: "acc123", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true, images: true } };
const project = projectFrom(root, config);
const CODE = "export default {}";
const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
};

it("a schema that stores v.blob() bodies needs the files bucket, components' tables included", async () => {
  const schema = (shape: object, table = "pages") => ({ tables: { [table]: { indexes: [], shape: { kind: "object", fields: { html: shape } } } } });
  const run = (s: object, resources: NonNullable<EmberConfigFile["resources"]>) => deploy(projectFrom(root, { ...config, resources }), { env: "prod", dryRun: true, prebuilt: { ...prebuilt, schema: s as never }, registry: false, log: () => undefined });
  const body = { kind: "optional", inner: { kind: "blob" } };
  for (const s of [schema(body), schema(body, "store/docs")]) {
    await expect(run(s, {})).rejects.toThrow(/v\.blob\(\).*"resources": \{ "files": true \}/);
    await run(s, { files: true });
  }
  await run(schema({ kind: "string" }), {});
});

type Rule = { ruleId?: string; prefix: string; suffix?: string; actions: string[]; description?: string };
const uploads = (prefix: string, more: Partial<Rule> = {}): Rule => ({ ruleId: `id-${prefix}`, prefix, actions: [...EVENT_ACTIONS], ...more });

type Call = { method: string; path: string; json?: any; metadata?: any };

function fakeCloudflare(state: {
  workerExists: boolean;
  bucket: boolean;
  queue: boolean;
  consumer: boolean;
  /** The files queue's rules: none, both as a deploy writes them, or these. */
  notification: boolean | Rule[];
  secrets?: string[];
  canCreateTokens?: boolean;
  /** What the bucket's CORS / lifecycle GETs answer (unset: no rules yet); the PUTs store what they send. */
  cors?: unknown;
  lifecycle?: unknown;
  /** The Worker's workers.dev route (GET .../subdomain); unset: 404. */
  subdomain?: { enabled: boolean; previews_enabled: boolean };
}) {
  const calls: Call[] = [];
  const rules = () => (Array.isArray(state.notification) ? state.notification : state.notification ? [uploads("f/"), uploads("t/")] : []);
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
  const no = (status: number, code: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status });
  const W = "/workers/scripts/ember-pics-prod";
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/client/v4/accounts/acc123", "") + url.search;
    const call: Call = { method: init?.method ?? "GET", path };
    if (init?.body instanceof FormData) call.metadata = JSON.parse(await (init.body.get("metadata") as Blob).text());
    else if (typeof init?.body === "string") call.json = JSON.parse(init.body);
    calls.push(call);
    const m = `${call.method} ${path}`;
    if (m === `GET ${W}/deployments`) return state.workerExists ? ok({ deployments: [{ versions: [{ version_id: "v1", percentage: 100 }] }] }) : no(404, 10007, "no worker");
    // Like the API: a live version's bindings (`resources.bindings`); this Worker binds no queue partition.
    if (state.workerExists && m.startsWith(`GET ${W}/versions/`)) return ok({ id: m.slice(`GET ${W}/versions/`.length), resources: { bindings: [] } });
    if (m.startsWith("GET /workers/durable_objects/namespaces")) return ok(state.workerExists ? [{ script: "ember-pics-prod", class: "Shard" }, { script: "ember-pics-prod", class: "System" }] : []);
    if (m === `GET ${W}/secrets`) return ok((state.secrets ?? []).map((name) => ({ name, type: "secret_text" })));
    if (m === `PUT ${W}` || m === `POST ${W}/versions`) {
      state.workerExists = true;
      return ok({ id: "v2" });
    }
    if (m === `GET ${W}/subdomain`) return state.workerExists && state.subdomain ? ok(state.subdomain) : no(404, 10007, "no worker");
    if (m === `POST ${W}/subdomain`) {
      state.subdomain = call.json;
      return ok({});
    }
    if (m === `POST ${W}/deployments` || m === `PUT ${W}/schedules`) return ok({});
    if (m === "GET /workers/subdomain") return ok({ subdomain: "acme" });
    if (m === "GET /r2/buckets/ember-pics-prod") return state.bucket ? ok({ name: "ember-pics-prod" }) : no(404, 10006, "The specified bucket does not exist.");
    if (m === "POST /r2/buckets") {
      state.bucket = true;
      return ok({ name: call.json.name });
    }
    if (m === "GET /r2/buckets/ember-pics-prod/cors") return state.bucket && state.cors ? ok(state.cors) : no(404, 10059, "The CORS configuration does not exist.");
    if (m === "GET /r2/buckets/ember-pics-prod/lifecycle") return state.bucket ? ok(state.lifecycle ?? { rules: [] }) : no(404, 10006, "The specified bucket does not exist.");
    if (m === "PUT /r2/buckets/ember-pics-prod/cors") {
      state.cors = call.json;
      return ok({});
    }
    if (m === "PUT /r2/buckets/ember-pics-prod/lifecycle") {
      state.lifecycle = call.json;
      return ok({});
    }
    if (m.startsWith("GET /queues?name=")) return ok(state.queue ? [{ queue_id: "q1", queue_name: "ember-pics-prod-files" }] : []);
    if (m === "POST /queues") {
      state.queue = true;
      return ok({ queue_id: "q1", queue_name: call.json.queue_name });
    }
    if (m === "GET /queues/q1/consumers") return ok(state.consumer ? [{ script: "ember-pics-prod", type: "worker" }] : []);
    if (m === "POST /queues/q1/consumers") {
      state.consumer = true;
      return ok({});
    }
    if (m === "GET /event_notifications/r2/ember-pics-prod/configuration")
      return ok({
        bucketName: "ember-pics-prod",
        // Production answers with a dashed UUID here and an undashed one from the Queues API.
        queues: rules().length ? [{ queueId: "q-1", queueName: "ember-pics-prod-files", rules: rules() }] : [],
      });
    if (m === "PUT /event_notifications/r2/ember-pics-prod/configuration/queues/q1") {
      // Like R2: added to those it has, and refused when one overlaps (a prefix that begins the other, an action in both).
      const added = (call.json.rules as Rule[]).map((r, i) => ({ ruleId: `new-${i}`, ...r }));
      const overlap = (a: Rule, b: Rule) => (a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix)) && a.actions.some((x) => b.actions.includes(x));
      if (added.some((a) => rules().some((b) => overlap(a, b)))) return no(400, 11020, "The event notification rule overlaps an existing rule.");
      state.notification = [...rules(), ...added];
      return ok({});
    }
    if (m === "DELETE /event_notifications/r2/ember-pics-prod/configuration/queues/q1") {
      const ids = call.json?.ruleIds as string[] | undefined;
      state.notification = ids?.length ? rules().filter((r) => !ids.includes(r.ruleId!)) : [];
      return ok({});
    }
    if (m === "GET /tokens/permission_groups") return state.canCreateTokens ? ok([{ id: "pg-r2w", name: "Workers R2 Storage Bucket Item Write" }]) : no(403, 9109, "Unauthorized to access requested resource");
    if (m === "POST /tokens") return ok({ id: "tok-id", value: "tok-value" });
    return no(400, 1, `unexpected ${m}`);
  }) as typeof fetch;
  return { calls, fetchImpl, state };
}

const run = (fetchImpl: typeof fetch, extra: Partial<DeployOptions> = {}) => {
  const lines: string[] = [];
  return deploy(project, { env: "prod", token: "t", fetch: fetchImpl, prebuilt, registry: false, log: (l) => lines.push(l), ...extra }).then((r) => ({ r, lines }));
};

it("the rules of a bucket just made wait while Cloudflare still answers for the one deleted before it; those of another do not (#1062)", async () => {
  const waits: number[] = [];
  const attempt = async (o: { bucket: boolean; refusals: number; code?: number }) => {
    waits.length = 0;
    const cf = fakeCloudflare({ workerExists: true, bucket: o.bucket, queue: true, consumer: true, notification: true });
    const refused = new Map<string, number>();
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const n = refused.get(input) ?? 0;
      if (init?.method === "PUT" && n < o.refusals) {
        refused.set(input, n + 1);
        return Response.json({ success: false, errors: [{ code: o.code ?? 10006, message: "The specified bucket does not exist." }], result: null }, { status: 404 });
      }
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    const client = new CfClient({ accountId: "acc123", token: "t", fetch: fetchImpl, sleep: async (ms) => void waits.push(ms) });
    return ensureFilesResources(client, "pics", "prod", () => undefined).then(() => cf.state, (e: Error) => e.message);
  };
  expect(await attempt({ bucket: false, refusals: 3 })).toMatchObject({ cors: CORS_RULES, lifecycle: LIFECYCLE_RULES });
  expect(waits.sort((a, b) => a - b)).toEqual([1000, 1000, 2000, 2000, 4000, 4000]);
  expect(await attempt({ bucket: false, refusals: 100 })).toContain("10006");
  expect(await attempt({ bucket: false, refusals: 1, code: 10001 })).toContain("10001");
  expect(waits).toEqual([]);
  expect(await attempt({ bucket: true, refusals: 1 })).toContain("10006");
  expect(waits).toEqual([]);
});

describe("ember deploy: files resources (mocked)", () => {
  it("first deploy provisions bucket, CORS, lifecycle, queue, consumer and notifications; binds them", async () => {
    const cf = fakeCloudflare({ workerExists: false, bucket: false, queue: false, consumer: false, notification: false });
    const { r, lines } = await run(cf.fetchImpl);
    const seq = cf.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`);
    const i = (s: string) => seq.indexOf(s);
    expect(i("POST /r2/buckets")).toBeGreaterThan(-1);
    expect(i("POST /r2/buckets")).toBeLessThan(i("PUT /workers/scripts/ember-pics-prod")); // bucket before the binding upload
    expect(i("POST /queues")).toBeLessThan(i("PUT /workers/scripts/ember-pics-prod"));
    expect(i("POST /queues/q1/consumers")).toBeGreaterThan(i("PUT /workers/scripts/ember-pics-prod")); // consumer needs the Worker
    expect(i("PUT /event_notifications/r2/ember-pics-prod/configuration/queues/q1")).toBeGreaterThan(-1);
    const notif = cf.calls.find((c) => c.path.startsWith("/event_notifications/r2/ember-pics-prod/configuration/queues/"))!;
    expect(notif.json.rules.map((x: { prefix: string }) => x.prefix)).toEqual(["f/", "t/"]);
    expect(notif.json.rules[0].actions).toEqual(["PutObject", "CopyObject", "CompleteMultipartUpload"]);
    expect(cf.calls.find((c) => c.method === "PUT" && c.path === "/r2/buckets/ember-pics-prod/lifecycle")!.json).toEqual(LIFECYCLE_RULES);
    const cors = cf.calls.find((c) => c.method === "PUT" && c.path === "/r2/buckets/ember-pics-prod/cors")!.json;
    expect(cors.rules[0].exposeHeaders).toContain("ETag");
    const put = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-pics-prod")!;
    const b = put.metadata.bindings;
    expect(b).toEqual(
      expect.arrayContaining([
        { type: "r2_bucket", name: "EMBER_FILES", bucket_name: "ember-pics-prod" },
        { type: "plain_text", name: "EMBER_R2_BUCKET", text: "ember-pics-prod" },
        { type: "plain_text", name: "EMBER_R2_ACCOUNT_ID", text: "acc123" },
        { type: "plain_text", name: "EMBER_PUBLIC_URL", text: "https://ember-pics-prod.acme.workers.dev" },
        { type: "images", name: "EMBER_IMAGES" },
      ]),
    );
    const storageSecret = b.find((x: { name: string }) => x.name === "EMBER_STORAGE_SECRET");
    expect(storageSecret.type).toBe("secret_text");
    expect(storageSecret.text).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The wrangler OAuth token cannot create API tokens: proxy mode, said clearly.
    expect(b.some((x: { name: string }) => x.name === "EMBER_R2_ACCESS_KEY_ID")).toBe(false);
    expect(r.files).toEqual({ bucket: "ember-pics-prod", queue: "ember-pics-prod-files", mode: "proxy", credentials: "none" });
    expect(lines.join("\n")).toMatch(/proxy mode/);
    expect(lines.join("\n")).not.toContain(storageSecret.text);
  });

  it("re-deploy is idempotent: nothing re-created, secrets kept", async () => {
    const cf = fakeCloudflare({
      workerExists: true,
      bucket: true,
      queue: true,
      consumer: true,
      notification: true,
      secrets: ["EMBER_STORAGE_SECRET", "EMBER_R2_ACCESS_KEY_ID", "EMBER_R2_SECRET_ACCESS_KEY"],
    });
    const { r } = await run(cf.fetchImpl);
    const seq = cf.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`);
    for (const s of ["POST /r2/buckets", "POST /queues", "POST /queues/q1/consumers", "PUT /event_notifications/r2/ember-pics-prod/configuration/queues/q1", "POST /tokens"])
      expect(seq).not.toContain(s);
    const up = cf.calls.find((c) => c.method === "POST" && c.path === "/workers/scripts/ember-pics-prod/versions")!;
    expect(up.metadata.bindings.some((x: { name: string }) => x.name === "EMBER_STORAGE_SECRET")).toBe(false); // kept via keep_bindings
    expect(up.metadata.keep_bindings).toContain("secret_text");
    expect(r.files).toMatchObject({ mode: "s3", credentials: "kept" });
  });

  it("the files queue's rules: only what is missing is written, and only a wrong one goes first (#280)", async () => {
    const repair = async (had: Rule[]) => {
      const cf = fakeCloudflare({ workerExists: true, bucket: true, queue: true, consumer: true, notification: had });
      await run(cf.fetchImpl);
      const sent = cf.calls.filter((c) => c.method !== "GET" && c.path.startsWith("/event_notifications/"));
      return { sent: sent.map((c) => [c.method, c.json.ruleIds ?? c.json.rules.map((r: Rule) => r.prefix)]), after: cf.state.notification as Rule[] };
    };
    const right = [expect.objectContaining({ prefix: "f/", actions: EVENT_ACTIONS }), expect.objectContaining({ prefix: "t/", actions: EVENT_ACTIONS })];
    const theirs: Rule = { ruleId: "theirs", prefix: "logs/", actions: ["DeleteObject"] };
    for (const [had, sent] of [
      [[uploads("f/"), uploads("t/", { description: "older" })], []],
      [[uploads("t/", { actions: [...EVENT_ACTIONS].reverse() })], [["PUT", ["f/"]]]],
      [[uploads("t/"), theirs, uploads("f/", { actions: ["PutObject"] })], [["DELETE", ["id-f/"]], ["PUT", ["f/"]]]],
      [[uploads("t/"), uploads("f/", { suffix: ".png" })], [["DELETE", ["id-f/"]], ["PUT", ["f/"]]]],
      [[uploads("f/", { actions: ["PutObject"], ruleId: "a" }), uploads("f/", { actions: ["CopyObject"], ruleId: "b" })], [["DELETE", ["a", "b"]], ["PUT", ["f/", "t/"]]]],
    ] satisfies Array<[Rule[], unknown[]]>) {
      const r = await repair(had);
      expect(r.sent, JSON.stringify(had)).toEqual(sent);
      expect(r.after.filter((x) => x.ruleId !== "theirs").sort((a, b) => a.prefix.localeCompare(b.prefix)).map(({ prefix, actions, suffix }) => ({ prefix, actions: suffix ? [] : EVENT_ACTIONS.filter((a) => actions.includes(a)) }))).toEqual(right);
      expect(r.after.includes(theirs)).toBe(had.includes(theirs));
    }
    // A wrong rule the API gives no id for: never a DELETE without ids, which takes the right ones too.
    const cf = fakeCloudflare({ workerExists: true, bucket: true, queue: true, consumer: true, notification: [uploads("t/"), { prefix: "f/", actions: ["PutObject"] }] });
    await expect(run(cf.fetchImpl)).rejects.toThrow(/overlaps/);
    expect(cf.state.notification).toContainEqual(uploads("t/"));
  });

  it("a code-only redeploy reads CORS, lifecycle and workers.dev and writes none of them when they are already set", async () => {
    // As the API answers: the rules it stored, with fields it adds (ids, defaults), and the route on.
    const cors = { rules: CORS_RULES.rules.map((r, i) => ({ id: `cors-${i}`, ...r, allowed: { ...r.allowed } })) };
    const lifecycle = { rules: [...LIFECYCLE_RULES.rules].reverse().map((r) => ({ ...r, storageClassTransitions: [] })) };
    const cf = fakeCloudflare({
      workerExists: true, bucket: true, queue: true, consumer: true, notification: true,
      secrets: ["EMBER_STORAGE_SECRET", "EMBER_R2_ACCESS_KEY_ID", "EMBER_R2_SECRET_ACCESS_KEY"],
      cors, lifecycle, subdomain: { enabled: true, previews_enabled: false },
    });
    const { lines } = await run(cf.fetchImpl);
    const writes = cf.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.split("?")[0]}`);
    // Only what a code change needs: the version, its deployment, the cron triggers.
    expect(writes).toEqual(["POST /workers/scripts/ember-pics-prod/versions", "POST /workers/scripts/ember-pics-prod/deployments", "PUT /workers/scripts/ember-pics-prod/schedules"]);
    expect(lines.join("\n")).toMatch(/CORS and lifecycle unchanged/);

    // The rules drifted (one lifecycle rule edited in the dashboard, the route turned off): only those are written.
    const drift = fakeCloudflare({
      workerExists: true, bucket: true, queue: true, consumer: true, notification: true,
      secrets: ["EMBER_STORAGE_SECRET", "EMBER_R2_ACCESS_KEY_ID", "EMBER_R2_SECRET_ACCESS_KEY"],
      cors, lifecycle: { rules: [{ ...LIFECYCLE_RULES.rules[0], enabled: false }, LIFECYCLE_RULES.rules[1]] }, subdomain: { enabled: false, previews_enabled: false },
    });
    await run(drift.fetchImpl);
    const w2 = drift.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.split("?")[0]}`);
    expect(w2).toContain("PUT /r2/buckets/ember-pics-prod/lifecycle");
    expect(w2).not.toContain("PUT /r2/buckets/ember-pics-prod/cors");
    expect(w2).toContain("POST /workers/scripts/ember-pics-prod/subdomain");
    expect(drift.state.lifecycle).toEqual(LIFECYCLE_RULES);

    // An action added to an Ember rule (every field Ember sets still matches): `ember-abort-multipart` (prefix "")
    // with a delete would remove every object after a day. The PUT puts the rules back.
    const withDelete = { rules: lifecycle.rules.map((r) => (r.id === "ember-abort-multipart" ? { ...r, deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } } : r)) };
    const extra = fakeCloudflare({
      workerExists: true, bucket: true, queue: true, consumer: true, notification: true,
      secrets: ["EMBER_STORAGE_SECRET", "EMBER_R2_ACCESS_KEY_ID", "EMBER_R2_SECRET_ACCESS_KEY"],
      cors, lifecycle: withDelete, subdomain: { enabled: true, previews_enabled: false },
    });
    await run(extra.fetchImpl);
    expect(extra.calls.some((c) => c.method === "PUT" && c.path === "/r2/buckets/ember-pics-prod/lifecycle")).toBe(true);
    expect(extra.state.lifecycle).toEqual(LIFECYCLE_RULES);
  });

  it("sameLifecycle: an extra action on an Ember rule differs; empty default actions do not", () => {
    const listed = LIFECYCLE_RULES.rules.map((r) => ({ ...r, storageClassTransitions: [] }));
    expect(sameLifecycle(LIFECYCLE_RULES.rules, listed)).toBe(true);
    expect(sameLifecycle(LIFECYCLE_RULES.rules, listed.map((r) => ({ ...r, deleteObjectsTransition: (r as { deleteObjectsTransition?: unknown }).deleteObjectsTransition ?? { condition: { type: "Age", maxAge: 86400 } } })))).toBe(false);
    expect(sameLifecycle(LIFECYCLE_RULES.rules, listed.map((r) => ({ ...r, storageClassTransitions: [{ condition: { type: "Age", maxAge: 86400 }, storageClass: "InfrequentAccess" }] })))).toBe(false);
    expect(sameLifecycle(LIFECYCLE_RULES.rules, undefined)).toBe(false);
  });

  it("sameRules: a subset match, lifecycle rules by id, extra or missing rules differ", () => {
    expect(sameRules(LIFECYCLE_RULES.rules, [...LIFECYCLE_RULES.rules].reverse())).toBe(true);
    expect(sameRules(LIFECYCLE_RULES.rules, [...LIFECYCLE_RULES.rules, { id: "theirs", enabled: true }])).toBe(false);
    expect(sameRules(LIFECYCLE_RULES.rules, LIFECYCLE_RULES.rules.slice(1))).toBe(false);
    expect(sameRules(CORS_RULES.rules, [{ ...CORS_RULES.rules[0], allowed: { ...CORS_RULES.rules[0]!.allowed, methods: ["GET"] } }])).toBe(false);
    expect(sameRules(CORS_RULES.rules, undefined)).toBe(false);
  });

  it("S3 credentials from the environment are uploaded as secrets", async () => {
    process.env.EMBER_R2_ACCESS_KEY_ID = "AKID-from-env";
    process.env.EMBER_R2_SECRET_ACCESS_KEY = "secret-from-env";
    const cf = fakeCloudflare({ workerExists: false, bucket: true, queue: true, consumer: false, notification: false });
    const { r, lines } = await run(cf.fetchImpl);
    const put = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-pics-prod")!;
    expect(put.metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: "secret_text", name: "EMBER_R2_ACCESS_KEY_ID", text: "AKID-from-env" },
        { type: "secret_text", name: "EMBER_R2_SECRET_ACCESS_KEY", text: "secret-from-env" },
      ]),
    );
    expect(r.files).toMatchObject({ mode: "s3", credentials: "provided" });
    expect(lines.join("\n")).not.toContain("secret-from-env");
  });

  it("creates a bucket-scoped API token when the Cloudflare token may (secret = sha256(value))", async () => {
    const cf = fakeCloudflare({ workerExists: false, bucket: true, queue: true, consumer: true, notification: true, canCreateTokens: true });
    const { r } = await run(cf.fetchImpl);
    const tok = cf.calls.find((c) => c.method === "POST" && c.path === "/tokens")!;
    expect(tok.json.policies[0].resources).toEqual({ "com.cloudflare.edge.r2.bucket.acc123_default_ember-pics-prod": "*" });
    const put = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/ember-pics-prod")!;
    expect(put.metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: "secret_text", name: "EMBER_R2_ACCESS_KEY_ID", text: "tok-id" },
        // sha256("tok-value")
        { type: "secret_text", name: "EMBER_R2_SECRET_ACCESS_KEY", text: createHash("sha256").update("tok-value").digest("hex") },
      ]),
    );
    expect(r.files).toMatchObject({ mode: "s3", credentials: "created" });
  });

  it("EMBER_FILES_MODE=proxy: no credential is made, one the Worker has stays, and direct mode gets one again (#1076)", async () => {
    const proxied = projectFrom(root, { ...config, environments: { prod: { vars: { EMBER_FILES_MODE: "proxy" } } } });
    const deployed = async (p: typeof project, secrets: string[]) => {
      const cf = fakeCloudflare({ workerExists: true, bucket: true, queue: true, consumer: true, notification: true, canCreateTokens: true, secrets: ["EMBER_STORAGE_SECRET", ...secrets] });
      const lines: string[] = [];
      const r = await deploy(p, { env: "prod", token: "t", fetch: cf.fetchImpl, prebuilt, registry: false, log: (l) => lines.push(l) });
      const { bindings, keep_bindings } = cf.calls.find((c) => c.method === "POST" && c.path === "/workers/scripts/ember-pics-prod/versions")!.metadata;
      return {
        files: [r.files!.mode, r.files!.credentials],
        tokens: cf.calls.filter((c) => c.path.startsWith("/tokens")).map((c) => c.method),
        sent: bindings.map((b: { name: string }) => b.name).filter((n: string) => /^EMBER_R2_.*KEY/.test(n)),
        kept: keep_bindings.includes("secret_text"),
        deleted: cf.calls.filter((c) => c.method === "DELETE").length,
        said: lines.find((l) => l.includes("proxy mode")),
      };
    };
    const KEYS = ["EMBER_R2_ACCESS_KEY_ID", "EMBER_R2_SECRET_ACCESS_KEY"];
    expect(await deployed(proxied, [])).toEqual({ files: ["proxy", "none"], tokens: [], sent: [], kept: true, deleted: 0, said: "  files: proxy mode (EMBER_FILES_MODE in ember.json; S3 credentials none)" });
    expect(await deployed(proxied, KEYS)).toEqual({ files: ["proxy", "kept"], tokens: [], sent: [], kept: true, deleted: 0, said: "  files: proxy mode (EMBER_FILES_MODE in ember.json; S3 credentials kept, not used)" });
    // Back to direct mode: the kept one signs again, and an environment without one gets its own.
    expect(await deployed(project, KEYS)).toMatchObject({ files: ["s3", "kept"], tokens: [], sent: [] });
    expect(await deployed(project, [])).toMatchObject({ files: ["s3", "created"], tokens: ["GET", "POST"], sent: KEYS });
    // The shell's pair goes up where it signs, and does not replace the Worker's own where nothing does.
    try {
      for (const k of KEYS) vi.stubEnv(k, "from-the-shell");
      expect(await deployed(proxied, KEYS)).toMatchObject({ files: ["proxy", "kept"], tokens: [], sent: [] });
      expect(await deployed(proxied, [])).toMatchObject({ files: ["proxy", "none"], tokens: [], sent: [] });
      expect(await deployed(project, KEYS)).toMatchObject({ files: ["s3", "provided"], tokens: [], sent: KEYS });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("dry run lists the files steps without API calls", async () => {
    const lines: string[] = [];
    const r = await deploy(project, { env: "prod", dryRun: true, prebuilt, registry: false, log: (l) => lines.push(l) });
    expect(r.plan.steps.map((s) => s.kind)).toEqual(["files-resources", "upload-script", "schedules", "subdomain", "files-wire", "registry"]);
    expect(lines.join("\n")).toContain("ensure R2 bucket ember-pics-prod (CORS, lifecycle) and queue ember-pics-prod-files");
  });

  it("ember dev binds a local R2 bucket", () => {
    const opts = miniflareOptions(project, prebuilt.build, { port: 8787, persist: false }) as any;
    const w = opts.workers?.[0] ?? opts;
    expect(JSON.stringify(w)).toContain("EMBER_FILES");
    expect(JSON.stringify(w)).toContain("http://127.0.0.1:8787");
  });

  it("ember dev runs with the deploy's compatibility flags: nodejs_als when ember.json has neither it nor nodejs_compat", () => {
    const flagsOf = (compatibilityFlags: string[] | undefined) => {
      const p = { ...project, config: { ...project.config, ...(compatibilityFlags ? { compatibilityFlags } : {}) } };
      const w = (miniflareOptions(p, prebuilt.build, { persist: false }) as unknown as { workers: Array<{ config?: { compatibilityFlags?: string[] }; compatibilityFlags?: string[] }> }).workers[0]!;
      return w.config?.compatibilityFlags ?? w.compatibilityFlags;
    };
    expect(flagsOf(undefined)).toEqual(["nodejs_compat"]);
    expect(flagsOf(["streams_enable_constructors"])).toEqual(["streams_enable_constructors", "nodejs_als"]);
  });
});
