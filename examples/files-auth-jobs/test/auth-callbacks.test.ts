// `onShard` of `@freecorps/ember-auth` (#1046): a callback of Better Auth, in the Auth object, calls the app's functions in a shard.
import { env, SELF } from "cloudflare:test";
import { onShard } from "@freecorps/ember-auth";
import { describe, expect, it } from "vitest";
import { testingRef } from "./refs.ts";

const post = (path: string, body: unknown) =>
  SELF.fetch(`http://localhost:8787/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:8787" }, body: JSON.stringify(body) });
const at = (org: string) => onShard(env as unknown as Record<string, unknown>, `org:${org}`);

describe("onShard, from a callback of auth.config.ts", () => {
  it("sendResetPassword queues its mail with an internal mutation of the app", async () => {
    const email = `reset-${crypto.randomUUID()}@example.com`;
    expect((await post("sign-up/email", { name: "Ana", email, password: "correct horse battery" })).status).toBe(200);
    const asked = await post("request-password-reset", { email, redirectTo: "http://localhost:8787/reset" });
    expect(await asked.json()).toMatchObject({ status: true });
    const mine = (await at("mails").runQuery(testingRef.resets, { org: "mails" })).filter((r) => r.to === email);
    expect(mine).toEqual([{ to: email, token: expect.stringMatching(/^.{16,}$/) }]);
  });

  it("a key: once, and the later calls get its answer; without one, each call runs", async () => {
    const org = crypto.randomUUID();
    const queue = (token: string, o?: { key: string }) => at(org).runMutation(testingRef.queueReset, { org, to: "ana@example.com", token }, o);
    expect(await queue("t1", { key: "t1" })).toEqual({ queued: 1 });
    expect(await queue("t1", { key: "t1" })).toEqual({ queued: 1 });
    expect(await queue("t2", { key: "t2" })).toEqual({ queued: 2 });
    expect(await queue("t2")).toEqual({ queued: 3 });
    // Of the function too: the same key for another one is another call.
    expect(await at(org).runMutation(testingRef.refuse, { org, times: 0 }, { key: "t1" })).toBe(1);
  });

  it("what the function throws comes out, and a call that threw runs again under its key", async () => {
    const org = crypto.randomUUID();
    const call = () => at(org).runMutation(testingRef.refuse, { org, times: 1 }, { key: "k" });
    await expect(call()).rejects.toMatchObject({ code: "Busy", message: "not now", data: { n: 1 } });
    expect(await call()).toBe(2);
    expect(await call()).toBe(2);
  });

  it("refused: a name that is no shard, another shard's function, a key that is none", async () => {
    const args = { org: "x", to: "a", token: "t" };
    await expect(onShard(env as unknown as Record<string, unknown>, "mails").runMutation(testingRef.queueReset, args)).rejects.toMatchObject({ code: "bad_shard" });
    await expect(onShard(env as unknown as Record<string, unknown>, "global:main").runMutation(testingRef.queueReset, args)).rejects.toMatchObject({ code: "WrongShard" });
    await expect(at("x").runMutation(testingRef.resets as never, { org: "x" } as never)).rejects.toMatchObject({ code: "InvalidFunction" });
    for (const key of ["", "k".repeat(513)]) await expect(at("x").runMutation(testingRef.queueReset, args, { key })).rejects.toMatchObject({ code: "ValidationError" });
  });
});
