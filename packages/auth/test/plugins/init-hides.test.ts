/**
 * #507: a field that a plugin's `init` hides reaches neither the profile sync nor the organization replicas (the Auth DO
 * refuses to serve and names it) nor `ctx.authAdmin` (which reads Better Auth's resolved options).
 */
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { organization } from "better-auth/plugins";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { hiddenByInit, shownFields } from "../../src/init-fields.ts";
import { REPLICATED_MODELS } from "../../src/ddl.ts";
import { deploys, freshConfig, hides, plugin, TIMEOUT_MS } from "./init-hides.ts";

type World = (typeof hides)[keyof typeof hides];
/** The outbox wrap's own calls, and what Auth shards ask each other. */
type Named = Record<string, (...args: unknown[]) => Promise<unknown>>;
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
/** One alarm of `next`'s class over the storage of `o`, as the deploy that brings it does. */
const alarmOf = (o: Stub, next: World) =>
  runInDurableObject(o, async (_i, s) => {
    const x = new next.Auth(s, env);
    await s.blockConcurrencyWhile(async () => {}); // its boot
    await x.alarm!();
  });
const alarmIn = async (o: Stub) => (await runInDurableObject(o, (_i, s) => s.storage.getAlarm()))! - Date.now();
const MINUTE = 60_000;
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

/** The calls that would show the app a row: Better Auth's, and the outbox wrap's own. */
const hiddenCalls = (w: World) => ["adminSessions", ...(w === hides.replicas ? [] : ["appSyncRow", "appSyncRows", "appSyncTargets", "appSyncAudit"]), ...(w === hides.sync ? [] : ["replicaResync"])];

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
    const calls = hiddenCalls(w);
    for (const o of objects(w)) {
      for (const m of calls) expect(await failure(() => (o as unknown as Named)[m]!("nobody")), m).toMatch(refusal);
      expect(await failure(() => o.authStatus())).toMatch(refusal);
      // The alarm sends nothing, whatever waits, and leaves another for the deploy that fixes the config.
      await runInDurableObject(o, (_i, s) => s.storage.setAlarm(Date.now() + MINUTE));
      await runDurableObjectAlarm(o);
      expect(await alarmIn(o)).toBeGreaterThan(9 * MINUTE);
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

describe("a plugin's init that hides the fields and then fails", () => {
  it.each([
    ["the profile sync", hides.sync],
    ["the replicas", hides.replicas],
    ["both, on 4 Auth shards", hides.four],
  ] as const)("with %s nothing is sent, and it is tried again within minutes", async (_what, w) => {
    await start(w, "nothing");
    const { user } = await populate(w);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await start(w, "in place, then fails");
    w.sent.length = 0;
    // Better Auth fails what needs its context; the rest is served as before.
    expect(await failure(() => getSession(w))).toMatch(/test: init failed/);
    for (const o of objects(w)) {
      expect(await failure(() => o.readRows("global:main", { model: "user", op: "findMany", where: [], limit: 10 } as never))).toMatch(/test: init failed/);
      expect(await failure(() => o.stats())).toBe("served");
      await runInDurableObject(o, (_i, s) => s.storage.setAlarm(Date.now() + MINUTE));
      await runDurableObjectAlarm(o);
      const next = await alarmIn(o);
      expect([next > 2.5 * MINUTE, next < 9 * MINUTE]).toEqual([true, true]);
    }
    if (w !== hides.replicas) expect(await failure(() => (objects(w)[0] as unknown as Named).appSyncRow!(user.id))).toMatch(/test: init failed/);
    expect(w.sent).toEqual([]);
    expect(logged.mock.calls.flat().join("\n")).toMatch(/test: init failed/);

    logged.mockRestore();
    await start(w, "nothing");
    for (const o of objects(w)) await runInDurableObject(o, (_i, s) => s.storage.setAlarm(Date.now()));
    await until(async () => saw(w, "the-note"), Boolean, 10_000);
    expect(saw(w, "the-note")).toBe(true);
  });
});

describe("what waits from before, once the config hides the fields too", () => {
  it.each([
    ["one Auth DO", hides.sync, deploys.syncFixed],
    ["4 Auth shards", hides.four, deploys.fourFixed],
  ] as const)("the profile sync's rows leave without them, on %s", async (_what, w, fixed) => {
    await start(w, "nothing");
    const { user } = await populate(w);
    const gone = (await signUp(w)).user;
    // A delete the hook never ran for: its fields come from the journal's row, written with them (and read by no alarm yet).
    for (const o of objects(w))
      await runInDurableObject(o, (_i, s) => {
        s.storage.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, gone.id);
        s.storage.sql.exec(`UPDATE "_ember_user_journal" SET "at" = "at" + ${MINUTE}`);
      });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await start(w, "in place");
    freshConfig();
    fixed.sent.length = 0;
    fixed.answers.on = w.shards === 1; // one Auth DO sends in order: a row that fails holds back the others
    const holds = async (o: Stub) => runInDurableObject(o, (_i, s) => [`SELECT * FROM "_ember_outbox"`, `SELECT * FROM "_ember_user_journal"`].map((q) => JSON.stringify(s.storage.sql.exec(q).toArray()).includes("the-note")));
    expect((await Promise.all(objects(w).map(holds))).reduce((a, b) => a.map((x, i) => x || b[i]!))).toEqual([true, true]);
    for (const o of objects(w)) {
      // Everything is due, more than one alarm's worth: a target takes a row that failed again after its backoff.
      for (let i = 0; i < 3; i++) {
        await runInDurableObject(o, (_i, s) => void s.storage.sql.exec(`UPDATE "_ember_user_journal" SET "at" = 0`));
        await runInDurableObject(o, (_i, s) => void s.storage.sql.exec(`UPDATE "_ember_outbox" SET "next_at" = 0 WHERE "next_at" < ${Number.MAX_SAFE_INTEGER}`));
        await alarmOf(o, fixed);
      }
    }
    expect([saw(fixed, user.id), fixed.sent.some((x) => x.includes(gone.id) && x.includes('"event":"delete"'))]).toEqual([true, true]);
    expect([saw(fixed, "the-note"), saw(fixed, "the-badge")]).toEqual([false, false]);
  });

  it("the replicas' rows leave without them", async () => {
    const [w, fixed] = [hides.replicas, deploys.replicasFixed];
    await start(w, "nothing");
    w.sent.length = 0;
    const { user } = await populate(w);
    await until(async () => saw(w, "the-badge"), Boolean, 10_000); // converted, and refused by the app's shard: it waits
    fixed.sent.length = 0;
    const [o] = objects(w);
    await alarmOf(o!, fixed);
    await new Promise((r) => setTimeout(r, 600)); // the backoff
    await alarmOf(o!, fixed);
    expect(saw(fixed, user.id)).toBe(true);
    expect([saw(fixed, "the-note"), saw(fixed, "the-badge")]).toEqual([false, false]);
  });
});

it("an emberAuth() whose first object starts after another one's init wrote in the same config objects refuses too", async () => {
  const [w, again] = [hides.replicas, deploys.replicasAgain];
  await start(w, "nothing");
  await populate(w);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await start(w, "in place");
  expect(await failure(() => getSession(w))).toMatch(/^AuthFieldHidden: /);
  // Everything is asked for again, so an alarm that sends has something due.
  const asked = await runInDurableObject(objects(w)[0]!, async (_i, s) => {
    const x = new again.Auth(s, env);
    await s.blockConcurrencyWhile(async () => {}); // its boot
    const answer = await failure(() => (x as unknown as Named).replicaResync!(null));
    await x.alarm!();
    return answer;
  });
  expect(asked).toMatch(/^AuthFieldHidden: /);
  expect(again.sent).toEqual([]);
});

it.each(REPLICATED_MODELS)("the replicas' %s: a field that init hides is found", (model) => {
  const options = (returned?: false) =>
    ({
      plugins: [organization({ teams: { enabled: true } }), { id: "test-model", init: () => {}, schema: { [model]: { fields: { extra: { type: "string", required: false, ...(returned === false ? { returned } : {}) } } } } }],
      ember: { replicate: { organization: true, subscription: true } },
    }) as never;
  const shown = shownFields(options(), false)!;
  expect(shown).toContain(`${model}.extra`);
  expect(hiddenByInit(shown, options())).toBeNull();
  expect(hiddenByInit(shown, options(false))?.message).toContain(` hides ${model}.extra `);
});

describe("while a plugin's init has not ended", () => {
  /** New instances whose `init` waits for the function this answers, and then hides the fields. */
  async function waiting(w: World) {
    await start(w, "nothing");
    let go!: () => void;
    plugin.wait = new Promise((r) => (go = r));
    plugin.hides = "in place";
    w.sent.length = 0;
    return go;
  }
  const held = (call: Promise<unknown>) => Promise.race([call, new Promise((r) => setTimeout(() => r("held"), 300))]);

  it("a call is held until the answer is known, the first status too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = hides.sync;
    const go = await waiting(w);
    const calls = [failure(() => getSession(w)), failure(() => objects(w)[0]!.stats()), failure(() => objects(w)[0]!.authStatus())];
    expect(await Promise.all(calls.map(held))).toEqual(["held", "held", "held"]);
    go();
    for (const c of calls) expect(await c).toMatch(/^AuthFieldHidden: /);
    expect(w.sent).toEqual([]);
  });

  it("what one Auth shard asks another is answered, before and after the refusal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = hides.four;
    const go = await waiting(w);
    const [o] = objects(w);
    // `remote` waits for Better Auth's context itself, and answers its errors as data.
    const inside = ["reserve", "queryKey", "deliver", "refAdd", "repState"];
    const ask = (m: string) => failure(() => (o as unknown as Named)[m]!({ kind: "email", key: "nobody@example.test", r: "r", home: 0, owner: null, sentAt: 0, source: 1, batch: [], userId: "nobody" }));
    for (const m of inside) expect(await held(ask(m)), m).not.toBe("held");
    go();
    expect(await failure(() => o!.stats())).toMatch(/^AuthFieldHidden: /);
    for (const m of [...inside, "remote"]) expect(await ask(m), m).not.toMatch(/AuthFieldHidden/);
  });

  it("the alarm does not wait for it: a line in the log, and another alarm", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = hides.sync;
    const go = await waiting(w);
    const [o] = objects(w);
    await runInDurableObject(o!, (_i, s) => s.storage.setAlarm(Date.now() + MINUTE));
    const from = Date.now();
    await runDurableObjectAlarm(o!);
    expect(Date.now() - from).toBeLessThan(TIMEOUT_MS + 5_000);
    expect(await alarmIn(o!)).toBeGreaterThan(2.5 * MINUTE);
    expect(logged.mock.calls.flat().join("\n")).toContain(`a plugin's init has not ended after ${TIMEOUT_MS} ms`);
    expect(w.sent).toEqual([]);
    go();
  });
});
