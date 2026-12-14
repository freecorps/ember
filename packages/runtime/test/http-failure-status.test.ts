// What `POST /api/mutation` answers when the platform, not the caller, fails (R8's N = 8 re-run, attempt 1, its `se`
// step: 12 × `500 error code: 1101` and 3 × `401 invalid token` with valid JWTs; docs/spikes/remote/auth-shards-r8-results.md).
//
// Both cases are product findings reported by that investigation, not fixed in its slice. They are written as
// `it.fails`: each test states the answer the runtime should give, and passes today only because the runtime does not
// give it. When the fix lands, the `.fails` goes (the test then fails until it is removed: a reminder, not a silent pass).
//
// 1. An exception from the app Shard's RPC (an overloaded, reset or unreachable Durable Object: what Cloudflare's
//    stubs throw) is not caught in `worker.ts`'s `/api/mutation` branch: it escapes `fetch`, and Cloudflare answers
//    its own `500 error code: 1101`, with no JSON body, no `Retry-After`, and nothing for `onError`. Expected: a
//    structured, retryable 5xx (`{ ok: false, error: { code } }`).
// 2. A `sensitive` verify whose session check throws (the Auth DO's `lookupSession` RPC failed) is mapped to
//    `null` by the Worker's `verify` (`catch { return null }`), so the caller gets `401 unauthenticated "invalid
//    token"`: a client that signs out on a 401 signs a valid user out on an Auth DO hiccup. Fail-closed is right (the
//    mutation must not run); the status is not. Expected: a 503 that says the check could not be made.
import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, shardStub } from "./helpers.ts";

type Proto = { mutation: (...a: unknown[]) => Promise<unknown> };

describe("platform failures on POST /api/mutation (R8 re-run, attempt 1)", () => {
  it.fails("a Shard RPC that throws answers a structured 5xx, not an exception out of fetch (Cloudflare's 1101)", async () => {
    const shard = "org:rpc-throws";
    // Boot the shard, then make its `mutation` RPC throw for this test only (the prototype: RPC dispatches through it).
    const stub = shardStub(shard);
    const proto = await runInDurableObject(stub, (instance) => Object.getPrototypeOf(instance) as Proto);
    const original = proto.mutation;
    proto.mutation = async () => {
      throw new Error("injected: Durable Object reset because its code was updated");
    };
    let res: Response;
    try {
      res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer good:rpc" }, body: JSON.stringify({ fn: "auth:transfer", args: { amount: 1 }, shard }) });
    } finally {
      proto.mutation = original;
    }
    expect(res.status).toBeGreaterThanOrEqual(500);
    const body = (await res.json()) as { ok?: boolean; error?: { code?: unknown } };
    expect(body.ok).toBe(false);
    expect(typeof body.error?.code).toBe("string");
  });

  it.fails("a sensitive verify that cannot reach the session store answers 503, not 401 'invalid token'", async () => {
    const r = await api("mutation", { fn: "auth:transfer", args: { amount: 1 }, shard: "org:sensitive-unreachable" }, "unreachable:frank");
    expect(r.status).toBe(503);
    expect(r.body.ok).toBe(false);
  });

  it("today: the same two cases, as the runtime answers them", async () => {
    // (2) as measured in R8: 401 unauthenticated "invalid token".
    const r = await api("mutation", { fn: "auth:transfer", args: { amount: 1 }, shard: "org:sensitive-unreachable" }, "unreachable:frank");
    expect(r).toMatchObject({ status: 401, body: { ok: false, error: { code: "unauthenticated", message: "invalid token" } } });
    // (1): the exception leaves the Worker's fetch (workerd's test harness rethrows it; Cloudflare answers 1101).
    const shard = "org:rpc-throws-today";
    const stub = shardStub(shard);
    const proto = await runInDurableObject(stub, (instance) => Object.getPrototypeOf(instance) as Proto);
    const original = proto.mutation;
    proto.mutation = async () => {
      throw new Error("injected: Durable Object reset because its code was updated");
    };
    try {
      const out = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer good:rpc" }, body: JSON.stringify({ fn: "auth:transfer", args: { amount: 1 }, shard }) }).then(
        async (res) => ({ status: res.status, text: await res.text() }),
        (e: unknown) => ({ thrown: String(e) }),
      );
      // Either way, no structured answer: a rejection here, or a 500 without Ember's JSON body.
      if ("thrown" in out) expect(out.thrown).toContain("injected");
      else {
        expect(out.status).toBe(500);
        expect(out.text).not.toContain('"ok":false');
      }
    } finally {
      proto.mutation = original;
    }
  });
});
