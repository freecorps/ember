// FakeEmberServer (`@freecorps/ember-client/testing`) itself.
import { describe, expect, it } from "vitest";
import { unsafeRef } from "../src/index.ts";
import { FakeEmberServer, type FakeSocket } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, until } from "./helpers.ts";

describe("FakeEmberServer", () => {
  it("a generated id skips one taken by an explicit `_id` (CodeRabbit, PR 5)", () => {
    const s = new FakeEmberServer({ mutations: { "t:insert": (db, { doc }) => db.insert("messages", doc) } });
    s.mutateDirect(SHARD, "t:insert", { doc: { _id: "messages_1", body: "explicit" } });
    s.mutateDirect(SHARD, "t:insert", { doc: { body: "generated" } });
    const rows = s.rows(SHARD, "messages");
    expect(rows.map((r) => r.body).sort()).toEqual(["explicit", "generated"]);
    expect(new Set(rows.map((r) => r._id)).size).toBe(2);
    // An unused explicit id is kept as given.
    s.mutateDirect(SHARD, "t:insert", { doc: { _id: "messages_9", body: "nine" } });
    expect(s.rows(SHARD, "messages").find((r) => r.body === "nine")!._id).toBe("messages_9");
  });
});

describe("FakeEmberServer: held mutations (catalog §5)", () => {
  it("a held mutation runs as the identity it arrived with, after the socket re-authenticated (CodeRabbit r4838030960)", async () => {
    const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.sig`;
    const verify = (t: string) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub });
    const server = messagesServer({ verify, mutations: { "who:send": (db, _args, ctx) => db.insert("who", { sub: ctx.identity?.subject ?? null }) } });
    server.holdMutations(SHARD);
    const client = makeClient(server, { auth: () => jwt("alice") });
    try {
      const p = client.mutation(unsafeRef<"mutation">("who:send"), {});
      await until(() => server.heldMutations(SHARD) === 1);
      client.setAuth(() => jwt("bob"));
      await until(() => server.open(SHARD)[0]?.identity?.subject === "bob");
      server.releaseMutations(SHARD);
      await p;
      expect(server.rows(SHARD, "who").map((r) => r.sub)).toEqual(["alice"]);
    } finally {
      await client.close();
    }
  });
  it("a duplicate frame held behind its first copy runs once: the release answers it from the dedup cache (CodeRabbit r4839029945)", async () => {
    const server = messagesServer({ mutations: { "dup:send": (db) => db.insert("dup", { n: 1 }) } });
    server.holdMutations(SHARD);
    const client = makeClient(server);
    try {
      const p = client.mutation(unsafeRef<"mutation">("dup:send"), {});
      await until(() => server.heldMutations(SHARD) === 1);
      const ws = server.open(SHARD)[0]!;
      const frame = ws.sent.find((m) => typeof m === "object" && m.t === "mut")!;
      server.receive(ws, JSON.stringify(frame)); // the same frame again (same identity, client and mid)
      expect(server.heldMutations(SHARD)).toBe(2);
      server.releaseMutations(SHARD);
      await p;
      expect(server.executions).toBe(1);
      expect(server.rows(SHARD, "dup")).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});

describe("FakeEmberServer: an `auth` for the same caller with the same claims", () => {
  it("sends nothing, as the shard; another claim, or a token that had ended, brings every value again", async () => {
    type Id = { subject: string; exp?: number; claims?: Record<string, unknown> };
    const server = messagesServer({ verify: (t) => JSON.parse(t) as Id });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const client = makeClient(server, { auth: async () => JSON.stringify({ subject: "ana", exp }) });
    const seen: unknown[] = [];
    client.subscribe(unsafeRef<"query">("users:me"), {}, {}, (s) => s.status === "success" && seen.push(s.value));
    try {
      await until(() => seen.length === 1);
      const [ws] = server.open(SHARD) as [FakeSocket];
      const snaps = (id: Id) => {
        const from = ws.received.length;
        server.receive(ws, JSON.stringify({ t: "auth", token: JSON.stringify(id) }));
        return ws.received.slice(from).filter((m) => m !== "pong" && m.t === "snap").length;
      };
      expect(snaps({ subject: "ana", exp: exp + 60, claims: { iat: 2 } })).toBe(0);
      expect(snaps({ subject: "ana", exp: exp + 60, claims: { org: "one" } })).toBe(1);
      expect(snaps({ subject: "ana", exp: exp + 90, claims: { org: "one", jti: "x" } })).toBe(0);
      server.expireAuth(SHARD);
      expect(snaps({ subject: "ana", exp: exp + 99, claims: { org: "one" } })).toBe(1);
      expect(snaps({ subject: "bob" })).toBe(1);
    } finally {
      client.close();
    }
  });
});
