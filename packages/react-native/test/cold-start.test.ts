// A phone that starts with no network, a call made then, the app killed before anybody could say whose session it is: the
// call goes out as the user of that session once they are back, and never as the next one to sign in on that phone.
import { expect, it } from "vitest";
import { unsafeRef } from "@freecorps/ember-client";
import { FakeEmberServer } from "../../client/src/testing.ts";
import { AsyncStoragePendingStorage, createEmberAuthClient, createEmberClient, memoryTokenStore } from "../src/index.ts";
import { fakeAsyncStorage } from "./fakes.ts";

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const jwt = (sub: string) => `${b64({})}.${b64({ sub, exp: 4e9 })}.s`;
const add = unsafeRef<"mutation">("notes:add");
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function phone() {
  const server = new FakeEmberServer({
    verify: (t) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }),
    queries: {},
    mutations: { "notes:add": (db, { body }, ctx) => db.insert("notes", { body, by: ctx.identity?.subject ?? null }) },
  });
  const storage = fakeAsyncStorage();
  const tokenStore = memoryTokenStore("sess-ana");
  const live = new Set(["sess-ana"]);
  let online = true;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Network request failed");
    const path = new URL(String(input)).pathname.replace("/api/auth", "");
    const session = (init?.headers as Record<string, string> | undefined)?.authorization?.slice(7) ?? "";
    const json = (status: number, body: unknown, headers = {}) => new Response(JSON.stringify(body), { status, headers });
    if (path === "/sign-in/email") {
      live.add("sess-bob");
      return json(200, { token: "sess-bob", user: { id: "bob" } }, { "set-auth-token": "sess-bob" });
    }
    if (!live.has(session)) return path === "/get-session" ? json(200, null) : json(401, { code: "UNAUTHORIZED" });
    const user = session.slice(5);
    return path === "/token" ? json(200, { token: jwt(user) }) : json(200, { user: { id: user }, session: {} });
  }) as typeof globalThis.fetch;
  return {
    storage,
    notes: () => server.rows("org:a", "notes").map((r) => `${String(r.body)}:${String(r.by)}`),
    network(up: boolean) {
      online = up;
      server.refuseConnections = up ? 0 : 1e6;
    },
    endSession: () => live.delete("sess-ana"),
    app() {
      const auth = createEmberAuthClient({ url: "https://app.example.com", fetch, tokenStore, grantStore: false });
      const client = createEmberClient({ url: "https://ember.test", auth, storage: new AsyncStoragePendingStorage(storage), connectivity: null, WebSocket: server.WebSocket, fetch, defaultShard: "org:a", heartbeat: false, httpFirst: false, backoff: { initialMs: 5, maxMs: 20 }, onError: () => {} });
      return { auth, client };
    },
    /** Signed in once, then the app is started with no network, `body` is written, and the app is killed. */
    async wrote(body: string) {
      const before = this.app();
      await before.client.mutation(add, { body: "first" });
      before.client.close();
      this.network(false);
      const { client } = this.app();
      client.mutation(add, { body }).catch(() => {});
      await tick(60);
      client.close();
    },
  };
}

it("the same user, back online", async () => {
  const p = phone();
  await p.wrote("offline");
  p.network(true);
  const { client } = p.app();
  await client.mutation(add, { body: "last" });
  await tick(20);
  expect(p.notes()).toEqual(["first:ana", "offline:ana", "last:ana"]);
  client.close();
});

it.each([true, false])("the session ended meanwhile and somebody else signs in (back online before that: %s)", async (first) => {
  const p = phone();
  await p.wrote("offline");
  p.endSession();
  const { auth, client } = p.app();
  await tick(30);
  p.network(true);
  if (first) await tick(100);
  await auth.signInEmail({ email: "bob@x.dev", password: "pw" });
  await client.mutation(add, { body: "of bob" });
  await tick(50);
  expect(p.notes()).toEqual(["first:ana", "of bob:bob"]);
  expect([...p.storage.map.keys()].filter((k) => k.includes("pending"))).toEqual([]);
  client.close();
});
