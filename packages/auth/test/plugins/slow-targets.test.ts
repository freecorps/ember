/**
 * #597: how long one app shard that never answers holds the events of the ones that do. Real sign-ins, at one Auth DO (the
 * session events' queue alone) and at N = 2 (profile sync's queue, whose turn comes before the session events').
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { sessionsOne, sessionsTwo, sessionWorld } from "./session-events-world.ts";
import { hanging, sessionsFrom, sessionWire, type SessionsHost } from "./worker.ts";

const HEALTHY = 10;
afterEach(() => hanging.clear());

const HOSTS = [
  { name: "a session event's app shard hangs, one Auth DO", host: sessionsOne, n: 1, ns: () => env.AUTH_SESSIONS_ONE, hang: "sess:hangs" },
  { name: "profile sync's app shard hangs, N = 2", host: sessionsTwo, n: 2, ns: () => env.AUTH_SESSIONS_TWO, hang: "global:main" },
];
describe.each(HOSTS)("$name", ({ host, n, ns, hang }) => {
  const post = async (path: string, body: object, token?: string) => {
    const res = (await host.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { user: { id: string }; token: string };
  };
  const home = (id: string) => (n === 1 ? 0 : shardOf(id, n));
  const auth = (k: number) => ns().get(ns().idFromName(k === 0 ? "auth" : `auth:${k}`));

  it("the healthy ones' events, once it hangs", async () => {
    const to = new Map<string, string>();
    sessionWorld.to = (_h, s) => to.get(s.userId) ?? "sess:setup";
    for (const name of ["sess:setup", "sess:hangs"]) sessionsFrom.set(env.SHARD.idFromName(name).toString(), host as SessionsHost);
    // Everyone on one Auth object, each healthy one with an app shard of their own.
    const people: { id: string; email: string; shard: string; token: string }[] = [];
    while (people.length < HEALTHY + 1) {
      const email = `slow-${rnd()}@example.test`;
      const { user: { id }, token } = await post("/sign-up/email", { email, password, name: "U" });
      if (home(id) !== 0) continue;
      const shard = people.length === HEALTHY ? "sess:hangs" : `sess:ok${people.length}-${rnd()}`;
      people.push({ id, email, shard, token });
      sessionsFrom.set(env.SHARD.idFromName(shard).toString(), host as SessionsHost);
      sessionWire.set(shard, []);
    }
    const queued = () => runInDurableObject(auth(0), (_i, s) => Number(s.storage.sql.exec(`SELECT (SELECT COUNT(*) FROM "_ember_session_journal") + (SELECT COUNT(*) FROM "_ember_session_outbox") AS n`).one().n));
    await until(queued, (x) => x === 0, 15_000);
    for (const p of people) to.set(p.id, p.shard);

    hanging.add(hang);
    const last = people.at(-1)!;
    if (n === 1) await post("/sign-in/email", { email: last.email, password });
    else await post("/update-user", { name: "Renamed" }, last.token);
    await new Promise((r) => setTimeout(r, 300)); // its delivery is under way
    const t0 = Date.now();
    const served = people.slice(0, HEALTHY).map(async (p) => {
      await post("/sign-in/email", { email: p.email, password });
      const at = Date.now();
      await until(async () => sessionWire.get(p.shard)!.length, (x) => x > 0, 30_000);
      return Date.now() - at;
    });
    const waits = (await Promise.all(served)).sort((a, b) => a - b);
    expect(waits.at(-1), `#597: the healthy events waited ${waits.join(", ")} ms; the last came ${Date.now() - t0} ms after the first sign-in began`).toBeLessThan(3_000);
    expect(waits).toHaveLength(HEALTHY);
  }, 60_000);
});
