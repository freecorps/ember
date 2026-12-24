// #570: a query result that depends on the caller is shared only by callers with the same whole identity, and one that
// depends on the token (`exp`, `iat`, `nbf`, `jti`) only by the holders of that very token. Every socket must hold what a
// run made for its own identity answers, however the results are shared.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { action, createEngine, defineApp, defineSchema, defineTable, fromAuth, httpAction, mutation, query, v } from "@freecorps/ember-server";
import { applyRowDiff, type RowDiff } from "@freecorps/ember-values";
import { ActionRunner } from "../src/actions.ts";
import { getEmberConfig, setEmberConfig } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import { callerId, sameIdentityClaims, tokenId } from "../src/identity.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { connect, hello, shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Row = { kind: string; val: string };
type Ctx = {
  auth: { getUserIdentity(): Identity | null };
  db: { query(t: string): { collect(): Row[] }; insert(t: string, d: Row): unknown };
  runQuery(fn: string, args: object): unknown;
};
const val = (ctx: Ctx) => ctx.db.query("rows").collect().filter((r) => r.kind === "val").at(-1)?.val ?? "none";
const denied = (ctx: Ctx, jti: unknown) => ctx.db.query("rows").collect().some((r) => r.kind === "deny" && r.val === jti);
const strict = (ctx: Ctx) => ctx.db.query("rows").collect().filter((r) => r.kind === "strict").at(-1)?.val === "on";
const me = (ctx: Ctx) => ctx.auth.getUserIdentity();
const notBanned = (ctx: Ctx) => {
  if (me(ctx)?.claims?.banned) throw new Error("banned");
};
const notDenied = (ctx: Ctx) => {
  if (denied(ctx, me(ctx)?.claims?.jti)) throw new Error("denied");
};
const q = (handler: (ctx: Ctx) => unknown, authorize?: (ctx: Ctx) => unknown) =>
  query({ args: {}, handler: (ctx) => handler(ctx as unknown as Ctx), ...(authorize ? { authorize: (ctx: unknown) => void authorize(ctx as Ctx) } : {}) });
/** Declares the claim that its shard comes from: its caller has it. */
const claimed = (claim: string, handler: (ctx: Ctx) => unknown) => query({ args: {}, shard: { shares: fromAuth(claim) }, handler: (ctx: unknown) => handler(ctx as Ctx) } as never);
/** Changes everything it can in the identity it was given; what was there. */
const edit = (me: Identity | null) => {
  const c = me?.claims as { banned?: boolean; deep?: { role: string } } | undefined;
  const was = `${c?.banned ? "banned" : "ok"} ${c?.deep?.role ?? "-"}`;
  delete c?.banned;
  if (c?.deep) c.deep.role = "admin";
  if (me) me.subject = "root";
  return was;
};
/** A claim of the app's own class, and buffers other than a `Uint8Array`: kinds a copy may forget. */
class Role {
  constructor(public name: string) {}
}
type Kinds = { role?: Role; bits?: Int32Array; raw?: ArrayBuffer; view?: DataView };
const kindsOf = (ctx: Ctx) => (me(ctx)?.claims ?? {}) as Kinds;
const isAdmin = (k: Kinds) => k.role?.name === "admin" || k.bits?.[0] === 1 || (!!k.raw && new Uint8Array(k.raw)[0] === 1) || k.view?.getUint8(0) === 1;
const app = {
  /** Makes the identity it was given an admin's, whatever kind of value says so. */
  promote: q((ctx) => {
    const k = kindsOf(ctx);
    const was = isAdmin(k);
    if (k.role) k.role.name = "admin";
    if (k.bits) k.bits[0] = 1;
    if (k.raw) new Uint8Array(k.raw)[0] = 1;
    k.view?.setUint8(0, 1);
    return was;
  }),
  adminOnly: q((ctx) => `admin ${val(ctx)}`, (ctx) => {
    if (!isAdmin(kindsOf(ctx))) throw new Error("not an admin");
  }),
  /** Never asks who the caller is. */
  open: q((ctx) => val(ctx)),
  /** What a claim decides, in the handler and in `authorize`. */
  secret: q((ctx) => (notBanned(ctx), `secret ${val(ctx)}`)),
  gated: q((ctx) => `gated ${val(ctx)}`, notBanned),
  /** Reads the identity, never the token. */
  mine: q((ctx) => `${me(ctx)?.subject ?? "nobody"} ${val(ctx)}`),
  /** A deny list of tokens: read directly, through a spread, in `authorize`, in a nested query. */
  jti: q((ctx) => (notDenied(ctx), `jti ${val(ctx)}`)),
  spread: q((ctx) => (denied(ctx, { ...me(ctx)?.claims }.jti) ? "denied" : `spread ${val(ctx)}`)),
  gatedJti: q((ctx) => `gatedJti ${val(ctx)}`, notDenied),
  nested: q((ctx) => `${me(ctx)?.subject ?? "nobody"}: ${String(ctx.runQuery("app:spread", {}))}`),
  /** The token is read only when a row says so. */
  later: q((ctx) => (strict(ctx) ? `${val(ctx)} for ${String(me(ctx)?.claims?.jti)}` : `${val(ctx)} for ${me(ctx)?.subject ?? "nobody"}`)),
  laterGate: q((ctx) => `laterGate ${val(ctx)}`, (ctx) => (strict(ctx) ? notDenied(ctx) : me(ctx))),
  /** The identity itself is in the value: encoded after the run. */
  whole: q((ctx) => ({ me: me(ctx), val: val(ctx) })),
  wholeNested: q((ctx) => ctx.runQuery("app:whole", {})),
  /** The caller comes from a nested query, which hands over a copy of the identity: only the second reads the token of it. */
  who: q((ctx) => me(ctx)),
  whoMine: q((ctx) => `${(ctx.runQuery("app:who", {}) as Identity | null)?.subject ?? "nobody"} ${val(ctx)}`),
  whoJti: q((ctx) => `${String((ctx.runQuery("app:who", {}) as Identity | null)?.claims?.jti)} ${val(ctx)}`),
  names: q((ctx) => Object.keys(me(ctx)?.claims ?? {}).sort()),
  /** Its claim check is all that looks at the caller; called by queries that do not either. */
  org: claimed("org", (ctx) => `org secret ${val(ctx)}`),
  outer: q((ctx) => ctx.runQuery("app:org", {})),
  caught: q((ctx) => {
    try {
      return ctx.runQuery("app:org", {});
    } catch {
      return `closed ${val(ctx)}`;
    }
  }),
  /** Call `org` under the same claim, directly and through queries that declare none (#575). */
  orgPage: claimed("org", (ctx) => ({ page: ctx.runQuery("app:org", {}) })),
  orgDeep: claimed("org", (ctx) => ({ deep: ctx.runQuery("app:outer", {}) })),
  orgCaught: claimed("org", (ctx) => ({ caught: ctx.runQuery("app:caught", {}) })),
  /** Another claim says nothing of `org`. */
  teamPage: claimed("team", (ctx) => ({ team: ctx.runQuery("app:caught", {}) })),
  /** Changes the identity it was given. */
  page: q((ctx) => `${edit(me(ctx))} ${val(ctx)}`),
  since: q((ctx) => `since ${String((me(ctx)?.claims?.since as Date | undefined)?.getTime())}`),
  edit: mutation({ args: {}, handler: (ctx) => edit(me(ctx as unknown as Ctx)) }),
  editAction: action({
    args: {},
    handler: async (ctx) => {
      const c = ctx as unknown as { auth: { getUserIdentity(): Promise<Identity | null> }; runQuery(fn: string, args: object): Promise<unknown> };
      return [edit(await c.auth.getUserIdentity()), await c.runQuery("app:page", {})];
    },
  }),
  put: mutation({ args: { kind: v.string(), val: v.string() }, handler: (ctx, a) => void (ctx as unknown as Ctx).db.insert("rows", a) }),
};
const QUERIES = Object.keys(app).filter((k) => !["put", "edit", "editAction", "promote", "adminOnly"].includes(k));

const known = new Map<string, Identity>();
const tokenOf = (identity: Identity) => {
  const token = `T${known.size}`;
  known.set(token, identity);
  return token;
};
let issued = 0;
/** A token as an identity provider issues it: its own `jti`, `iat` and `exp`. */
const issue = (subject: string, claims: Record<string, unknown> = {}) => {
  const n = ++issued;
  return tokenOf({ subject, issuer: "https://idp.test", iat: 1_000 + n, exp: 4_000_000_000 + n, claims: { ...claims, jti: `j${n}`, iat: 1_000 + n } });
};

beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  setEmberConfig({
    ...base,
    app: defineApp({}),
    schema: defineSchema({ rows: defineTable({ kind: v.string(), val: v.string() }) }),
    functions: { app },
    auth: { verify: (token: string) => known.get(token) ?? null },
  } as typeof config);
});
afterAll(() => void setEmberConfig(config));

type Held = { value: unknown } | { error: string };
const plain = (x: unknown) => JSON.parse(JSON.stringify(x ?? null)) as unknown;

async function open(shard: string, token?: string, features = ["ident", "query", "batch", "rowdiff"]) {
  const c = await connect(shard);
  const clientId = crypto.randomUUID();
  const ready = await hello(c, clientId, token, features);
  const held = new Map<string, Held>();
  const counts = { snap: 0, patch: 0, unchanged: 0, repeated: 0 };
  const iks = new Map<string, string | undefined>();
  let version = 0;
  const apply = (m: ServerMessage) => {
    if (m.t === "snap" && "unchanged" in m && m.unchanged) counts.unchanged++;
    else if (m.t === "snap") {
      counts.snap++;
      version = m.version;
      iks.set(String(m.qid), (m as { ik?: string }).ik);
      held.set(String(m.qid), { value: (m as { value: unknown }).value });
    } else if (m.t === "patch") {
      counts.patch++;
      if (new Set(m.changes.map((ch) => ch.qid)).size < m.changes.length) counts.repeated++;
      version = m.version;
      for (const ch of m.changes) {
        const cur = held.get(String(ch.qid));
        held.set(String(ch.qid), { value: ch.diff ? applyRowDiff(cur && "value" in cur ? cur.value : undefined, ch.diff as RowDiff) : ch.value });
      }
    } else if (m.t === "err" && m.qid !== undefined) held.set(String(m.qid), { error: m.message });
  };
  c.ws.addEventListener("message", (e) => {
    const text = String(e.data);
    if (text === "pong") return;
    for (const m of (text.startsWith("[") ? JSON.parse(text) : [JSON.parse(text)]) as ServerMessage[]) apply(m);
  });
  let n = 0;
  const self = {
    c,
    held,
    counts,
    ready,
    clientId,
    get version() {
      return version;
    },
    ik: (fn: string) => iks.get(fn),
    token,
    async sub(fn: string, resume?: { version: number; epoch: string; ik?: string }) {
      c.send({ t: "sub", qid: fn, fn: `app:${fn}`, args: {}, ...(resume ? { resume } : {}) });
      await self.settle();
      return held.get(fn);
    },
    /** Everything the shard sent before this point has arrived. */
    async settle() {
      const qid = `b${++n}`;
      c.send({ t: "q", qid, fn: "app:open", args: {} });
      await c.waitFor((m) => m.t === "qres" && m.qid === qid, 5000);
    },
    async q(fn: string): Promise<Held> {
      const qid = `q${++n}`;
      c.send({ t: "q", qid, fn: `app:${fn}`, args: {} });
      const r = (await c.waitFor((m) => m.t === "qres" && m.qid === qid, 5000)) as unknown as { ok: boolean; value?: unknown; error?: { message: string } };
      return r.ok ? { value: r.value } : { error: r.error!.message };
    },
    async auth(next: string) {
      self.token = next;
      c.send({ t: "auth", token: next });
      await self.settle();
    },
  };
  return self;
}
type Sock = Awaited<ReturnType<typeof open>>;

const put = async (shard: string, kind: string, value: string) => {
  const r = await shardStub(shard).mutation(shard, "app:put", { kind, val: value }, null);
  expect(r.ok).toBe(true);
};
const inspect = (shard: string) => shardStub(shard).inspect();

/** What a run made only for `token`'s identity answers now (its own engine, no cache, `authorize` included). */
const truth = (shard: string, token: string | undefined, fn: string): Promise<Held> =>
  runInDurableObject(shardStub(shard), (_i, state) => {
    const cfg = getEmberConfig();
    const engine = createEngine({ schema: cfg.schema, functions: cfg.functions, driver: new DoSqlDriver(state.storage), shardName: () => shard });
    try {
      return { value: plain(engine.runQuery(`app:${fn}`, {}, { identity: token ? known.get(token)! : null }).value) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
async function expectTruth(shard: string, socks: Sock[], note = "") {
  for (const s of socks) await s.settle();
  for (const s of socks) {
    expect(s.counts.repeated, `${note} the same change twice in one patch`).toBe(0);
    for (const [fn, h] of s.held) expect("value" in h ? { value: plain(h.value) } : h, `${note} ${s.token ?? "anon"} ${fn}`).toEqual(await truth(shard, s.token, fn));
  }
}

describe("other claims of the same user (#570)", () => {
  for (const fn of ["secret", "gated"]) {
    it(`${fn}: a banned caller gets nothing of the other's, by sub, q, HTTP query, batch or patch`, async () => {
      const shard = `shares:${fn}`;
      await put(shard, "val", "0");
      const eve = tokenOf({ subject: "eve", claims: {} });
      const banned = tokenOf({ subject: "eve", claims: { banned: true } });
      const a = await open(shard, eve);
      expect(await a.sub(fn)).toEqual({ value: `${fn} 0` });
      const b = await open(shard, banned);
      expect(await b.sub(fn)).toEqual({ error: "banned" });
      expect(await b.q(fn)).toEqual({ error: "banned" });
      expect(await shardStub(shard).query(shard, `app:${fn}`, {}, known.get(banned)!)).toMatchObject({ ok: false, error: { message: "banned" } });
      expect(await shardStub(shard).queryBatch(shard, [{ fn: `app:${fn}`, args: {} }], known.get(banned)!)).toMatchObject([{ ok: false, error: { message: "banned" } }]);
      await put(shard, "val", "1");
      await expectTruth(shard, [a, b]);
      expect(a.held.get(fn)).toEqual({ value: `${fn} 1` });
      expect(b.held.get(fn)).toEqual({ error: "banned" });
      a.c.close();
      b.c.close();
    });
  }

  it("a wake: each dormant subscription runs as its own socket's identity", async () => {
    const shard = "shares:wake";
    await put(shard, "val", "0");
    const a = await open(shard, tokenOf({ subject: "eve", claims: { plan: "a" } }));
    const b = await open(shard, tokenOf({ subject: "eve", claims: { plan: "b" } }));
    for (const s of [a, b]) for (const fn of ["secret", "whole"]) await s.sub(fn);
    await evictDurableObject(shardStub(shard));
    await put(shard, "val", "1");
    await expectTruth(shard, [a, b]);
    a.c.close();
    b.c.close();
  });

  for (const ident of [true, false]) {
    it(`resume (${ident ? "with" : "without"} "ident"): \`unchanged\` is never said of a value of other claims`, async () => {
      const shard = `shares:resume-${ident}`;
      await put(shard, "val", "0");
      const plan = (p: string) => tokenOf({ subject: "eve", claims: { plan: p } });
      const features = ident ? ["ident", "query"] : ["query"];
      const first = await open(shard, plan("a"), features);
      await first.sub("whole");
      const resume = { version: first.version, epoch: first.ready.epoch, ...(ident ? { ik: first.ik("whole")! } : {}) };
      const again = async (token: string) => {
        const c = await connect(shard);
        await hello(c, first.clientId, token, features);
        c.send({ t: "sub", qid: "whole", fn: "app:whole", args: {}, resume });
        const snap = await c.waitFor((m) => m.t === "snap");
        c.close();
        return snap;
      };
      expect(await again(plan("a"))).toMatchObject({ unchanged: true });
      expect(await again(plan("b"))).toMatchObject({ value: { me: { claims: { plan: "b" } } } });
      if (ident) {
        const http = await shardStub(shard).query(shard, "app:whole", {}, known.get(plan("b"))!, false, { resume: { ...resume, ik: resume.ik! } });
        expect(http).toMatchObject({ ok: true, value: { me: { claims: { plan: "b" } } } });
      }
      // The claims themselves are not written down.
      const rows = await runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec("SELECT identity FROM _ember_sub_ident").toArray());
      expect(rows.length).toBe(ident ? 0 : 1);
      expect(JSON.stringify(rows)).not.toMatch(/plan|eve/);
      first.c.close();
    });
  }

  it("a shared result whose re-run reads the identity splits by claims, not by user", async () => {
    const shard = "shares:split";
    const branch = async (s: Sock) => s.sub("laterGate");
    await put(shard, "val", "0");
    const a = await open(shard, tokenOf({ subject: "eve", claims: { jti: "a" } }));
    const b = await open(shard, tokenOf({ subject: "eve", claims: { jti: "b", extra: 1 } }));
    for (const s of [a, b]) await branch(s);
    await put(shard, "deny", "b");
    await put(shard, "strict", "on");
    await expectTruth(shard, [a, b]);
    expect(b.held.get("laterGate")).toEqual({ error: "denied" });
    a.c.close();
    b.c.close();
  });

  it("a user whose subject is `anon` is not a signed-out caller", async () => {
    const shard = "shares:anon";
    await put(shard, "val", "0");
    const user = await open(shard, tokenOf({ subject: "anon" }));
    const nobody = await open(shard);
    expect(await user.sub("mine")).toEqual({ value: "anon 0" });
    expect(await nobody.sub("mine")).toEqual({ value: "nobody 0" });
    expect(nobody.ik("mine")).toBe("950fm1zb10"); // the tag a signed-out client has always held
    expect(user.ik("mine")).not.toBe(nobody.ik("mine"));
    user.c.close();
    nobody.c.close();
  });
});

describe("a nested query's claim check (#570)", () => {
  it("each caller gets its own answer, on a first run, over HTTP, and at every commit", async () => {
    const shard = "shares:mine";
    await put(shard, "val", "0");
    const tokens = [tokenOf({ subject: "a", claims: { org: "mine" } }), tokenOf({ subject: "b", claims: { org: "other" } }), undefined];
    const socks: Sock[] = [];
    for (const token of tokens) {
      const s = await open(shard, token);
      socks.push(s);
      for (const fn of ["outer", "caught", "org"]) {
        await s.sub(fn);
        expect(plain(await shardStub(shard).query(shard, `app:${fn}`, {}, token ? known.get(token)! : null))).toMatchObject(token === tokens[0] ? { ok: true, value: "org secret 0" } : fn === "caught" ? { ok: true, value: "closed 0" } : { ok: false });
      }
    }
    await expectTruth(shard, socks);
    expect(socks.map((s) => Object.keys(s.held.get("outer")!))).toEqual([["value"], ["error"], ["error"]]);
    await put(shard, "val", "1");
    await expectTruth(shard, socks);
    expect(socks[0]!.held.get("outer")).toEqual({ value: "org secret 1" });
    // A run the server started has no identity either, and may read it: it is not a signed-out caller.
    expect(await shardStub(shard).query(shard, "app:caught", {}, null, true, { system: true })).toMatchObject({ ok: true, value: "org secret 1" });
    expect(await shardStub(shard).query(shard, "app:caught", {}, null, true)).toMatchObject({ ok: true, value: "closed 1" });
    for (const s of socks) s.c.close();
  });
});

describe("a nested query under the claim that its caller declares too (#575)", () => {
  const PAGES = { orgPage: (n: number) => ({ page: `org secret ${n}` }), orgDeep: (n: number) => ({ deep: `org secret ${n}` }), orgCaught: (n: number) => ({ caught: `org secret ${n}` }) };
  type Page = keyof typeof PAGES;
  const member = (shard: string, i: number, more: object = {}) => tokenOf({ subject: `m${i}`, claims: { org: shard.split(":")[1], ...more } });

  for (const fn of Object.keys(PAGES) as Page[]) {
    it(`${fn}: one result and one run per commit for all members; nobody else gets it, by sub, q, HTTP query or batch`, async () => {
      const shard = `shares:vouch-${fn}`;
      await put(shard, "val", "0");
      const outside = [tokenOf({ subject: "x", claims: { org: "other" } }), tokenOf({ subject: "y", claims: {} }), undefined];
      const refused = async (note: string) => {
        for (const token of outside) {
          const identity = token ? known.get(token)! : null;
          const s = await open(shard, token);
          expect(Object.keys((await s.sub(fn))!), note).toEqual(["error"]);
          expect(Object.keys(await s.q(fn)), note).toEqual(["error"]);
          expect(await shardStub(shard).query(shard, `app:${fn}`, {}, identity), note).toMatchObject({ ok: false });
          expect(await shardStub(shard).queryBatch(shard, [{ fn: `app:${fn}`, args: {} }], identity), note).toMatchObject([{ ok: false }]);
          s.c.close();
        }
      };
      await refused("before a member subscribes");
      const socks = await Promise.all(Array.from({ length: 6 }, (_, i) => open(shard, member(shard, i))));
      for (const s of socks) expect(await s.sub(fn)).toEqual({ value: PAGES[fn](0) });
      await refused("after");
      const before = await inspect(shard);
      expect(before).toMatchObject({ queries: 1 });
      for (let n = 1; n <= 3; n++) {
        await put(shard, "val", String(n));
        for (const s of socks) await s.settle();
        expect(socks.map((s) => s.held.get(fn))).toEqual(socks.map(() => ({ value: PAGES[fn](n) })));
      }
      const { stats } = await inspect(shard);
      expect({ reruns: stats.reruns - before.stats.reruns, identityRuns: stats.identityRuns - before.stats.identityRuns }).toEqual({ reruns: 3, identityRuns: 0 });
      await expectTruth(shard, socks);
      for (const s of socks) s.c.close();
    });
  }

  it("the queries in between, called by somebody outside at the same version, do not hand out what a member's run left", async () => {
    const shard = "shares:vouch-memo";
    await put(shard, "val", "0");
    const inside = await open(shard, member(shard, 1));
    const outside = await open(shard, tokenOf({ subject: "x", claims: { org: "other", team: "vouch-memo" } }));
    for (const fn of ["orgDeep", "orgCaught"]) await inside.sub(fn);
    for (const fn of ["outer", "caught", "teamPage"]) await outside.sub(fn);
    const expected = async (n: number) => {
      await expectTruth(shard, [inside, outside]);
      expect(Object.keys(outside.held.get("outer")!)).toEqual(["error"]);
      expect([outside.held.get("caught"), outside.held.get("teamPage")]).toEqual([{ value: `closed ${n}` }, { value: { team: `closed ${n}` } }]);
    };
    await expected(0);
    await put(shard, "val", "1");
    await expected(1);
    for (const s of [inside, outside]) s.c.close();
  });

  it("a member whose claim changes loses the value, and gets it back with the claim", async () => {
    const shard = "shares:vouch-auth";
    await put(shard, "val", "0");
    const [a, b] = [await open(shard, member(shard, 1)), await open(shard, member(shard, 2))];
    for (const s of [a, b]) for (const fn of Object.keys(PAGES)) await s.sub(fn);
    await a.auth(tokenOf({ subject: "m1", claims: { org: "other" } }));
    await put(shard, "val", "1");
    await expectTruth(shard, [a, b]);
    expect(Object.keys(PAGES).map((fn) => Object.keys(a.held.get(fn)!))).toEqual([["error"], ["error"], ["error"]]);
    await a.auth(member(shard, 1));
    await put(shard, "val", "2");
    await expectTruth(shard, [a, b]);
    expect(a.held.get("orgDeep")).toEqual({ value: { deep: "org secret 2" } });
    for (const s of [a, b]) s.c.close();
  });

  it("another claim, or none, around it: a result per caller", async () => {
    const shard = "shares:vouch-other";
    await put(shard, "val", "0");
    const socks = await Promise.all([1, 2, 3].map((i) => open(shard, member(shard, i, { team: "vouch-other" }))));
    for (const s of socks) for (const fn of ["teamPage", "outer"]) await s.sub(fn);
    await expectTruth(shard, socks);
    expect(await inspect(shard)).toMatchObject({ queries: 6 });
    for (const s of socks) s.c.close();
  });
});

describe("a function that changes the identity it was given (#570)", () => {
  // As Ember's own tokens: no field of the token inside `claims`.
  const ember = (claims: Record<string, unknown>) => tokenOf({ subject: "eve", issuer: "https://idp.test", iat: 1, exp: 4_000_000_000, claims });
  const banned = () => ember({ banned: true, deep: { role: "guest" } });

  it("a query: its value stays that caller's, whose other checks still refuse", async () => {
    const shard = "shares:edited";
    await put(shard, "val", "0");
    const a = await open(shard, banned());
    for (const fn of ["page", "secret", "gated"]) await a.sub(fn);
    const b = await open(shard, ember({ deep: { role: "guest" } }));
    const root = await open(shard, ember({ deep: { role: "admin" } }));
    for (const s of [b, root]) await s.sub("page");
    expect([a, b, root].map((s) => s.held.get("page"))).toEqual([{ value: "banned guest 0" }, { value: "ok guest 0" }, { value: "ok admin 0" }]);
    await put(shard, "val", "1");
    await expectTruth(shard, [a, b, root]);
    expect(["secret", "gated"].map((fn) => a.held.get(fn))).toEqual([{ error: "banned" }, { error: "banned" }]);
    expect(await a.q("page")).toEqual({ value: "banned guest 1" });
    for (const s of [a, b, root]) s.c.close();
  });

  it("a mutation: the socket stays the caller it was", async () => {
    const shard = "shares:edited-mut";
    const a = await open(shard, banned());
    for (const mid of ["m1", "m2"]) {
      a.c.send({ t: "mut", mid, fn: "app:edit", args: {} });
      expect(await a.c.waitFor((m) => m.t === "mres" && m.mid === mid)).toMatchObject({ ok: true, value: "banned guest" });
    }
    expect(await a.sub("secret")).toEqual({ error: "banned" });
    expect(await a.sub("mine")).toEqual({ value: "eve none" });
    a.c.close();
  });

  it("the app's `verify` changes the identity that it gave: the socket keeps the one it was opened with", async () => {
    const shard = "shares:edited-hook";
    const token = banned();
    const a = await open(shard, token);
    edit(known.get(token)!);
    expect(await a.sub("page")).toEqual({ value: "banned guest none" });
    expect(await a.sub("secret")).toEqual({ error: "banned" });
    a.c.close();
  });

  it.each([
    ["an instance of a class", { role: new Role("guest") }],
    ["a typed array", { bits: new Int32Array(new ArrayBuffer(12), 4, 1) }],
    ["an ArrayBuffer", { raw: new ArrayBuffer(4) }],
    ["a DataView", { view: new DataView(new ArrayBuffer(4), 1, 2) }],
  ] as Array<[string, Kinds]>)("%s in the claims: a query that changes it changes no check, nor after a hibernation", async (what, claims) => {
    const shard = `shares:kinds-${what.replaceAll(" ", "-")}`;
    const token = ember({ ...claims });
    const a = await open(shard, token);
    // Twice each: what the first run changed is what the second would read.
    for (let i = 0; i < 2; i++) {
      expect(await a.q("promote")).toEqual({ value: false });
      expect(await a.q("adminOnly")).toEqual({ error: "not an admin" });
    }
    expect(await a.sub("adminOnly")).toEqual({ error: "not an admin" });
    await evictDurableObject(shardStub(shard));
    expect(await a.q("adminOnly")).toEqual({ error: "not an admin" });
    expect(await a.q("promote")).toEqual({ value: false });
    expect(await a.q("adminOnly")).toEqual({ error: "not an admin" });
    expect(isAdmin(known.get(token)!.claims as Kinds)).toBe(false);
    a.c.close();
  });

  it.each([
    ["Uint8Array", new Uint8Array(new ArrayBuffer(20_000), 0, 8)],
    ["Int32Array", new Int32Array(new ArrayBuffer(20_000), 0, 1)],
  ] as Array<[string, Uint8Array | Int32Array]>)("a small %s over a large buffer takes only its own bytes of the socket's attachment", async (what, key) => {
    const shard = `shares:view-${what}`;
    const a = await open(shard, ember({ key }));
    expect(await a.q("promote")).toEqual({ value: false });
    const stored = await runInDurableObject(shardStub(shard), (_, state) =>
      state.getWebSockets().map((ws) => (ws.deserializeAttachment() as { identity?: Identity }).identity?.claims as { key?: Uint8Array | Int32Array } | undefined),
    );
    expect(stored.map((c) => c?.key?.buffer.byteLength)).toEqual([key.byteLength]);
    a.c.close();
  });

  it("an action and an HTTP action: what they call runs as the caller, and so does the next request of an app that keeps identities", async () => {
    const shard = "shares:edited-act";
    const identity = known.get(banned())!;
    const before = structuredClone(identity);
    const runner = new ActionRunner(getEmberConfig(), env as never, (s) => shardStub(s) as never);
    for (let i = 0; i < 2; i++) expect(await runner.run("app:editAction", {}, shard, identity)).toMatchObject({ ok: true, value: ["banned guest", "banned guest none"] });
    const handler = httpAction(async (ctx) => new Response(edit((await ctx.auth.getUserIdentity()) as Identity | null)));
    for (let i = 0; i < 2; i++) expect(await (await runner.runHttp({ path: "/x", method: "GET", handler, scope: [] } as never, new Request("http://ember/x"), identity)).text()).toBe("banned guest");
    expect(identity).toEqual(before);
  });
});

describe("the token's own fields (#570)", () => {
  it("tabs of one caller with their own tokens share what does not read them; a deny list of tokens does not leak", async () => {
    const shard = "tokens:tabs";
    await put(shard, "val", "0");
    const tabs = [await open(shard, issue("eve")), await open(shard, issue("eve")), await open(shard, issue("eve"))];
    await put(shard, "deny", known.get(tabs[1]!.token!)!.claims!.jti as string);
    for (const s of tabs) await s.sub("mine");
    expect(await inspect(shard)).toMatchObject({ queries: 1 });
    for (const s of tabs) for (const fn of ["jti", "spread", "gatedJti", "nested", "whole", "wholeNested"]) await s.sub(fn);
    await expectTruth(shard, tabs);
    expect(tabs.map((s) => s.held.get("jti"))).toEqual([{ value: "jti 0" }, { error: "denied" }, { value: "jti 0" }]);
    expect(tabs.map((s) => s.held.get("gatedJti"))).toEqual([{ value: "gatedJti 0" }, { error: "denied" }, { value: "gatedJti 0" }]);
    await put(shard, "val", "1");
    await put(shard, "deny", known.get(tabs[2]!.token!)!.claims!.jti as string);
    await expectTruth(shard, tabs);
    expect(tabs[2]!.held.get("nested")).toEqual({ value: "eve: denied" });
    for (const s of tabs) s.c.close();
  });

  it("a later re-run, on other data, is the first to read the token: split before anyone gets its value, and joined again after", async () => {
    const shard = "tokens:later";
    await put(shard, "val", "0");
    const tabs = [await open(shard, issue("eve")), await open(shard, issue("eve")), await open(shard, issue("bob"))];
    for (const s of tabs) for (const fn of ["later", "laterGate"]) await s.sub(fn);
    expect(await inspect(shard)).toMatchObject({ queries: 3, gates: 2 });
    // One of the two tokens of eve is on the list before anything reads it: their checks differ in the pass that splits.
    await put(shard, "deny", known.get(tabs[1]!.token!)!.claims!.jti as string);
    await put(shard, "strict", "on");
    await expectTruth(shard, tabs);
    expect(tabs.map((s) => "error" in s.held.get("laterGate")!)).toEqual([false, true, false]);
    expect(new Set(tabs.map((s) => JSON.stringify(s.held.get("later")))).size).toBe(3);
    expect(await inspect(shard)).toMatchObject({ gates: 3 });
    await put(shard, "deny", known.get(tabs[0]!.token!)!.claims!.jti as string);
    await expectTruth(shard, tabs);
    expect(tabs.map((s) => "error" in s.held.get("laterGate")!)).toEqual([true, true, false]);
    await put(shard, "strict", "off");
    await expectTruth(shard, tabs);
    // A new tab joins its caller's entry again, whatever its token.
    const before = (await inspect(shard)).queries;
    const tab = await open(shard, issue("eve"));
    await tab.sub("later");
    expect((await inspect(shard)).queries).toBe(before);
    await expectTruth(shard, [...tabs, tab]);
    for (const s of [...tabs, tab]) s.c.close();
  });

  it("a renewal runs only what read the token", async () => {
    const shard = "tokens:renewal";
    await put(shard, "val", "0");
    const s = await open(shard, issue("eve"));
    for (const fn of ["open", "mine", "secret", "gated", "names", "later"]) await s.sub(fn);
    const quiet = async (run: () => Promise<void>) => {
      const [a, sent] = [(await inspect(shard)).stats, { ...s.counts }];
      await run();
      const b = (await inspect(shard)).stats;
      return { identityRuns: b.identityRuns - a.identityRuns, gateRuns: b.gateRuns - a.gateRuns, renewals: b.authRenewals - a.authRenewals, snaps: s.counts.snap - sent.snap };
    };
    expect(await quiet(() => s.auth(issue("eve")))).toEqual({ identityRuns: 0, gateRuns: 0, renewals: 1, snaps: 0 });
    for (const fn of ["jti", "whole", "gatedJti"]) await s.sub(fn);
    // `jti` answers the same and is not sent; `whole` carries the token's fields.
    expect(await quiet(() => s.auth(issue("eve")))).toEqual({ identityRuns: 2, gateRuns: 1, renewals: 1, snaps: 1 });
    await expectTruth(shard, [s]);
    // The new token is on the deny list: known at once, not at the next commit.
    const bad = issue("eve");
    await put(shard, "deny", known.get(bad)!.claims!.jti as string);
    await s.auth(bad);
    await expectTruth(shard, [s]);
    expect(s.held.get("gatedJti")).toEqual({ error: "denied" });
    s.c.close();
  });

  it("the identity from a nested query: two tabs share a result that does not read the token, and a renewal does not run it", async () => {
    const shard = "tokens:nested-who";
    await put(shard, "val", "0");
    const tabs = [await open(shard, issue("eve")), await open(shard, issue("eve"))];
    for (const s of tabs) expect(await s.sub("whoMine")).toEqual({ value: "eve 0" });
    const before = await inspect(shard);
    expect(before).toMatchObject({ queries: 1 });
    await tabs[0]!.auth(issue("eve"));
    const after = await inspect(shard);
    expect(after.queries).toBe(1);
    expect(after.stats.identityRuns - before.stats.identityRuns).toBe(0);
    // Where the token is read, each has its own.
    for (const s of tabs) await s.sub("whoJti");
    expect(await inspect(shard)).toMatchObject({ queries: 3 });
    await put(shard, "val", "1");
    await expectTruth(shard, tabs);
    for (const s of tabs) s.c.close();
  });

  it("a renewal after a hibernation: a socket that read its token gets the new one's values, another stays dormant", async () => {
    const shard = "tokens:dormant";
    await put(shard, "val", "0");
    const reader = await open(shard, issue("eve"));
    const other = await open(shard, issue("eve"));
    for (const fn of ["whole", "mine"]) await reader.sub(fn);
    await other.sub("mine");
    await evictDurableObject(shardStub(shard));
    await other.auth(issue("eve"));
    expect((await inspect(shard)).stats.identityRuns).toBe(0);
    await reader.auth(issue("eve"));
    await expectTruth(shard, [reader, other]);
    // Which subscriptions read it may be found out by a commit only.
    await other.sub("later");
    await put(shard, "strict", "on");
    await evictDurableObject(shardStub(shard));
    await other.auth(issue("eve"));
    await expectTruth(shard, [reader, other]);
    // A token without a field that the one before had: its name is seen without reading it.
    await other.sub("names");
    await evictDurableObject(shardStub(shard));
    await other.auth(tokenOf({ subject: "eve", issuer: "https://idp.test", claims: {} }));
    await expectTruth(shard, [other]);
    expect(other.held.get("names")).toEqual({ value: [] });
    reader.c.close();
    other.c.close();
  });

  it("a socket whose attachment lacks the mark keeps the one that waking its subscriptions sets", async () => {
    const shard = "tokens:mark";
    await put(shard, "val", "0");
    const s = await open(shard, issue("eve"));
    await s.sub("whole");
    // As an attachment that an older runtime wrote.
    await runInDurableObject(shardStub(shard), (_i, state) => {
      for (const ws of state.getWebSockets()) {
        const { tok: _tok, ...att } = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment(att);
      }
    });
    await evictDurableObject(shardStub(shard));
    await s.sub("open");
    await evictDurableObject(shardStub(shard));
    await s.auth(issue("eve"));
    await expectTruth(shard, [s]);
    s.c.close();
  });

  it("entries of two tokens that ran before the split of the same commit: one change each", async () => {
    const shard = "tokens:twice";
    await put(shard, "val", "0");
    const tokens = [issue("eve"), issue("eve")];
    const socks: Sock[] = [];
    const tabs = async () => {
      for (const token of tokens) {
        const s = await open(shard, token);
        await s.sub("later");
        socks.push(s);
      }
    };
    await tabs();
    for (const on of ["on", "off"]) await put(shard, "strict", on);
    await tabs();
    await put(shard, "strict", "on");
    await expectTruth(shard, socks);
    for (const s of socks) s.c.close();
  });

  it("an HTTP run kept for the `sub` that follows goes to that identity only, whatever its claims are", async () => {
    const shard = "tokens:warm";
    await put(shard, "val", "0");
    const at = (ms: number) => tokenOf({ subject: "eve", claims: { since: new Date(ms) } });
    expect(await shardStub(shard).query(shard, "app:since", {}, known.get(at(1))!, false, { warm: true })).toMatchObject({ ok: true, value: "since 1" });
    const two = await open(shard, at(2));
    expect(await two.sub("since")).toEqual({ value: "since 2" });
    const one = await open(shard, at(1));
    const hits = async () => (await inspect(shard)).stats as unknown as { prefetchHits: number };
    const { prefetchHits } = await hits();
    expect(await one.sub("since")).toEqual({ value: "since 1" });
    expect((await hits()).prefetchHits).toBe(prefetchHits + 1);
    for (const s of [one, two]) s.c.close();
  });

  it("the first subscriber's token is gone: the entry runs with one that a subscriber has", async () => {
    const shard = "tokens:first-gone";
    await put(shard, "val", "0");
    const first = await open(shard, issue("eve"));
    const second = await open(shard, issue("eve"));
    for (const s of [first, second]) for (const fn of ["later", "laterGate"]) await s.sub(fn);
    await put(shard, "deny", known.get(first.token!)!.claims!.jti as string);
    first.c.close();
    await second.auth(issue("eve"));
    await put(shard, "val", "1");
    const runsAs = await runInDurableObject(shardStub(shard), (i) => {
      const { queries, gates } = i as unknown as Record<"queries" | "gates", Map<string, { who: string; ctx: { identity: Identity | null } }>>;
      return [...queries.values(), ...gates.values()].filter((e) => e.who !== "*").map((e) => e.ctx.identity?.claims?.jti);
    });
    expect(runsAs).toEqual([known.get(second.token!)!.claims!.jti, known.get(second.token!)!.claims!.jti]);
    await put(shard, "strict", "on");
    await expectTruth(shard, [second]);
    expect(second.held.get("laterGate")).toEqual({ value: "laterGate 1" });
    second.c.close();
  });

  it("how many results are kept: one for everyone signed out, one per caller however many tabs and refreshes", async () => {
    const kept = async (name: string, tokens: Array<() => string | undefined>) => {
      const shard = `tokens:kept-${name}`;
      await put(shard, "val", "0");
      const socks = await Promise.all(tokens.map((t) => open(shard, t())));
      await Promise.all(socks.flatMap((s) => [s.sub("open"), s.sub("mine"), s.sub("gated")]));
      const count = async () => {
        const { queries, gates } = await inspect(shard);
        return { queries, gates };
      };
      const first = await count();
      for (const [i, s] of socks.entries()) if (s.token) await s.auth(tokens[i]!()!);
      await put(shard, "val", "1");
      expect(await count()).toEqual(first);
      await expectTruth(shard, socks);
      for (const s of socks) s.c.close();
      return first;
    };
    // `open` and `gated` are one result for all; `mine` and the check of `gated` are each caller's.
    expect(await kept("signed-out", Array.from({ length: 6 }, () => () => undefined))).toEqual({ queries: 3, gates: 1 });
    const tabs = (sid: (user: number, tab: number) => string) => [0, 1].flatMap((u) => [0, 1, 2].map((t) => () => issue(`u${u}`, { sid: sid(u, t) })));
    expect(await kept("one-session", tabs((u) => `s${u}`))).toEqual({ queries: 2 + 2, gates: 2 });
    // Sessions are told apart: a function may read `sid`.
    expect(await kept("sessions", tabs((u, t) => `s${u}${t}`))).toEqual({ queries: 2 + 6, gates: 6 });
  });

  it("an HTTP query's tag is that of a subscription of the same caller, and of another token when it read one", async () => {
    const shard = "tokens:http";
    await put(shard, "val", "0");
    const [one, two] = [issue("eve"), issue("eve")];
    for (const [fn, shared] of [["mine", true], ["whole", false]] as const) {
      const r = await shardStub(shard).query(shard, `app:${fn}`, {}, known.get(one)!);
      if (!r.ok || !("ik" in r)) throw new Error("no ik");
      for (const [token, same] of [[one, true], [two, shared]] as const) {
        const s = await open(shard, token);
        await s.sub(fn, { version: r.version, epoch: r.epoch!, ik: r.ik! });
        expect(s.counts, `${fn} ${token}`).toMatchObject(same ? { unchanged: 1, snap: 0 } : { unchanged: 0, snap: 1 });
        s.c.close();
      }
    }
  });
});

describe("the ids", () => {
  const id = (claims: Record<string, unknown>, more: object = {}) => ({ subject: "eve", claims, ...more }) as Identity;
  it("tell apart whatever a function can tell apart", () => {
    const all: Identity[] = [
      id({}),
      id({}, { issuer: "a" }),
      { subject: "eve" },
      { subject: "a|eve" },
      { subject: "anon" },
      id({ a: 1 }),
      id({ a: "1" }),
      id({ a: 1n }),
      id({ a: { $int64: "1" } }),
      id({ a: null }),
      id({ a: [undefined] }),
      id({ a: [null] }),
      id({ a: {} }),
      id({ a: [] }),
      id({ a: { b: 1 } }),
      id({ a: [["b", 1]] }),
      id({ a: -0 }),
      id({ a: 0 }),
      id({ a: new Date(1) }),
      id({ a: new Date(2) }),
      id({ a: new Uint8Array([1, 23]) }),
      id({ a: new Uint8Array([12, 3]) }),
      id({ a: new Map([["x", 1]]) }),
      id({ a: new Map([["x", 2]]) }),
      id(JSON.parse('{"__proto__":{"admin":true}}') as Record<string, unknown>),
      id({ a: JSON.parse('{"__proto__":1}') as unknown }),
      id({}, { extra: 1 }),
      id({ jti: "x" }),
      id({}, { jti: "x" }),
    ];
    expect(new Set(all.map(callerId)).size).toBe(all.length);
    for (const a of all) for (const b of all) if (a !== b && !(a.claims?.jti || b.claims?.jti || "jti" in a || "jti" in b)) expect(sameIdentityClaims(a, b)).toBe(false);
  });
  it("ignore the order of keys, an undefined field, and the token's fields where a caller is meant", () => {
    expect(callerId(id({ a: 1, b: { c: 1, d: 2 } }))).toBe(callerId(id({ b: { d: 2, c: 1 }, a: 1, z: undefined })));
    const [a, b] = [id({ jti: "1", iat: 1 }, { exp: 1 }), id({ jti: "2", iat: 2 }, { exp: 2 })];
    expect(callerId(a)).toBe(callerId(b));
    expect(tokenId(a)).not.toBe(tokenId(b));
    expect(sameIdentityClaims(a, id({}))).toBe(true);
    expect(sameIdentityClaims(null, null)).toBe(true);
    expect(sameIdentityClaims(null, a)).toBe(false);
  });
  it("have 192 bits, and fit in `resume.ik`", () => {
    expect(callerId(id({}))).toMatch(/^[\w-]{32}$/);
    expect(tokenId(id({ jti: "x" }))).toMatch(/^[\w-]{32}$/);
  });
});

describe("whatever happens, each socket holds what its own identity gets", () => {
  for (const seed of [1, 2, 3, 4]) {
    it(`random subscriptions, commits, renewals, claim changes and wakes (seed ${seed})`, async () => {
      let x = seed * 2654435761;
      const rnd = (n: number) => {
        x = Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9;
        return ((x ^ (x >>> 13)) >>> 0) % n;
      };
      const shard = `shares:fuzz-${seed}`;
      const users = ["eve", "bob"];
      const claims = [{}, { banned: true, deep: { role: "guest" } }, { plan: "b" }, { org: `fuzz-${seed}` }, { org: `fuzz-${seed}`, team: `fuzz-${seed}` }, { team: `fuzz-${seed}` }];
      const fresh = () => issue(users[rnd(2)]!, claims[rnd(claims.length)]);
      const who = new Map<Sock, [string, Record<string, unknown>]>();
      const join = async () => {
        const as: [string, Record<string, unknown>] = [users[rnd(2)]!, claims[rnd(claims.length)]!];
        const s = await open(shard, rnd(6) ? issue(...as) : undefined);
        who.set(s, as);
        return s;
      };
      const socks = [await join(), await join(), await join(), await join()];
      // Two tabs of one caller, always.
      who.set(socks[1]!, ["eve", {}]).set(socks[2]!, ["eve", {}]);
      for (const s of socks.slice(1, 3)) await s.auth(issue("eve"));
      for (let i = 0; i < 45; i++) {
        const s = socks[rnd(socks.length)]!;
        const op = rnd(12);
        if (op < 4) {
          const fn = QUERIES[rnd(QUERIES.length)]!;
          if (!s.held.has(fn)) await s.sub(fn);
        } else if (op < 6) await put(shard, "val", String(i));
        else if (op === 6) await put(shard, "strict", rnd(2) ? "on" : "off");
        else if (op === 7 && s.token) await put(shard, "deny", known.get(s.token)!.claims!.jti as string);
        else if (op < 10 && s.token) await s.auth(issue(...who.get(s)!));
        else if (op === 10) {
          const next = fresh();
          who.set(s, [known.get(next)!.subject, claims.find((c) => JSON.stringify(c) === JSON.stringify((({ jti: _j, iat: _i, ...c }) => c)(known.get(next)!.claims as Record<string, unknown>)))!]);
          await s.auth(next);
        } else if (op === 11) await evictDurableObject(shardStub(shard));
        await expectTruth(shard, socks, `step ${i} op ${op}`);
      }
      for (const s of socks) s.c.close();
    });
  }
});
