// The refusals of the real `POST /api/mutation` against `NOTHING_WRITTEN` (http-mutation.ts): each one that the list calls
// "nothing was written" is given by the runtime with that status, and wrote nothing. What the runtime answers with
// anything else, a code that a later one adds included, is an unknown outcome.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { httpOutcome } from "../../src/http-mutation.ts";
import { auth, orgLimit } from "./worker.ts";

const shard = `org:outcome-${crypto.randomUUID()}`;
const post = async (body: unknown, token?: string) => {
  const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: typeof body === "string" ? body : JSON.stringify(body) });
  const { ok, error } = (await res.json()) as { ok: boolean; error?: { code?: string; kind?: string } };
  return { ok, code: error?.code, status: res.status, outcome: httpOutcome(res.status, { ok, error }) };
};
const send = (args: object, more: object = {}) => ({ fn: "messages:send", args, shard, ...more });
const rows = async () => ((await (await SELF.fetch("http://ember/api/query", { method: "POST", body: JSON.stringify({ fn: "typed:count", args: { channel: "c" }, shard }) })).json()) as { value: number }).value;

const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
type Proto = { mutation(...a: unknown[]): Promise<unknown> };
const proto = () => runInDurableObject(ns.get(ns.idFromName(shard)), (i) => Object.getPrototypeOf(i) as Proto);
const undo: Array<() => void> = [];
afterEach(() => {
  auth.down = false;
  while (undo.length) undo.pop()!();
  vi.restoreAllMocks();
});
/** The shard's `mutation` for the rest of the test. */
async function mutation(f: (run: () => Promise<unknown>) => Promise<unknown>) {
  const p = await proto();
  const original = p.mutation;
  p.mutation = function (this: unknown, ...a: unknown[]) {
    return f(() => original.apply(this, a));
  };
  undo.push(() => (p.mutation = original));
}

it("refused before or instead of a commit: rejected, and nothing is written", async () => {
  const cases: Array<[number, string, unknown, string?]> = [
    [400, "bad_request", "{"],
    [400, "bad_request", { args: {}, shard }],
    [400, "bad_request", send([] as never)],
    [400, "bad_shard", { fn: "messages:send", args: {}, shard: "nope" }],
    [401, "unauthenticated", send({ channel: "c", body: "x" }), "bad:ana"],
    [403, "shard_refused", { ...send({ channel: "c", body: "x" }), shard: "room:of-eve" }, "good:ana"],
    [413, "too_large", `{"fn":"messages:send","args":{"body":"${"x".repeat(17 * 1024 * 1024)}"}}`],
    [400, "ValidationError", send({ channel: "c" })],
    [400, "Error", send({ channel: "c", body: "fail" })],
    [400, "FunctionNotFound", { fn: "messages:nope", args: {}, shard }],
    [400, "InvalidFunction", { fn: "messages:list", args: { channel: "c" }, shard }],
    // `defineErrors`, thrown after it wrote.
    [400, "Quota", { fn: "typed:quota", args: { channel: "c" }, shard }],
  ];
  for (const [status, code, body, token] of cases) expect(await post(body, token)).toEqual({ ok: false, code, status, outcome: "rejected" });
  orgLimit.open = false;
  undo.push(() => (orgLimit.open = true));
  expect(await post({ ...send({ channel: "c", body: "x" }), shard: "room:shop-1" })).toEqual({ ok: false, code: "shard_rate_limited", status: 429, outcome: "rejected" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  auth.down = true;
  expect(await post(send({ channel: "c", body: "x" }), "good:ana")).toEqual({ ok: false, code: "auth_unavailable", status: 503, outcome: "rejected" });
  auth.down = false;
  // Inject the range engine's refusal at the shard boundary until the public opt-in lands.
  await mutation(async () => ({ ok: false, error: { code: "SplitSql", message: "ctx.db.sql is unavailable on a split shard" } }));
  expect(await post(send({ channel: "c", body: "x" }))).toEqual({ ok: false, code: "SplitSql", status: 400, outcome: "rejected" });
  undo.pop()!();
  // The registration gate of the `buckets` layout (catalog §5): the Worker answers it with 503.
  await mutation(async () => ({ ok: false, error: { code: "Unavailable", message: "not registered yet; nothing was written" }, gate: { retryAfterMs: 1000 } }));
  expect(await post(send({ channel: "c", body: "x" }))).toEqual({ ok: false, code: "Unavailable", status: 503, outcome: "rejected" });
  expect(await rows()).toBe(0);
});

it("the shard fails after the commit: unknown, whether the platform or its own code failed; and so is a code it does not know", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let n = await rows();
  for (const [status, code, thrown] of [
    [503, "unavailable", Object.assign(new Error("injected: the object was reset"), { retryable: true })],
    [500, "internal", Object.assign(new Error("injected: a bug"), { remote: true })],
  ] as const) {
    await mutation(async (run) => (await run(), Promise.reject(thrown)));
    expect(await post(send({ channel: "c", body: "x" }))).toEqual({ ok: false, code, status, outcome: "unknown" });
    undo.pop()!();
    expect(await rows()).toBe(++n);
  }
  await mutation(async (run) => (await run(), { ok: false, error: { code: "SomethingNew", message: "of a later runtime" } }));
  expect(await post(send({ channel: "c", body: "x" }))).toEqual({ ok: false, code: "SomethingNew", status: 400, outcome: "unknown" });
});
