// Operator mode of `fromAuth(claim, { operator })` in the real runtime (docs/design/operator-routing.md): HTTP, sockets, the
// shared cache, actions, jobs, other shards, and what the end of the session, of the claim or of the list does.
import { createExecutionContext, env, evictDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action, defineApp, defineSchema, defineTable, fromAuth, internalMutation, mutation, query, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import { createEmberWorker } from "../src/index.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { alarmLate } from "./alarms.ts";
import { connect, hello, is, shardStub, sleep, soon } from "./helpers.ts";
import { config } from "./worker.ts";

const byOrg = { org: fromAuth("org") } as const;
/** The deployed list; a test takes a value out of it, as a deploy does. */
const roles: string[] = ["admin", "support"];
const openFor = (list: readonly string[]) => ({ org: fromAuth("org", { operator: { claim: "platformRole", in: list } }) }) as const;
const who = (ctx: any) => ({ operator: ctx.auth.operator, me: ctx.auth.getUserIdentity() });
const claimsOf = (ctx: any) => ({ operator: ctx.auth.operator, claims: ctx.auth.getUserIdentity().claims });
const bodies = (ctx: any) => ctx.db.query("rows").collect().map((r: { body: string }) => r.body) as string[];
const add = { args: { body: v.string() }, handler: (ctx: any, { body }: { body: string }) => void ctx.db.insert("rows", { body, by: JSON.stringify(ctx.auth.operator) }) };

const functionsFor = (list: readonly string[]) => {
  const open = openFor(list);
  return {
    t: {
      members: query({ shard: byOrg, handler: bodies }),
      seed: mutation({ shard: byOrg, ...add }),
      list: query({ shard: open, handler: bodies }),
      who: query({ shard: open, handler: who }),
      /** Without a field of the token; the second has a check of its own, so its handler runs in a phase that checks nothing. */
      claims: query({ shard: open, handler: claimsOf }),
      gatedClaims: query({ shard: open, authorize: () => {}, handler: claimsOf as never }),
      /** The check of an app that reads the organization's role: an operator must not pass by the role of their own. */
      adminOnly: query({ shard: open, authorize: (ctx: any) => { if (ctx.auth.getUserIdentity()?.claims?.orgRole !== "admin") throw new Error("not an admin"); }, handler: bodies }),
      add: mutation({ shard: open, ...add }),
      addLater: mutation({ shard: open, args: { body: v.string() }, handler: (ctx: any, a) => void ctx.scheduler.runAfter(0, "t:job", a) }),
      job: internalMutation({ shard: open, ...add }),
      by: query({ shard: open, handler: (ctx: any) => ctx.db.query("rows").collect().map((r: { by: string }) => r.by) }),
      close: mutation({ shard: open, sensitive: true, ...add }),
      closeAction: action({ shard: open, sensitive: true, handler: async (ctx: any) => ctx.auth.operator }),
      act: action({
        shard: open,
        args: { other: v.optional(v.string()) },
        handler: async (ctx: any, { other }) => ({ operator: ctx.auth.operator, me: await ctx.auth.getUserIdentity(), here: await ctx.runQuery("t:who"), ...(other ? { there: await ctx.onShard(other).runQuery("t:who") } : {}) }),
      }),
      /** Calls nothing: no query of its own refuses the caller for it. */
      actAlone: action({ shard: open, handler: async (ctx: any) => ctx.auth.operator }),
      /** No `fromAuth`, so no check that would set `operator`, or take it away. */
      plain: query({ handler: who }),
      plainWrite: mutation({ handler: who }),
      plainSensitive: mutation({ sensitive: true, handler: who }),
      plainAct: action({ handler: async (ctx: any) => ({ operator: ctx.auth.operator, me: await ctx.auth.getUserIdentity() }) }),
      actMembers: action({ shard: open, handler: (ctx: any) => ctx.runQuery("t:members") }),
    },
  };
};

/**
 * Tokens as an app's JWTs carry them; `sessions` stands in for the Auth object: the claims that a token minted now would
 * have (#651), under the end of the session, days ahead, or of the JWT that asks if that is sooner. A session token
 * (`session:<sid>`) has the session's own end, as an app's own hook may give it; Ember's gives `jwtTtl` (its tests are in auth).
 */
const SESSION_S = 7 * 86_400;
const jwts = new Map<string, Identity>();
const sessions = new Map<string, Record<string, unknown>>();
let n = 0;
const issue = (subject: string, claims: Record<string, unknown>, opts: { ttl?: number; sid?: string } = {}) => {
  const sid = opts.sid ?? `s${++n}`;
  const token = `op-${++n}`;
  const now = Date.now() / 1000;
  jwts.set(token, { subject, iat: now, exp: now + (opts.ttl ?? 300), claims: { sid, ...claims } });
  if (!sessions.has(sid)) sessions.set(sid, claims);
  return token;
};
const configFor = (list: readonly string[]) => {
  const { crons: _c, triggers: _t, http: _h, ...base } = config;
  return {
    ...base,
    app: defineApp({}),
    schema: defineSchema({ rows: defineTable({ body: v.string(), by: v.string() }) }),
    functions: functionsFor(list),
    auth: {
      verify: (token: string, opts?: { sensitive?: boolean }) => {
        const end = Date.now() / 1000 + SESSION_S;
        const sid = token.startsWith("session:") ? token.slice(8) : undefined;
        if (sid) return sessions.has(sid) ? { subject: "oz", exp: end, claims: { sid, ...sessions.get(sid) } } : null;
        const jwt = jwts.get(token);
        if (!jwt || jwt.exp! <= Date.now() / 1000) return null;
        if (!opts?.sensitive) return jwt;
        const live = sessions.get(jwt.claims!.sid as string);
        return live ? { subject: jwt.subject, iat: jwt.iat!, exp: Math.min(end, jwt.exp!), claims: { sid: jwt.claims!.sid, ...live }, ...(jwt.operator ? { operator: jwt.operator } : {}) } : null;
      },
    },
  } as unknown as typeof config;
};
let worker: ReturnType<typeof createEmberWorker>;
beforeAll(() => void (worker = createEmberWorker(configFor(roles))));
afterAll(() => void setEmberConfig(config));

async function call(path: "query" | "mutation" | "action", shard: string, fn: string, args: object, token?: string) {
  const ctx = createExecutionContext();
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const res = await worker.fetch!(new Request(`http://ember/api/${path}`, { method: "POST", headers, body: JSON.stringify({ shard, fn: `t:${fn}`, args }) }) as never, env as never, ctx);
  const body = (await res.json()) as { value?: any; error?: { code: string; message: string } };
  await waitOnExecutionContext(ctx);
  return { status: res.status, value: body.value, code: body.error?.code, error: body.error };
}

let shard: string;
let id: string;
let member: string;
let operator: string;
beforeEach(async () => {
  id = `t${++n}`;
  shard = `org:${id}`;
  member = issue("ana", { org: id, orgRole: "member" });
  operator = issue("oz", { org: "home", orgRole: "admin", email: "oz@example.com", platformRole: "support" });
  expect((await call("mutation", shard, "seed", { body: "first" }, member)).status).toBe(200);
});

async function socket(token: string, on = shard) {
  const c = await connect(on);
  await hello(c, crypto.randomUUID(), token);
  let qid = 0;
  return {
    ...c,
    async sub(fn: string) {
      const q = ++qid;
      c.send({ t: "sub", qid: q, fn: `t:${fn}`, args: {} });
      const m = await c.waitFor((f) => (f.t === "snap" || f.t === "err") && (f as { qid?: number }).qid === q);
      return m.t === "snap" ? { value: (m as { value: any }).value } : { code: (m as { code?: string }).code };
    },
  };
}

describe("over HTTP", () => {
  it("an operator queries, writes and runs actions; the function sees who they are, and nothing of their own organization", async () => {
    expect((await call("query", shard, "list", {}, operator)).value).toEqual(["first"]);
    const seen = (await call("query", shard, "who", {}, operator)).value;
    expect(seen.operator).toEqual({ claim: "platformRole", value: "support" });
    expect(seen.me).toMatchObject({ subject: "oz", claims: { platformRole: "support", email: "oz@example.com" } });
    expect(Object.keys(seen.me.claims)).not.toContain("org");
    expect(Object.keys(seen.me.claims)).not.toContain("orgRole");
    expect((await call("mutation", shard, "add", { body: "fix" }, operator)).status).toBe(200);
    expect((await call("query", shard, "adminOnly", {}, operator)).error?.message).toBe("not an admin");
    const acted = (await call("action", shard, "act", {}, operator)).value;
    expect(acted.operator).toEqual(seen.operator);
    expect(acted.me).toEqual(seen.me);
    expect(acted.here).toEqual(seen);
  });

  it("anyone else is refused the same way whether or not there is a tenant, and so is an operator where there is none", async () => {
    const outsider = issue("eve", { org: "home", platformRole: "viewer" });
    const forged = issue("eve", { org: "home" });
    jwts.get(forged)!.operator = { claim: "platformRole", value: "admin" };
    const refusals = [];
    for (const [path, fn] of [["query", "list"], ["mutation", "add"], ["action", "act"], ["action", "actAlone"]] as const) {
      const args = fn === "add" ? { body: "x" } : {};
      for (const token of [outsider, forged]) {
        const there = await call(path, shard, fn, args, token);
        const none = await call(path, "org:nobody", fn, args, token);
        expect(there.code, `${fn}`).toBe("WrongShard");
        expect(JSON.stringify(none.error).replaceAll("nobody", id)).toBe(JSON.stringify(there.error));
        refusals.push(there.status);
      }
      expect((await call(path, "org:nobody", fn, args, operator)).code, fn).toBe("WrongShard");
    }
    expect(new Set(refusals).size).toBe(1);
    expect((await call("query", shard, "members", {}, operator)).code).toBe("WrongShard");
    expect((await call("query", shard, "list", {}, member)).value).toEqual(["first"]);
  });

  it("`operator` in what the verify hook returns is not taken, also where no `fromAuth` checks the caller", async () => {
    const forged = issue("eve", { org: "home" });
    jwts.get(forged)!.operator = { claim: "platformRole", value: "admin" };
    for (const [path, fn] of [["query", "plain"], ["mutation", "plainWrite"], ["mutation", "plainSensitive"], ["action", "plainAct"]] as const) {
      const { value } = await call(path, shard, fn, {}, forged);
      expect(value, fn).toMatchObject({ operator: null, me: { subject: "eve" } });
      expect(value.me, fn).not.toHaveProperty("operator");
    }
    const s = await socket(forged);
    const { value } = await s.sub("plain");
    expect(value).toMatchObject({ operator: null, me: { subject: "eve" } });
    expect(value.me).not.toHaveProperty("operator");
    // A sensitive one runs with what the hook says now, not with the socket's identity.
    s.send({ t: "mut", mid: 1, fn: "t:plainSensitive", args: {} } as never);
    const live = (await s.waitFor((f) => f.t === "mres")) as { value?: any };
    expect(live.value).toMatchObject({ operator: null, me: { subject: "eve" } });
    expect(live.value.me).not.toHaveProperty("operator");
    s.close();
  });

  it("a member who is an operator too runs as a member; with no active organization, as an operator", async () => {
    const both = issue("mia", { org: id, orgRole: "admin", platformRole: "admin" });
    const seen = (await call("query", shard, "who", {}, both)).value;
    expect(seen.operator).toBeNull();
    expect(seen.me.claims.orgRole).toBe("admin");
    const none = issue("mia", { platformRole: "admin" });
    expect((await call("query", shard, "who", {}, none)).value.operator).toEqual({ claim: "platformRole", value: "admin" });
  });

  it("a token that lives longer than an hour opens nothing", async () => {
    const long = issue("oz", { org: "home", platformRole: "admin" }, { ttl: 7200 });
    expect((await call("query", shard, "list", {}, long)).code).toBe("WrongShard");
  });
});

describe("what goes on from an operator's call", () => {
  it("an action: its shard and other shards see the operator, a member's function refuses them, also on their own shard", async () => {
    const other = `t${++n}`;
    await call("mutation", `org:${other}`, "seed", { body: "x" }, issue("bo", { org: other }));
    const r = (await call("action", shard, "act", { other: `org:${other}` }, operator)).value;
    expect(r.there.operator).toEqual({ claim: "platformRole", value: "support" });
    expect(r.there.me.claims.org).toBeUndefined();
    await call("mutation", "org:home", "seed", { body: "x" }, issue("hal", { org: "home" }));
    expect((await call("action", shard, "act", { other: "org:home" }, operator)).value.there.operator).toEqual({ claim: "platformRole", value: "support" });
    expect((await call("action", shard, "actMembers", {}, operator)).status).not.toBe(200);
  });

  it("a job runs as the system", async () => {
    expect((await call("mutation", shard, "add", { body: "a" }, operator)).status).toBe(200);
    expect((await call("mutation", shard, "addLater", { body: "b" }, operator)).status).toBe(200);
    expect(await alarmLate(shardStub(shard))).toBe(0);
    await soon(async () => (await call("query", shard, "by", {}, member)).value.length >= 3);
    expect((await call("query", shard, "by", {}, member)).value).toEqual(["null", JSON.stringify({ claim: "platformRole", value: "support" }), "null"]);
  });
});

describe("on a socket", () => {
  it("a member and an operator watch the same query; each sees themselves, and changes reach both", async () => {
    const [m, o] = [await socket(member), await socket(operator)];
    for (let i = 0; i < 2; i++) {
      expect((await m.sub("who")).value).toMatchObject({ operator: null, me: { subject: "ana", claims: { org: id } } });
      const seen = (await o.sub("who")).value;
      expect(seen).toMatchObject({ operator: { value: "support" }, me: { subject: "oz" } });
      expect(seen.me.claims.org).toBeUndefined();
    }
    expect((await m.sub("list")).value).toEqual(["first"]);
    expect((await o.sub("list")).value).toEqual(["first"]);
    expect(await o.sub("members")).toEqual({ code: "WrongShard" });
    // On an evicted shard too: the subscriptions are bound again, with the identity each one had.
    for (const [i, evict] of [false, true].entries()) {
      if (evict) await evictDurableObject(shardStub(shard));
      await call("mutation", shard, "add", { body: `more ${i}` }, operator);
      for (const s of [m, o]) await s.waitFor((f) => (f.t === "patch" || f.t === "snap") && JSON.stringify(f).includes(`more ${i}`));
    }
    m.close();
    o.close();
  });

  it("a new token without the claim ends the operator's subscriptions, and not the member's", async () => {
    const [m, o] = [await socket(member), await socket(operator)];
    await m.sub("list");
    await o.sub("list");
    o.send({ t: "auth", token: issue("oz", { org: "home" }) });
    expect(((await o.waitFor(is("err"))) as { code?: string }).code).toBe("WrongShard");
    await call("mutation", shard, "add", { body: "after" }, operator);
    await m.waitFor((f) => f.t === "patch" && JSON.stringify(f).includes("after"));
    expect(JSON.stringify(o.frames)).not.toContain("after");
    m.close();
    o.close();
  });

  it("a subscription resumed with a token that lost the claim is told nothing, not even that nothing changed", async () => {
    const c = await connect(shard);
    const ready = await hello(c, crypto.randomUUID(), operator);
    c.send({ t: "sub", qid: 1, fn: "t:list", args: {} });
    const { version, ik } = (await c.waitFor(is("snap"))) as { version: number; ik?: string };
    c.close();
    for (const [token, code] of [[operator, undefined], [issue("oz", { org: "home" }), "WrongShard"]] as const) {
      const again = await connect(shard);
      await hello(again, crypto.randomUUID(), token);
      again.send({ t: "sub", qid: 1, fn: "t:list", args: {}, resume: { version, epoch: ready.epoch, ...(ik ? { ik } : {}) } });
      const m = await again.waitFor((f) => f.t === "snap" || f.t === "err");
      expect([m.t, (m as { code?: string }).code]).toEqual(code ? ["err", code] : ["snap", undefined]);
      again.close();
    }
  });

  it("a deploy that takes the value out of the list: no later change reaches the operator", async () => {
    const [m, o] = [await socket(member), await socket(operator)];
    await m.sub("list");
    await o.sub("list");
    try {
      worker = createEmberWorker(configFor(["admin"]));
      await evictDurableObject(shardStub(shard));
      expect((await call("mutation", shard, "add", { body: "after" }, member)).status).toBe(200);
      await m.waitFor((f) => (f.t === "patch" || f.t === "snap") && JSON.stringify(f).includes("after"));
      expect(await o.sub("list")).toEqual({ code: "WrongShard" });
      expect(JSON.stringify(o.frames as ServerMessage[])).not.toContain("after");
    } finally {
      worker = createEmberWorker(configFor(roles));
      await evictDurableObject(shardStub(shard));
    }
    m.close();
    o.close();
  });
});

describe("two tokens of one session with the same claims, one short and one that lives too long to open anything", () => {
  const WEEK = 7 * 86_400;
  const watched = ["list", "claims", "gatedClaims"] as const;
  const pair = () => {
    const claims = { org: "home", orgRole: "admin", platformRole: "support" };
    const sid = `pair${++n}`;
    return { short: issue("oz", claims, { sid }), long: issue("oz", claims, { sid, ttl: WEEK }) };
  };
  const nothing = (s: { frames: unknown[] }, what: string) => expect(JSON.stringify(s.frames)).not.toContain(what);

  it.each(watched)("%s: the long one is refused on its socket, whichever came first, and a change reaches the short one only", async (fn) => {
    for (const longFirst of [false, true]) {
      const { short, long } = pair();
      const [a, b] = longFirst ? [await socket(long), await socket(short)] : [await socket(short), await socket(long)];
      const [ok, no] = longFirst ? [b, a] : [a, b];
      const first = await a.sub(fn);
      const second = await b.sub(fn);
      const [good, bad] = longFirst ? [second, first] : [first, second];
      expect(bad, `long first: ${longFirst}`).toEqual({ code: "WrongShard" });
      expect(good, `long first: ${longFirst}`).toHaveProperty("value");
      // Again on both: nothing that was kept for one answers the other.
      expect(await no.sub(fn)).toEqual({ code: "WrongShard" });
      expect(await ok.sub(fn)).toEqual(good);
      const body = `later ${fn} ${longFirst}`;
      expect((await call("mutation", shard, "add", { body }, member)).status).toBe(200);
      if (fn === "list") await ok.waitFor((f) => (f.t === "patch" || f.t === "snap") && JSON.stringify(f).includes(body));
      expect((await ok.sub("list")).value).toContain(body);
      expect(await ok.sub(fn)).toHaveProperty("value");
      nothing(no, body);
      nothing(no, "platformRole");
      ok.close();
      no.close();
    }
  });

  it.each(watched)("%s: HTTP with the long one after a socket with the short one, and the other way round", async (fn) => {
    const { short, long } = pair();
    const s = await socket(short);
    const { value } = await s.sub(fn);
    expect((await call("query", shard, fn, {}, long)).code).toBe("WrongShard");
    expect((await call("query", shard, fn, {}, short)).value).toEqual(value);
    expect((await call("query", shard, fn, {}, long)).code).toBe("WrongShard");
    const l = await socket(long);
    expect(await l.sub(fn)).toEqual({ code: "WrongShard" });
    s.close();
    l.close();
  });

  it.each(watched)("%s: renewing the socket with the long one ends the subscription; with another short one it goes on", async (fn) => {
    const { short, long } = pair();
    const o = await socket(short);
    expect(await o.sub(fn)).toHaveProperty("value");
    const claims = { org: "home", orgRole: "admin", platformRole: "support" };
    o.send({ t: "auth", token: issue("oz", claims, { sid: jwts.get(short)!.claims!.sid as string, ttl: 200 }) });
    expect(await o.sub(fn)).toHaveProperty("value");
    expect(o.frames.some((f) => f.t === "err")).toBe(false);
    o.send({ t: "auth", token: long });
    const refused = (await o.waitFor((f) => f.t === "err")) as { code?: string };
    expect(refused.code).toBe("WrongShard");
    expect(await o.sub(fn)).toEqual({ code: "WrongShard" });
    expect((await call("mutation", shard, "add", { body: "after the renewal" }, member)).status).toBe(200);
    await call("query", shard, "list", {}, member);
    nothing(o, "after the renewal");
    o.close();
  });

  it.each(watched)("%s: the same for a socket whose shard was evicted in between", async (fn) => {
    const { short, long } = pair();
    const o = await socket(short);
    expect(await o.sub(fn)).toHaveProperty("value");
    await evictDurableObject(shardStub(shard));
    o.send({ t: "auth", token: long });
    expect(((await o.waitFor((f) => f.t === "err")) as { code?: string }).code).toBe("WrongShard");
    expect((await call("mutation", shard, "add", { body: "after the eviction" }, member)).status).toBe(200);
    expect(await o.sub(fn)).toEqual({ code: "WrongShard" });
    nothing(o, "after the eviction");
    o.close();
  });
});

describe("sensitive functions", () => {
  it("decide by the live session: a role or an organization that is gone counts at once", async () => {
    const token = issue("oz", { org: "home", orgRole: "admin", platformRole: "support" }, { sid: "live" });
    expect((await call("mutation", shard, "close", { body: "closed" }, token)).status).toBe(200);
    expect((await call("action", shard, "closeAction", {}, token)).value).toEqual({ claim: "platformRole", value: "support" });
    sessions.set("live", { org: "home", orgRole: "admin" });
    for (const [path, fn, args] of [["mutation", "close", { body: "x" }], ["action", "closeAction", {}]] as const) expect((await call(path, shard, fn, args, token)).code, fn).toBe("WrongShard");
    // Any other function goes by the JWT.
    expect((await call("query", shard, "list", {}, token)).value).toEqual(["first", "closed"]);
    const left = issue("ana", { org: id, orgRole: "admin" }, { sid: "left" });
    sessions.set("left", { org: "home" });
    expect((await call("mutation", shard, "close", { body: "x" }, left)).code).toBe("WrongShard");
  });

  it("an identity that lives as long as its session makes no operator, `sensitive` or not", async () => {
    issue("oz", { org: "home", orgRole: "admin", platformRole: "support" }, { sid: "opaque" });
    const token = "session:opaque";
    for (const [path, fn, args] of [["query", "list", {}], ["mutation", "close", { body: "x" }], ["action", "closeAction", {}]] as const) expect((await call(path, shard, fn, args, token)).code, fn).toBe("WrongShard");
    const s = await socket(token);
    expect(await s.sub("claims")).toEqual({ code: "WrongShard" });
    s.close();
    await call("mutation", "org:home", "seed", { body: "x" }, token);
    expect((await call("query", "org:home", "list", {}, token)).value).toContain("x");
  });

  it("change the role, then auth/revoke: refused at once, and a socket at the latest at the token's exp", async () => {
    const token = issue("oz", { org: "home", platformRole: "admin" }, { ttl: 2, sid: "gone" });
    const o = await socket(token);
    expect((await o.sub("list")).value).toEqual(["first"]);
    sessions.set("gone", { org: "home" });
    expect((await call("mutation", shard, "close", { body: "x" }, token)).code).toBe("WrongShard");
    sessions.delete("gone");
    expect((await call("mutation", shard, "close", { body: "x" }, token)).status).toBe(401);
    expect((await call("action", shard, "closeAction", {}, token)).status).toBe(401);
    const end = jwts.get(token)!.exp! * 1000;
    await sleep(Math.max(0, end - Date.now()) + 50);
    expect((await call("query", shard, "list", {}, token)).status).toBe(401);
    expect((await call("mutation", shard, "add", { body: "late" }, member)).status).toBe(200);
    expect(await o.sub("list")).not.toHaveProperty("value");
    expect(JSON.stringify(o.frames)).not.toContain("late");
    o.close();
  });
});
