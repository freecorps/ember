// A write that went out and whose answer was lost goes out again with the same `mid`. What the shard answers before it
// looks at that `mid` (the token is over, the function is gone since a deploy, the shard runs nothing) says nothing of
// the first send: the outcome is unknown, never "rejected" (#827).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryPendingStorage, unsafeRef, type EmberError } from "../src/index.ts";
import type { FakeSocket, FakeEmberServer } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const send = unsafeRef<"mutation">("messages:send");
const args = { channel: "a", body: "x" };
const ended = (p: Promise<unknown>) => p.then(() => "ran", (e: EmberError) => [e.code, e.outcome]);
const rows = (s: FakeEmberServer) => s.rows(SHARD, "messages").length;

/** From now on every `mut` that arrives is answered `code`, before the server sees it, as the shard does of some. */
function refuse(s: FakeEmberServer, code: string, kind?: "app") {
  const receive = s.receive.bind(s);
  let n = 0;
  s.receive = (ws: FakeSocket, raw: string, ...rest) => {
    const m = raw.startsWith("{") ? (JSON.parse(raw) as { t: string; mid: string }) : undefined;
    if (m?.t !== "mut") return receive(ws, raw, ...rest);
    n++;
    ws.deliver(JSON.stringify({ t: "mres", mid: m.mid, ok: false, error: { code, message: code, ...(kind ? { kind } : {}) } }));
  };
  return () => n;
}

/** A source whose tokens are the same user's, each a new one. */
const fresh = (n: () => number) => () => `h.${btoa(JSON.stringify({ sub: "ana", exp: 4e9, jti: n() })).replace(/=+$/, "")}.s`;

/** A client with one write that ran, and its socket gone before the answer. */
async function lost(s: FakeEmberServer, then: () => void, auth = () => "user:ana") {
  const c = makeClient(s, { auth, onError: () => {} });
  c.subscribe(unsafeRef("messages:count"), {}, {}, () => {});
  await until(() => s.subscriptionCount() === 1);
  s.open(SHARD)[0]!.hold();
  const p = ended(c.mutation(send, args));
  await until(() => rows(s) === 1);
  then();
  s.dropAll(SHARD);
  return { c, p };
}

/** The codes of a shard that runs nothing, as the runtime lists them (its modules load in workerd only). */
const list = (file: string, name: string) => {
  const src = readFileSync(new URL(`../../runtime/src/${file}`, import.meta.url), "utf8");
  return [...new RegExp(`export const ${name}: readonly string\\[\\] = \\[(.*?)\\]`).exec(src)![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
};
const REFUSED_CODES = [...list("admin-api.ts", "REFUSED_CODES"), ...list("turn-guard.ts", "READ_ONLY_CODES")];
const BEFORE = ["auth_expired", "unauthenticated", "auth_unavailable", "reauth_required", "FunctionNotFound", "InvalidFunction", ...REFUSED_CODES];

it("(the runtime's list was read)", () => expect(REFUSED_CODES).toEqual(expect.arrayContaining(["MigrationRefused", "PartialWrite"])));

describe("a write that ran, its answer lost, is sent again", () => {
  for (const code of BEFORE)
    it(`refused with ${code}: unknown`, async () => {
      const s = messagesServer();
      let sent = () => 0;
      const { c, p } = await lost(s, () => (sent = refuse(s, code)));
      expect(await p).toEqual([code, "unknown"]);
      expect({ rows: rows(s), pending: c.connectionState().pendingMutations }).toEqual({ rows: 1, pending: 0 });
      expect(sent()).toBe(1);
      c.close();
    });

  it("refused as expired twice, the second time under a fresh token: unknown", async () => {
    const s = messagesServer({ verify: () => ({ subject: "ana" }) });
    let sent = () => 0;
    let n = 0;
    const { c, p } = await lost(s, () => (sent = refuse(s, "auth_expired")), fresh(() => ++n));
    expect(await p).toEqual(["auth_expired", "unknown"]);
    expect({ sent: sent(), rows: rows(s) }).toEqual({ sent: 2, rows: 1 });
    c.close();
  });

  it("and the function's own answer is what became of it", async () => {
    for (const [code, kind] of [["Error"], ["ValidationError"], ["Taken", "app"], ["FunctionNotFound", "app"], ["PartialWrite", "app"]] as const) {
      const s = messagesServer();
      const { c, p } = await lost(s, () => void refuse(s, code, kind));
      expect(await p).toEqual([code, "rejected"]);
      c.close();
    }
    const s = messagesServer();
    const { c, p } = await lost(s, () => {});
    expect(await p).toBe("ran");
    expect(rows(s)).toBe(1);
    c.close();
  });
});

it("sent and refused, with no answer lost: rejected, but for `PartialWrite`", async () => {
  for (const code of BEFORE) {
    const s = messagesServer();
    const c = makeClient(s, { auth: () => "user:ana", onError: () => {} });
    refuse(s, code);
    // (The shard that finds a write saved halfway may have saved this very call: unknown whatever came before, as over HTTP.)
    expect(await ended(c.mutation(send, args))).toEqual([code, code === "PartialWrite" ? "unknown" : "rejected"]);
    expect(rows(s)).toBe(0);
    c.close();
  }
  // As expired, and again under a fresh token: every send of it was answered.
  const s = messagesServer({ verify: () => ({ subject: "ana" }) });
  let n = 0;
  const c = makeClient(s, { auth: fresh(() => ++n), onError: () => {} });
  const sent = refuse(s, "auth_expired");
  expect(await ended(c.mutation(send, args))).toEqual(["auth_expired", "rejected"]);
  expect(sent()).toBe(2);
  c.close();
});

it("restored from storage and refused as expired: unknown", async () => {
  const s = messagesServer({ verify: () => ({ subject: "ana" }) });
  const storage = new MemoryPendingStorage();
  await storage.put({ mid: "earlier-1", shard: SHARD, fn: "messages:send", args, createdAt: 1, identity: { subject: "ana" } });
  refuse(s, "auth_expired");
  const results: unknown[] = [];
  const c = makeClient(s, { auth: fresh(() => 1), storage, onError: () => {}, onRestoredMutationResult: (_, r) => void results.push(r.ok ? "ran" : [r.error.code, r.error.outcome]) });
  await until(() => results.length);
  await tick();
  expect(results).toEqual([["auth_expired", "unknown"]]);
  c.close();
});
