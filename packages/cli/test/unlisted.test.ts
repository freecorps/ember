// An answer of the Cloudflare API that says it went well and has no list: it could not be read, and is never "there is none".
// (The deploy's own reads: directory-deploy.test.ts, "an answer that went well without its list".)
import { expect, it } from "vitest";
import { CfClient, UnlistedError } from "../src/deploy/cf.ts";
import { deleteEnvQueue } from "../src/deploy/partitions.ts";
import { deployDashboard } from "../src/dashboard.ts";
import { ensureAccessApp } from "../src/access.ts";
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
const project = { config: { project: "chat" }, root: "/nowhere", configPath: "/nowhere/ember.json" } as never;

it.each<[string, (c: CfClient) => Promise<unknown>]>([
  ["the secrets that `ember keys rotate` goes by", (c) => secretNames(c, "w")],
  ["those of `ember env`", (c) => envSecrets({ client: c, worker: "w", env: "prod", project } as never)],
  ["the deployments", (c) => deployments(c, "w")],
  ["the deployments' history", (c) => cloudflareHistory(c, "w")],
  ["the dashboard's settings: without them a deploy drops its Access and its admins", (c) => deployDashboard(c, { registry: {} as never, name: "d", build: { code: "", bytes: 0 } as never, log: () => {} })],
  ["the Access applications", (c) => ensureAccessApp(c, { host: "d.test", name: "d", team: "t.cloudflareaccess.com", emails: ["a@b.test"], log: () => {} })],
])("stops at %s", async (_, read) => {
  for (const result of [undefined, null]) {
    asked.length = 0;
    await expect(read(client(result))).rejects.toThrow(UnlistedError);
    expect(asked.every((m) => m === "GET")).toBe(true);
  }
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
