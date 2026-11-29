// Key Transparency in `e2eeComponent` over the real engine, fourth round of PR 9 (CodeRabbit). A witness's submission
// bounds (`limits.epochs`, `updatesPerEpoch`, `linksPerUpdate`) are published in its policy and the install composes
// and relays under them; a witness that answers but not its `/policy` keeps a retry going until the policy comes; the
// relay's completion keeps a policy under the witness URL the relay used.
import { afterEach, describe, expect, it, vi } from "vitest";
import { witnessHttpHandler } from "../../src/kt/witness.ts";
import { ktUser, newWitness } from "../kt-world.ts";
import { as, GLOBAL, SECRET, world, type W } from "./kt-app.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const URL_ = "https://witness.test/v1";
const status = (w: W, logId: string) =>
  w.t.query(w.api.kt.status, { logId }, GLOBAL) as Promise<{ treeSize: number; pending: number; gate: string | null; relay: { status: string; reason?: string; retryAt?: number; mismatch?: string; witnessSize?: number } | null }>;

describe("the witness's submission bounds are published and honoured (CodeRabbit)", () => {
  it("a witness with updatesPerEpoch 1, epochs 1, linksPerUpdate 1: every epoch and submission fits, the log advances", async () => {
    const w = await world({ witnessUrl: URL_, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const tight = newWitness({ limits: { updatesPerEpoch: 1, epochs: 1, linksPerUpdate: 1 } });
    expect(await tight.witness.policy!()).toMatchObject({ epochsPerSubmission: 1, updatesPerEpoch: 1, linksPerUpdate: 1 });
    const handler = witnessHttpHandler(tight.witness, { base: "/v1", secret: SECRET });
    const submitted: { epochs: number; updates: number[] }[] = [];
    // Every `/submit` answer, asserted after the clock runs (the HTTP client turns a throw here into "unavailable").
    const answers: { status: number; body: string }[] = [];
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      const res = await handler(new Request(u, init));
      if (u.endsWith("/submit")) answers.push({ status: res.status, body: await res.clone().text() });
      return res;
    });
    // Three users at once (one batch would put them in one epoch), ana with two links (one step would carry both).
    const users = ["ana", "bob", "cara"].map((id) => ktUser(id, w.t.now()));
    for (const u of users) for (const l of u.chain.slice(0, u.id === "ana" ? 2 : 1)) await as(w, u.id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    for (let i = 0; i < 6; i++) {
      tight.clock.now = w.t.now() + 60_000;
      await w.t.advance(30_000);
    }
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.filter((x) => x.status !== 200)).toEqual([]);
    const st = await status(w, "users");
    expect(st).toMatchObject({ pending: 0, gate: null });
    // ana's two links in two epochs, bob and cara one each: four epochs of one update of one link.
    expect(st.treeSize).toBe(4);
    expect((await tight.witness.highest("users"))?.treeSize).toBe(4);
    for (let i = 0; i < 4; i++) {
      const sub = (await w.t.query(w.api.kt.submission, { logId: "users", fromSize: i }, GLOBAL)) as { epochs: { updates: { links: unknown[] }[] }[] };
      submitted.push({ epochs: sub.epochs.length, updates: sub.epochs.map((e) => e.updates.length) });
      expect(sub.epochs[0]!.updates[0]!.links).toHaveLength(1);
    }
    expect(submitted).toEqual(Array.from({ length: 4 }, () => ({ epochs: 1, updates: [1] })));
    // The operator sees that the witness is configured below the install (it composes smaller than configured): only
    // informative, since the batch adapts (`ok`, no retry chain of a `config`).
    expect(st.relay).toMatchObject({ status: "ok", mismatch: "epochsPerSubmission", witnessSize: 4 });
    expect(st.relay?.retryAt).toBeUndefined();
  }, 60_000);

  it("a witness bound below what one step needs (0) is refused at configuration", () => {
    for (const limits of [{ epochs: 0 }, { updatesPerEpoch: 0 }, { linksPerUpdate: 1.5 }]) expect(() => newWitness({ limits })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "witness", reason: "range" } }));
  });
});

describe("a witness that answers but not its policy (CodeRabbit)", () => {
  it("the relay retries the policy with backoff; once it comes, the gated batch publishes", async () => {
    const w = await world({ witnessUrl: URL_, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret: SECRET });
    let policyUp = false;
    let policyReads = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      if (u.endsWith("/policy")) {
        policyReads++;
        if (!policyUp) return Promise.resolve(new Response("oops", { status: 500 }));
      }
      return handler(new Request(u, init));
    });
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ktUser("ana", w.t.now()).chain[0] }, GLOBAL);
    await w.t.advance(1500);
    let st = await status(w, "users");
    expect(st).toMatchObject({ treeSize: 0, gate: "policy", pending: 1, relay: { status: "ok", reason: "policy" } });
    expect(typeof st.relay?.retryAt).toBe("number");
    // Still failing: the retry chain keeps going (no append meanwhile), slowly.
    await w.t.advance(10_000);
    const reads = policyReads;
    expect(reads).toBeGreaterThan(1);
    expect(reads).toBeLessThan(10);
    policyUp = true;
    w.clock.now = w.t.now() + 60_000;
    await w.t.advance(60_000);
    st = await status(w, "users");
    expect(st).toMatchObject({ treeSize: 1, gate: null, pending: 0, relay: { status: "ok" } });
    expect(st.relay?.reason).toBeUndefined();
    expect((await w.witness.highest("users"))?.treeSize).toBe(1);
  });
});

describe("kt.relayed keeps a policy under the witness URL the relay used (CodeRabbit)", () => {
  it("a late answer of a former witness never stands for the configured one", async () => {
    const w = await world({ witnessUrl: URL_, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    // No witness reachable: the batch stays gated on the policy.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ktUser("ana", w.t.now()).chain[0] }, GLOBAL);
    await w.t.advance(1500);
    expect(await status(w, "users")).toMatchObject({ treeSize: 0, gate: "policy" });
    const policy = await w.witness.policy!();
    // The relay read this policy from another witness (the configuration changed meanwhile): not this one's.
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, outcome: { status: "ok", witnessSize: 0, policy }, witnessUrl: "https://old-witness.test/v1" }, GLOBAL);
    await w.t.mutation(w.api.kt.publish, { logId: "users" }, GLOBAL);
    expect(await status(w, "users")).toMatchObject({ treeSize: 0, gate: "policy" });
    // Nor does it touch the configured witness's relay state: its status and scheduled retry stay.
    const before = (await status(w, "users")).relay;
    expect(before).toMatchObject({ status: "unavailable" });
    expect(typeof before?.retryAt).toBe("number");
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 7, outcome: { status: "ok", witnessSize: 9 }, witnessUrl: "https://old-witness.test/v1" }, GLOBAL);
    expect((await status(w, "users")).relay).toEqual(before);
    // From the configured witness: kept, and the gated batch resumes.
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, outcome: { status: "ok", witnessSize: 0, policy }, witnessUrl: URL_ }, GLOBAL);
    await w.t.advance(1500);
    expect(await status(w, "users")).toMatchObject({ treeSize: 1, gate: null, pending: 0 });
  });
  it("overlapping relays: a policy read earlier never replaces one read later, whichever completion lands last (CodeRabbit)", async () => {
    const w = await world({ witnessUrl: URL_, env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
    const policy = await w.witness.policy!();
    const strict = { ...policy, updatesPerEpoch: 1 };
    // The later read (stricter) completes first, then the earlier one (looser) lands.
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, outcome: { status: "ok", witnessSize: 0, policy: strict, policyReadAt: 2_000 }, witnessUrl: URL_ }, GLOBAL);
    await w.t.mutation(w.api.kt.relayed, { logId: "users", attempt: 0, outcome: { status: "ok", witnessSize: 0, policy, policyReadAt: 1_000 }, witnessUrl: URL_ }, GLOBAL);
    // The stricter bound is what the next batch composes by: two users, one update per epoch.
    for (const id of ["ana", "bob"]) await as(w, id).mutation(w.api.chain.appendUser, { link: ktUser(id, w.t.now()).chain[0] }, GLOBAL);
    await w.t.advance(1500);
    expect((await status(w, "users")).treeSize).toBe(2);
  });
});
