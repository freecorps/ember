/**
 * #507: a field that a plugin's `init` hides reaches neither the profile sync nor the organization replicas (the Auth DO
 * refuses to serve and names it) nor `ctx.authAdmin` (which reads Better Auth's resolved options).
 */
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { freshConfig, hides, plugin } from "./init-hides.ts";

type World = (typeof hides)[keyof typeof hides];
type Stub = DurableObjectStub & AuthRpc;
const objects = (w: World): Stub[] => Array.from({ length: w.shards }, (_, k) => (env as unknown as Record<string, DurableObjectNamespace>)[w.binding]!.getByName(k === 0 ? "auth" : `auth:${k}`) as unknown as Stub);
/** New instances, whose plugin does `what`. */
async function start(w: World, what: typeof plugin.hides) {
  plugin.hides = what;
  freshConfig();
  for (const o of objects(w)) {
    await runInDurableObject(o, () => {});
    await evictDurableObject(o);
  }
}
async function post(w: World, path: string, token: string | null, body: unknown) {
  const res = (await w.auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as { token: string; id: string; user: { id: string; note?: string } };
}
/** A person with a note, owner of an organization whose member row has a badge. */
async function populate(w: World) {
  const { token, user } = await post(w, "/sign-up/email", null, { email: `hides-${rnd()}@example.test`, password, name: "Synthetic", note: "the-note" });
  const org = await post(w, "/organization/create", token, { name: "Synthetic", slug: `hides-${rnd()}` });
  for (const o of objects(w)) await runInDurableObject(o, (_i, s) => void s.storage.sql.exec(`UPDATE "member" SET "badge" = 'the-badge'`));
  return { token, user, org };
}
const signUp = (w: World) => post(w, "/sign-up/email", null, { email: `hides-${rnd()}@example.test`, password, name: "Synthetic", note: "the-note" });
/** The message of the error a call ends with; `expect(...).rejects` over an RPC promise leaves another one unhandled. */
const failure = async (call: () => Promise<unknown>) => {
  try {
    await call();
    return "served";
  } catch (e) {
    return (e as Error).message;
  }
};
const saw = (w: World, what: string) => w.sent.some((x) => x.includes(what));
/** A request without a body: one that a refusal leaves unread would keep the object from being evicted. */
const getSession = (w: World) => w.auth.fetch(new Request(`${ORIGIN}/api/auth/get-session`), env as never);

afterEach(() => {
  Object.assign(plugin, { hides: "nothing", wait: undefined });
  vi.restoreAllMocks();
});

describe.each(["in place", "returned"] as const)("hidden %s", (how) => {
  it.each([
    ["the profile sync", hides.sync, "user.note"],
    ["the replicas", hides.replicas, "member.badge, user.note"],
    ["both, on 4 Auth shards", hides.four, "member.badge, user.note"],
  ] as const)("with %s the Auth DO serves nothing, sends nothing and names the field", async (_what, w, names) => {
    // The control, and what waits to leave: rows written while nothing was hidden.
    await start(w, "nothing");
    await populate(w);
    await until(async () => saw(w, "the-note"), Boolean, 10_000);
    expect(saw(w, "the-note")).toBe(true);
    await populate(w);

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await start(w, how);
    w.sent.length = 0;
    const refusal = new RegExp(`AuthFieldHidden: .*hides ${names.replace(".", "\\.")} `);
    expect(await failure(() => getSession(w))).toMatch(refusal);
    for (const o of objects(w)) {
      expect(await failure(() => o.adminSessions("nobody"))).toMatch(refusal);
      expect(await failure(() => o.authStatus())).toMatch(refusal);
      // The alarm sends nothing, whatever waits, and leaves another for the deploy that fixes the config.
      await runInDurableObject(o, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
      await runDurableObjectAlarm(o);
      expect(await runInDurableObject(o, (_i, s) => s.storage.getAlarm())).toBeGreaterThan(Date.now() + 60_000);
    }
    expect(w.sent).toEqual([]);
    expect(logged.mock.calls.flat().join("\n")).toMatch(refusal);

    // Without the plugin's change the same objects serve and send again.
    logged.mockRestore();
    await start(w, "nothing");
    await signUp(w);
    await until(async () => saw(w, "the-note"), Boolean, 10_000);
    expect(saw(w, "the-note")).toBe(true);
  });

  it("a field the config hides too is served and never sent", async () => {
    const w = hides.config;
    await start(w, how);
    const { user } = await populate(w);
    await until(async () => saw(w, user.id) && saw(w, "auth:member"), Boolean, 10_000);
    expect([saw(w, user.id), saw(w, "auth:member"), saw(w, "the-note"), saw(w, "the-badge")]).toEqual([true, true, false, false]);
  });

  it("with nothing sent to the app the Auth DO serves, and `ctx.authAdmin` does not show the field", async () => {
    const w = hides.neither;
    await start(w, how);
    const { user } = await populate(w);
    expect(user.note).toBeUndefined();
    const [o] = objects(w);
    const read = async (model: string) => {
      const r = await o!.readRows("global:main", { model, op: "findMany", where: [], limit: 10 } as never);
      expect(r).toMatchObject({ ok: true });
      return JSON.stringify(r);
    };
    const [users, members] = [await read("user"), await read("member")];
    expect([users.includes(user.id), members.includes(user.id)]).toEqual([true, true]);
    expect([users.includes("the-note"), members.includes("the-badge")]).toEqual([false, false]);
  });
});

it("a call that comes while a plugin's init still waits is held until the answer is known", async () => {
  const w = hides.sync;
  vi.spyOn(console, "error").mockImplementation(() => {});
  let go!: () => void;
  plugin.wait = new Promise((r) => (go = r));
  await start(w, "in place");
  w.sent.length = 0;
  const call = failure(() => getSession(w));
  expect(await Promise.race([call, new Promise((r) => setTimeout(() => r("held"), 300))])).toBe("held");
  go();
  expect(await call).toMatch(/^AuthFieldHidden: /);
  expect(w.sent).toEqual([]);
});
