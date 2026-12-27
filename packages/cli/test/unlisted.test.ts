// An answer of the Cloudflare API that says it went well and has no list: it could not be read, and is never "there is none".
// (The deploy's own reads: directory-deploy.test.ts, "an answer that went well without its list".)
import { expect, it } from "vitest";
import { CfClient, UnlistedError } from "../src/deploy/cf.ts";
import { fetchCurrentState } from "../src/deploy/index.ts";
import { deleteEnvQueue } from "../src/deploy/partitions.ts";
import { deployDashboard } from "../src/dashboard.ts";
import { ensureAccessApp } from "../src/access.ts";
import { findDatabase } from "../src/registry.ts";
import { checkOwner } from "../src/destroy.ts";
import { secretNames as envSecrets } from "../src/env.ts";
import { cloudflareHistory, deployments } from "../src/directory-losses.ts";
import { putNewSecret, secretNames } from "../src/worker-secrets.ts";

const asked: string[] = [];
/** An account whose every answer went well and has `result`. */
const client = (result?: unknown) =>
  new CfClient({
    accountId: "acc",
    token: "t",
    fetch: (async (_input: unknown, init?: RequestInit) => (asked.push(init?.method ?? "GET"), Response.json({ success: true, errors: [], ...(result === undefined ? {} : { result }) }))) as typeof fetch,
  });
/** `c`, with the deployments of its Worker in the answer. */
const listing = (c: CfClient): CfClient => {
  const request = c.request.bind(c);
  c.request = (async (method: string, path: string) => (path.endsWith("/deployments") ? { success: true, status: 200, errors: [], result: { deployments: [] } } : request(method, path))) as typeof c.request;
  return c;
};
const project = { config: { project: "chat" }, root: "/nowhere", configPath: "/nowhere/ember.json" } as never;

it.each<[string, (c: CfClient) => Promise<unknown>]>([
  ["the secrets that `ember keys rotate` goes by", (c) => secretNames(c, "w")],
  ["those of `ember env`", (c) => envSecrets({ client: c, worker: "w", env: "prod", project } as never)],
  ["the deployments", (c) => deployments(c, "w")],
  ["the deployments' history", (c) => cloudflareHistory(c, "w")],
  ["the dashboard's settings: without them a deploy drops its Access and its admins", (c) => deployDashboard(c, { registry: {} as never, name: "d", build: { code: "", bytes: 0 } as never, log: () => {} })],
])("stops at %s", async (_, read) => {
  for (const result of [undefined, null]) {
    asked.length = 0;
    await expect(read(client(result))).rejects.toThrow(UnlistedError);
    expect(asked.every((m) => m === "GET")).toBe(true);
  }
});

const access = (c: CfClient) => ensureAccessApp(c, { host: "d.test", name: "d", team: "t.cloudflareaccess.com", emails: ["a@b.test"], log: () => {} });
it("the Access applications: stops without a list, and `null` is an account that has none", async () => {
  await expect(access(client())).rejects.toThrow(UnlistedError);
  const c = client();
  const made: string[] = [];
  c.call = (async (method: string, path: string) => (method === "GET" ? null : (made.push(path), { id: "a", aud: "x" }))) as typeof c.call;
  expect(await access(c)).toMatchObject({ id: "a", created: true });
  expect(made).toEqual(["/access/apps", "/access/apps/a/policies"]);
});

it.each<[string, (c: CfClient) => Promise<unknown>, string]>([
  ["a Worker's secrets", (c) => secretNames(c, "ember-chat-prod"), "`wrangler secret put PLACEHOLDER --name ember-chat-prod`"],
  ["its deployments", (c) => deployments(c, "ember-chat-prod"), "`wrangler secret put PLACEHOLDER --name ember-chat-prod`"],
  ["the databases", (c) => findDatabase(c, "ember-registry"), "`wrangler d1 create ember-registry`"],
  ["the namespaces", (c) => fetchCurrentState(listing(c), "ember-chat-prod"), "deploy any Worker with a Durable Object class to it"],
])("names the way on when there is really nothing to list: %s", async (_, read, step) => {
  await expect(read(client(null))).rejects.toThrow(`${step}, then run the command again`);
});

it("a write that failed is not known to be refused when the secrets came without their list", async () => {
  const c = client();
  c.call = (async (method: string) => {
    if (method === "PUT") throw new Error("502");
    return undefined;
  }) as typeof c.call;
  expect(await putNewSecret(c, "w", "S", "x")).toMatchObject({ state: "unknown" });
});

it("`ember destroy` deletes nothing of a Worker whose bindings, or a queue whose consumers, are not in the answer", async () => {
  await expect(checkOwner(client({}), project, "prod", "ember-chat-prod")).rejects.toThrow(/without its bindings.* Nothing was deleted/s);
  asked.length = 0;
  expect(await deleteEnvQueue(client(), { queue_id: "q", queue_name: "n" }, "w")).toEqual({ deleted: false, reason: "its consumers could not be read (the answer has none)" });
  expect(asked).toEqual(["GET"]);
});
