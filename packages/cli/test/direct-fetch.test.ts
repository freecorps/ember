// The CLI's requests to a deployment carry its admin token (or another credential): none follows a redirect (#749).
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { directFetch } from "../src/direct-fetch.ts";
import { claimsVersionWarnings } from "../src/deploy/claims.ts";
import { versionDirectoryReader } from "../src/deploy/directory.ts";
import { directoryShards, e2eeDeployGuard, preflightSupport } from "../src/deploy/preflight.ts";
import { readReplicasPause, readReplicasStatus } from "../src/deploy/replicas.ts";
import { adminCall } from "../src/e2ee.ts";
import { envGet } from "../src/env.ts";
import { filesOrphans } from "../src/files.ts";
import { AdminClient } from "../src/import-convex.ts";
import { ConvexStream } from "../src/import-convex-delta.ts";
import { adminRun } from "../src/migrations.ts";
import { runtimeAhead } from "../src/restore.ts";
import { waitForShards } from "../src/deploy/wait.ts";
import { uploadSourceMaps } from "../src/sentry.ts";
import { adminRequest } from "../src/shards.ts";

const url = "https://app.example";
const SECRET = "SECRET";
/** A 307 that would pass for an answer; `followed`: that answer itself, from where it led. */
function redirecting(followed = false) {
  const asked: Array<RequestInit | undefined> = [];
  const body = JSON.stringify({ ok: true, value: SECRET, shards: [], features: [], tables: {}, missing: [], [SECRET]: 1 });
  const f = (async (_: unknown, init?: RequestInit) => {
    asked.push(init);
    if (followed) return Object.defineProperty(new Response(body), "redirected", { value: true });
    return new Response(body, { status: 307, headers: { location: `https://elsewhere.test/a?token=${SECRET}` } });
  }) as typeof fetch;
  return { f, asked };
}
const IS = /HTTP 307: a redirect to https:\/\/elsewhere\.test, not an answer of (the deployment|Convex)/;
const maps = () => {
  const dir = mkdtempSync(join(tmpdir(), "ember-maps-"));
  writeFileSync(join(dir, "a.js"), "x\n//# sourceMappingURL=a.js.map\n");
  writeFileSync(join(dir, "a.js.map"), JSON.stringify({ version: 3, sources: [], mappings: "" }));
  return dir;
};

const o = { url, adminToken: "t" };
describe.each<[string, (fetch: typeof globalThis.fetch) => Promise<unknown>]>([
  ["a function run with the admin token", (fetch) => adminRun({ ...o, fetch }, "a:b", {}, "global:main")],
  ["e2ee migrate", (fetch) => adminCall({ ...o, fetch }, "a:b", {}, "global:main")],
  ["env get --reveal", (fetch) => envGet({ client: { request: async () => ({ success: true, status: 200, result: [{ name: "X" }], errors: [] }), call: async () => [{ name: "X" }] } as never, project: { config: { environments: { prod: {} } } } as never, env: "prod", worker: "w" }, "X", { reveal: true, ...o, fetch })],
  ["files orphans", (fetch) => filesOrphans({ ...o, fetch, log: () => {} } as never)],
  ["ember import", (fetch) => new AdminClient({ ...o, fetch } as never).call("POST", "/api/_ember/import", {})],
  ["the import from Convex, with its deploy key", (fetch) => new ConvexStream(url, "key", fetch).get("/api/list_snapshot", {})],
  ["the catalog of shards", (fetch) => directoryShards({ ...o, fetch })],
  ["the deploy's preflight", (fetch) => preflightSupport({ ...o, fetch })],
  // The deploy goes on without these when nothing answers, and so must not take a redirect for that.
  ["the replicas' status", (fetch) => readReplicasStatus({ ...o, env: "prod", fetch })],
  ["the replicas' pause", (fetch) => readReplicasPause({ ...o, env: "prod", fetch })],
  // Not "not there yet": no second look, and no time that runs out.
  ["the wait for the shards", (fetch) => waitForShards({ ...o, fetch, expectedVersion: "v", sleep: async () => {}, timeoutMs: 1, log: () => {} })],
  ["the deploy's guard of .e2ee() tables", (fetch) => e2eeDeployGuard({ ...o, fetch, schema: { version: "v" }, log: () => {} })],
  ["the commands over shards", (fetch) => adminRequest({ ...o, fetch }, "GET", "/api/_ember/status")],
  ["sentry sourcemaps upload", (fetch) => uploadSourceMaps(maps(), { url, token: "t", release: "r", fetch, log: () => {} } as never)],
])("%s", (_, ask) => {
  it("fails, and says it was a redirect: asked once, with nothing of the answer", async () => {
    const { f, asked } = redirecting();
    const e = (await ask(f).then(() => new Error("answered"), (x: unknown) => x)) as Error;
    expect(e.message).toMatch(IS);
    expect(String(e)).not.toContain(SECRET);
    expect(asked.map((i) => i?.redirect)).toEqual(["manual"]);
  });

  it("followed by a custom fetch: no answer either, and not asked again", async () => {
    const { f, asked } = redirecting(true);
    await expect(ask(f)).rejects.toThrow(/^(?:(?!HTTP).)*a redirect, not an answer of/);
    expect(asked).toHaveLength(1);
  });
});

describe("reads whose failure is an answer of its own", () => {
  it.each<[string, (fetch: typeof globalThis.fetch) => Promise<unknown>, unknown]>([
    ["the claims version", (fetch) => claimsVersionWarnings({ ...o, fetch, refresh: {} as never }), [expect.stringMatching(IS)]],
    ["a version's directory", (fetch) => versionDirectoryReader({ worker: "w", url: async () => url, adminToken: "t", fetch })("v1"), { error: expect.stringMatching(IS) }],
    ["the runtime's age", (fetch) => runtimeAhead({ ...o, fetch }, "global:main"), null],
  ])("%s", async (_, ask, is) => {
    const { f, asked } = redirecting();
    expect(await ask(f)).toEqual(is);
    expect(asked.map((i) => i?.redirect)).toEqual(["manual"]);
  });
});

it("its error has the redirect's status, or 0 when it was followed; any other answer passes", async () => {
  await expect(directFetch(redirecting().f)(url)).rejects.toMatchObject({ status: 307 });
  await expect(directFetch(redirecting(true).f)(url)).rejects.toMatchObject({ status: 0 });
  expect((await directFetch((async () => new Response("no", { status: 404 })) as typeof fetch)(url)).status).toBe(404);
});

it("every request of the CLI goes through it, or has a `redirect` of its own", () => {
  const src = new URL("../src/", import.meta.url);
  const own = ["direct-fetch.ts", "deploy/cf.ts"];
  const bare = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !own.includes(f) && !f.startsWith("migrate/"))
    .flatMap((f) => readFileSync(new URL(f, src), "utf8").split("\n").flatMap((l, i) => (/\?\? (?:globalThis\.)?fetch\)?\(|\?\? fetch;|await fetch\(/.test(l) && !/^\s*(?:\/\/|\*)/.test(l) ? [`${f}:${i + 1}`] : [])));
  expect(bare).toEqual([]);
});
