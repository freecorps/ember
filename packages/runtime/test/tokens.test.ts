// Routable tokens in workerd (docs/design/routing.md §2, #248): a shard mints, an HTTP action with no session finds the shard
// again, and a refused token reaches no Durable Object. The format's own tests: packages/server/test/tokens.test.ts.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { mintToken, type MintedToken } from "@freecorps/ember-server";
import { expectedTokenVectors, runTokenVectors } from "../../server/test/token-vectors.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { tokenKeysOf } from "../src/tokens.ts";
import { api } from "./helpers.ts";
import worker from "./worker.ts";

const SHARD = "tok:one";

/** One request through the Worker with every way to a Durable Object counted, over `vars` on the test env. */
async function post(path: string, body: string, vars: Record<string, unknown> = {}) {
  let objects = 0;
  const counted = Object.fromEntries(
    Object.entries(env).map(([k, b]) => [
      k,
      b && typeof (b as unknown as DurableObjectNamespace).idFromName === "function"
        ? new Proxy(b as object, {
            get(t, p) {
              if (p === "get" || p === "getByName") objects++;
              const x: unknown = Reflect.get(t, p, t);
              return typeof x === "function" ? x.bind(t) : x;
            },
          })
        : b,
    ]),
  );
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember.test${path}`, { method: "POST", body }), { ...counted, ...vars } as never, ctx);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: JSON.parse(text) as unknown, objects };
}

const mint = async (fn = "tokens:mint", kind: "mutation" | "action" = "mutation", shard = SHARD): Promise<MintedToken> => {
  const r = await api(kind, { fn, args: {}, shard });
  expect(r.body).toMatchObject({ ok: true });
  return r.body.value as MintedToken;
};
const vars = env as unknown as Record<string, unknown>;
const forShard = (shard: string, now: number, ttlMs: number | "never" = 60_000) => mintToken(tokenKeysOf(vars), { shard, component: "", now }, { purpose: "invite", ttlMs });

const points: string[] = [];
afterEach(() => {
  setMetricsSink(null);
  points.length = 0;
});
const sink = () => setMetricsSink({ writeDataPoint: (p) => void (p?.blobs?.[4] === "token" && points.push(JSON.stringify(p))) });

describe("ctx.tokens", () => {
  it("the pinned vectors are the same in workerd", () => {
    expect(runTokenVectors()).toEqual(expectedTokenVectors());
  });

  it("a token minted in a mutation, or in an action, leads an HTTP action to its shard", async () => {
    for (const t of [await mint(), await mint("tokens:mintInAction", "action")]) {
      const r = await post("/t/accept", t.token);
      expect(r).toMatchObject({ status: 200, body: { ok: true, shard: SHARD, hash: t.hash, expiresAt: t.expiresAt } });
      expect(r.objects).toBeGreaterThan(0);
      const { body } = await api("query", { fn: "messages:list", args: { channel: "t" }, shard: SHARD });
      expect(JSON.stringify(body)).toContain(t.hash);
      expect(JSON.stringify(body)).not.toContain(t.token);
    }
  });

  it("a refused token makes no Durable Object request, and is counted without being shown", async () => {
    sink();
    const { token } = await mint();
    const flipped = token.slice(0, 40) + (token[40] === "A" ? "B" : "A") + token.slice(41);
    const inTally = (await mint("tokens:mintInTally")).token;
    const now = Date.now();
    const refused: Array<[string, string, number, string, string, Record<string, unknown>?]> = [
      ["not a token", "", 404, "invalid", "invalid"],
      ["not a token either", "x".repeat(5000), 404, "invalid", "invalid"],
      ["one byte changed", flipped, 404, "invalid", "invalid"],
      ["cut short", token.slice(0, -1), 404, "invalid", "invalid"],
      ["a component's", inTally, 404, "invalid", "invalid"],
      ["of another shard kind", forShard("org:a", now).token, 404, "invalid", "invalid"],
      ["expired", forShard(SHARD, now - 120_000).token, 410, "expired", "expired"],
      ["of a secret that was deleted", token, 404, "invalid", "invalid", { EMBER_TOKEN_SECRET: undefined, EMBER_TOKEN_SECRET_R1: "another-secret-of-at-least-32-bytes" }],
      ["of a rotation this Worker does not know", mintToken(tokenKeysOf({ EMBER_TOKEN_SECRET_R3: "another-secret-of-at-least-32-bytes" }), { shard: SHARD, component: "", now }, { purpose: "invite", ttlMs: "never" }).token, 404, "invalid", "ahead"],
    ];
    for (const [what, body, status, reason, counted, over] of refused) {
      points.length = 0;
      const r = await post("/t/accept", body, over);
      expect(r, what).toEqual({ status, body: { ok: false, reason }, objects: 0 });
      expect(points.map((p) => (JSON.parse(p) as { blobs: string[] }).blobs[5]), what).toEqual([counted]);
      if (body) expect(points.join(), what).not.toContain(body.slice(4));
    }
  });

  it("a rotated secret keeps older tokens working", async () => {
    const { token } = await mint();
    expect(await post("/t/accept", token, { EMBER_TOKEN_SECRET_R1: "another-secret-of-at-least-32-bytes" })).toMatchObject({ status: 200 });
  });

  it("an HTTP action cannot mint, and a Worker without a secret verifies nothing", async () => {
    expect(await post("/t/mint", "")).toMatchObject({ status: 500, objects: 0 });
    const { token } = await mint();
    expect(await post("/t/accept", token, { EMBER_TOKEN_SECRET: undefined })).toMatchObject({ status: 500, objects: 0 });
  });

  it("only `EMBER_ENV = local` has a secret of its own", () => {
    expect(tokenKeysOf({ EMBER_ENV: "local" }).newest).toBe(0);
    for (const e of ["dev", "production", "LOCAL", undefined]) expect(() => tokenKeysOf({ EMBER_ENV: e })).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
    expect(() => tokenKeysOf({ EMBER_ENV: "local", EMBER_TOKEN_SECRET: "short" })).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
  });
});
