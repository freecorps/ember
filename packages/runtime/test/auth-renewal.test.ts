// `{t:"auth"}` with a refreshed token of the same identity and claims (only `exp`/`iat`/`nbf`/`jti` differ): the
// shard swaps the token and runs nothing (no re-run, no snapshot); other claims, another identity, or a socket that
// missed patches while expired still re-evaluate every subscription.
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/protocol.ts";
import { api, connect, expiryGuard, hello, is, shardStub, sleep, type Client } from "./helpers.ts";

type Snap = Extract<ServerMessage, { t: "snap" }>;
const FEATURES = ["rowdiff", "vdiff", "ident", "query", "ack", "batch"];

let seq = 0;
/** Barrier: every frame the shard sent this socket before now has arrived (one socket's frames run in order). */
async function settle(c: Client) {
  const qid = `b${++seq}`;
  c.send({ t: "q", qid, fn: "auth:whoami", args: {} });
  return c.waitFor<Extract<ServerMessage, { t: "qres" }>>((m) => m.t === "qres" && m.qid === qid, 5000);
}

const rowsRead = async (shard: string) => {
  const sql = (await shardStub(shard).inspect()).sql;
  return (["select", "insert", "update", "delete", "other"] as const).reduce((a, k) => a + sql[k][1]!, 0);
};

async function subscribed(shard: string, token: string) {
  const c = await connect(shard);
  await hello(c, crypto.randomUUID(), token, FEATURES);
  for (let i = 0; i < 5; i++) {
    c.send({ t: "sub", qid: i, fn: "messages:list", args: { channel: `r${i}` } });
    await c.waitFor<Snap>(is("snap", (m) => m.qid === i));
  }
  c.send({ t: "sub", qid: "me", fn: "auth:whoami", args: {} });
  await c.waitFor<Snap>(is("snap", (m) => m.qid === "me"));
  return c;
}

describe("auth renewal on a socket", () => {
  it("same identity and claims (a later iat/exp): no re-run, no snapshot, no rows read; patches keep flowing", async () => {
    const shard = "renew:same";
    const c = await subscribed(shard, "sess:dan:s1:100");
    await settle(c);
    // Baseline: what a barrier alone costs (inspect() reads rows itself; its first call on an instance also checks
    // once that the outbox table exists, so it is warmed up first).
    await rowsRead(shard);
    let read0 = await rowsRead(shard);
    await settle(c);
    const barrier = (await rowsRead(shard)) - read0;
    const before = await shardStub(shard).inspect();
    read0 = await rowsRead(shard);
    c.send({ t: "auth", token: "sess:dan:s1:200" });
    await settle(c);
    const renewal = (await rowsRead(shard)) - read0;
    const after = await shardStub(shard).inspect();
    expect(c.frames.filter((m) => m.t === "snap" || m.t === "err")).toEqual([]);
    expect(after.stats.authRenewals - before.stats.authRenewals).toBe(1);
    expect(after.stats.reruns - before.stats.reruns).toBe(0);
    expect(after.stats.identityRuns - before.stats.identityRuns).toBe(0);
    // Nothing but the barrier read a row.
    expect(renewal).toBe(barrier);
    // The subscriptions are live under the renewed token.
    expect((await api("mutation", { fn: "messages:send", args: { channel: "r2", body: "after" }, shard })).body.ok).toBe(true);
    expect(await c.waitFor(is("patch"))).toMatchObject({ changes: [{ qid: 2 }] });
    c.close();
  });

  it("an exp-only renewal is a renewal too; its new exp is the one enforced", async () => {
    const shard = "renew:exp";
    // Set up under a token that does not expire (#330). Then two renewals: to a token with an `exp` 30 s away, which
    // outlives any gap between two frames, and right behind it the exp-only renewal (only `exp` differs) to 60 s.
    const c = await subscribed(shard, "good:erin");
    c.send({ t: "auth", token: "soon:erin:30000" });
    c.send({ t: "auth", token: "soon:erin:60000" });
    await settle(c);
    // A renewal: no re-run, no snapshot, nothing refused; frames still run under the renewed token.
    expect(c.frames.filter((m) => m.t === "snap")).toEqual([]);
    expect(c.frames.filter((m) => m.t === "err" || m.t === "authExpired")).toEqual([]);
    expect((await settle(c)).ok).toBe(true);
    // Its new exp is the one enforced: one more exp-only renewal, to a token that expires shortly after it is verified,
    // and frames are refused once it has, although the previous token had 60 s left. Observed, not slept through.
    const SHORT = "soon:erin:300";
    c.send({ t: "auth", token: SHORT });
    const overdue = expiryGuard(SHORT, "a frame refused after the renewed token's expiry");
    for (;;) {
      overdue();
      const r = await settle(c);
      expect(c.frames.filter((m) => m.t === "snap" || m.t === "err")).toEqual([]); // a renewal again: nothing re-ran
      if (!r.ok) {
        expect(r.error).toMatchObject({ code: "auth_expired" });
        await c.waitFor(is("authExpired"));
        break;
      }
      await sleep(25); // the poll's pace; correctness never depends on it
    }
    c.close();
  });

  it("other claims (another org) or another subject re-evaluate every subscription", async () => {
    const shard = "renew:claims";
    const c = await subscribed(shard, "org:fay:a");
    c.send({ t: "auth", token: "org:fay:b" });
    for (let i = 0; i < 5; i++) await c.waitFor<Snap>(is("snap", (m) => m.qid === i));
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "me"))).toMatchObject({ value: "fay" });
    c.send({ t: "auth", token: "org:gus:b" });
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "me"))).toMatchObject({ value: "gus" });
    c.close();
  });

  it("auth frames back to back: each one compares with the identity the previous one left, not the original", async () => {
    const shard = "renew:pipelined";
    const c = await subscribed(shard, "org:fay:a");
    // Sent together: the second has the original claims but follows a switch to gus, so it is not a renewal.
    c.send({ t: "auth", token: "org:gus:a" });
    c.send({ t: "auth", token: "org:fay:a" });
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "me"))).toMatchObject({ value: "gus" });
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "me"))).toMatchObject({ value: "fay" });
    expect((await settle(c)).ok).toBe(true);
    c.close();
  });

  it("a socket whose token expired (patches withheld) gets every snapshot again, even with the same claims", async () => {
    const shard = "renew:expired";
    // Set up under a token that does not expire, then renewed (same subject and claims) to one that expires shortly
    // after it is verified: only the expiry is timed (#330). The expiry is observed: each commit reaches the socket as
    // its patch while the token lives; the first one after it expires is withheld and the socket told `authExpired`.
    const c = await subscribed(shard, "good:hal");
    const SHORT = "soon:hal:300";
    c.send({ t: "auth", token: SHORT });
    const overdue = expiryGuard(SHORT, "authExpired in place of a patch after the token's expiry");
    // The loop stops committing at the first withheld patch: exactly one commit after the expiry. `committed` is what
    // the mutations' answers say landed; `live`, what reached the socket as patches.
    const committed: string[] = [];
    const live: string[] = [];
    for (let i = 0; ; i++) {
      overdue();
      const body = `missed ${i}`;
      // A commit while expired (the last one): its patch is withheld and the socket is told `authExpired`.
      expect((await api("mutation", { fn: "messages:send", args: { channel: "r1", body }, shard })).body.ok).toBe(true);
      committed.push(body);
      const m = await c.waitFor((f) => f.t === "patch" || f.t === "authExpired");
      expect(c.frames.filter((f) => f.t === "err")).toEqual([]); // the renewal was accepted
      if (m.t === "authExpired") break;
      expect(m).toMatchObject({ changes: [{ qid: 1 }] });
      live.push(body);
      await sleep(25); // the poll's pace; correctness never depends on it
    }
    // Every commit before the expiry was patched; the one after it was withheld.
    expect(committed).toEqual([...live, `missed ${live.length}`]);
    c.send({ t: "auth", token: "soon:hal:60000" });
    const snap = await c.waitFor<Snap>(is("snap", (m) => m.qid === 1));
    // Every frame sent before the snapshot has arrived (frames are ordered per socket): no patch after `authExpired`.
    expect(c.frames.filter((f) => f.t === "patch")).toEqual([]);
    expect(((snap as { value?: Array<{ body: string }> }).value ?? []).map((m) => m.body)).toEqual(committed);
    c.close();
  });
});
