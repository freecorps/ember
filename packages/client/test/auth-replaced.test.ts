// A token source replaced before it answered, and what was started meanwhile: nothing the source before still says
// reaches the socket, nothing of its user is shown, answered or written as the next one's, and nothing waits for it.
// (auth-matrix.test.ts crosses these; auth-walk.test.ts walks them at random.)
import { describe, expect, it, vi } from "vitest";
import { KeyValuePendingStorage, unsafeRef, watchAuth, type ClientPlugin, type EmberClientOptions, type EmberError, type PendingMutationRecord } from "../src/index.ts";
import type { FakeServerOptions, FakeSocket } from "../src/testing.ts";
import { gate, holdOpening, makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");
const EXP = 4_000_000_000;
const body = (sub: string, n: number) => Buffer.from(JSON.stringify({ sub, n, exp: EXP })).toString("base64url");
const kinds = { jwt: (sub: string, n = 0) => `x.${body(sub, n)}.y`, opaque: (sub: string, n = 0) => `sess-${body(sub, n)}` };
const { jwt, opaque } = kinds;
const subject = (t: string) => (JSON.parse(Buffer.from(t.startsWith("sess-") ? t.slice(5) : t.split(".")[1]!, "base64url").toString()) as { sub: string }).sub;
const never = () => new Promise<string>(() => {});

/** What it was given, as it was then. */
const disk = () => {
  const m = new Map<string, string>();
  return new KeyValuePendingStorage({ getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) });
};

const server = (o: FakeServerOptions = {}) =>
  messagesServer({
    ident: true,
    query: true,
    verify: (t) => ({ subject: subject(t), exp: EXP }),
    queries: { "users:mine": (db, { k }, ctx) => `${ctx.identity?.subject ?? "nobody"} ${k ?? 0} ${db.all("messages").length}` },
    mutations: { "messages:send": (db, { as }, ctx) => db.insert("messages", { as, by: ctx.identity?.subject ?? "nobody" }) },
    ...o,
  });
type Server = ReturnType<typeof server>;
const rows = (s: Server) => s.rows(SHARD, "messages").map((r) => `${r.as} as ${r.by}`);
const frames = (x: FakeSocket, t: string) => x.sent.filter((m) => m !== "ping" && m.t === t) as any[];
const whose = (v: unknown) => (v === undefined ? undefined : String(v).split(" ")[0]);
const ended = (p: Promise<unknown>) => p.then(() => "ran", (e: EmberError) => [e.code, e.outcome]);

/** A client signed in as ana, with a subscription that showed her value. */
async function ana(s: Server, opts: Partial<EmberClientOptions> = {}) {
  const c = makeClient(s, { auth: () => jwt("ana"), onError: () => {}, ...opts });
  const w = watchAuth(c);
  const value = (k = 0) => c.localQueryResult(mine, k ? { k } : {})?.value as string | undefined;
  const shown: unknown[] = [];
  c.subscribe(mine, {}, {}, (x) => void shown.push(whose(x.value)));
  await until(() => whose(value()) === "ana");
  return { c, w, value, shown, socket: () => s.open(SHARD)[0]!, write: (as: string) => ended(c.mutation(send, { as })) };
}

describe("a source replaced while it is asked for the token after a refused one", () => {
  const late = { "another token of ana's": jwt("ana", 2), "no token": null, "an error": new Error("offline"), nothing: undefined };
  for (const refused of ["expired", "revoked"] as const)
    for (const [what, answer] of Object.entries(late))
      for (const to of ["bob", null] as const)
        it(`${refused}; it then answers ${what}: the socket runs as ${to ?? "nobody"} and only that`, async () => {
          const s = server();
          let answered!: (t: string | null | Promise<never>) => void;
          let asked = 0;
          const errors: string[] = [];
          const x = await ana(s, { onError: (e) => void errors.push(e.code), auth: () => (asked++ ? new Promise<string | null>((r) => (answered = r)) : jwt("ana")) });
          if (refused === "revoked") s.revokeSockets(SHARD);
          else s.expireAuth(SHARD);
          await until(() => asked === 2);
          const hers = x.write("ana");
          await tick();
          x.shown.length = 0;
          if (to) x.c.setAuth(() => jwt(to));
          else x.c.clearAuth();
          await until(() => whose(x.value()) === (to ?? "nobody"));
          if (answer !== undefined) answered(answer instanceof Error ? Promise.reject(answer) : answer);
          await tick(10);
          // Not `refreshing` for a user whose token nobody refused.
          expect(x.w.getSnapshot()).toEqual({ status: to ? "authenticated" : "unauthenticated", refreshing: false });
          expect(frames(x.socket(), "auth").map((m) => m.token)).toEqual(to ? [null, jwt(to)] : [null]);
          expect(x.socket().identity?.subject ?? null).toBe(to);
          expect(x.shown).not.toContain("ana");
          expect(errors).toEqual([]);
          // Her refused write does not wait for a source that is gone. (Signed out, it waits for her.)
          if (to) expect(await Promise.race([hers, tick(5)])).toEqual(["identity_changed", "rejected"]);
          expect(await x.write(to ?? "nobody")).toBe("ran");
          expect(rows(s)).toEqual([to ? "bob as bob" : "nobody as nobody"]);
          x.c.close();
        });

  it("the source before never answers, and two refusals asked it: the next user's own expiry is renewed", async () => {
    const s = server();
    let asked = 0;
    const x = await ana(s, { auth: () => (asked++ ? never() : jwt("ana")) });
    s.expireAuth(SHARD);
    await until(() => asked === 2);
    s.revokeSockets(SHARD);
    await until(() => asked === 3);
    x.c.subscribe(mine, { k: 1 }, {}, () => {});
    let n = 0;
    x.c.setAuth(() => jwt("bob", n++));
    await until(() => whose(x.value()) === "bob" && whose(x.value(1)) === "bob");
    s.expireAuth(SHARD);
    await until(() => frames(x.socket(), "auth").at(-1).token === jwt("bob", 1));
    expect(await x.write("bob")).toBe("ran");
    x.c.close();
  });

  it("a hello refused as revoked waits for its next try: the next user does not wait with it", async () => {
    let refuse = false;
    const s = server({ revoked: (t) => refuse && subject(t) === "ana" });
    let n = 0;
    const x = await ana(s, { auth: () => jwt("ana", n++) });
    refuse = true;
    s.dropAll(SHARD);
    // Refused at once and with the first fresh token: the next is a second away.
    await until(() => n >= 3 && x.c.connectionState().shards[SHARD] === "waiting");
    const t0 = Date.now();
    x.c.setAuth(() => jwt("bob"));
    await until(() => whose(x.value()) === "bob");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(x.w.getSnapshot()).toEqual({ status: "authenticated", refreshing: false });
    x.c.close();
  });

  it("`pipelineConnect: false`: a socket that waits for the source before starts over with the next one", async () => {
    const s = server();
    const c = makeClient(s, { auth: never, pipelineConnect: false });
    c.subscribe(mine, {}, {}, () => {});
    await tick(5);
    c.setAuth(() => jwt("bob"));
    await until(() => whose(c.localQueryResult(mine, {})?.value) === "bob");
    c.close();
  });
});

describe("whose a mutation is", () => {
  const fails = () => Promise.reject(new Error("offline"));
  for (const [what, source] of Object.entries({ "never answered": never, failed: fails }))
    it(`called while bob's source ${what}, then carol's: nobody's, so it does not run`, async () => {
      const s = server();
      const x = await ana(s);
      x.c.setAuth(source);
      const bobs = x.write("bob");
      await tick(5);
      x.c.setAuth(() => jwt("carol"));
      expect(await bobs).toEqual(["identity_changed", "rejected"]);
      expect(await x.write("carol")).toBe("ran");
      expect(rows(s)).toEqual(["carol as carol"]);
      x.c.close();
    });

  it("called at startup before the first source answered, then another source: the same", async () => {
    const s = server();
    const c = makeClient(s, { auth: never });
    const first = ended(c.mutation(send, { as: "?" }));
    await tick(5);
    c.setAuth(() => jwt("carol"));
    expect(await first).toEqual(["identity_changed", "rejected"]);
    await until(() => watchAuth(c).getSnapshot().status === "authenticated");
    expect(rows(s)).toEqual([]);
    c.close();
  });

  for (const kind of ["jwt", "opaque"] as const)
    it(`called at startup, it is the first user's that the source names (${kind}), also if the next one comes before it is sent`, async () => {
      const s = server();
      const open = holdOpening(s);
      const token = { now: kinds[kind]("ana") };
      const c = makeClient(s, { auth: () => tick(2).then(() => token.now) });
      const anas = ended(c.mutation(send, { as: "ana" }));
      await until(() => watchAuth(c).getSnapshot().status === "authenticated");
      expect(s.open(SHARD)).toEqual([]);
      // (Another opaque token of the same source may be the same user's: only a `setAuth` says that it is not.)
      if (kind === "jwt") {
        token.now = jwt("bob");
        await (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
      } else c.setAuth(() => opaque("bob"));
      open();
      expect(await anas).toEqual(["identity_changed", "rejected"]);
      expect(await ended(c.mutation(send, { as: "bob" }))).toBe("ran");
      expect(rows(s)).toEqual(["bob as bob"]);
      c.close();
    });

  for (const source of [undefined, () => null])
    it(`called signed out (${source ? "the source says so" : "no source"}) and not sent yet, it runs as who signs in`, async () => {
      const s = server({ openDelayMs: 100 });
      const c = makeClient(s, source ? { auth: source } : {});
      const call = ended(c.mutation(send, { as: "nobody" }));
      await tick(5);
      c.setAuth(() => jwt("bob"));
      expect(await call).toBe("ran");
      expect(rows(s)).toEqual(["nobody as bob"]);
      c.close();
    });

  /** The shard runs the next mutation, and its answer never arrives. */
  const loseAnswer = async (s: Server, call: () => Promise<unknown>) => {
    const n = rows(s).length;
    const socket = s.open(SHARD)[0]!;
    socket.hold();
    const p = call();
    await until(() => rows(s).length === n + 1);
    return { p, socket };
  };

  it("called signed out, and its answer was lost: never again as who signs in, and its caller hears that it may have run", async () => {
    const s = server();
    const c = makeClient(s, { auth: () => null });
    expect(await ended(c.mutation(send, { as: "nobody" }))).toBe("ran");
    const { p, socket } = await loseAnswer(s, () => c.mutation(send, { as: "nobody" }));
    c.setAuth(() => jwt("bob"));
    socket.drop();
    await expect(p).rejects.toMatchObject({ code: "identity_changed", outcome: "unknown", message: expect.stringContaining("may have run") });
    expect(rows(s)).toEqual(["nobody as nobody", "nobody as nobody"]);
    c.close();
  });

  it("the same after a reload: the storage knows that it went out signed out", async () => {
    const s = server();
    const storage = disk();
    const a = makeClient(s, { auth: () => null, storage });
    expect(await ended(a.mutation(send, { as: "nobody" }))).toBe("ran");
    const { p } = await loseAnswer(s, () => a.mutation(send, { as: "nobody" }));
    void p.catch(() => {});
    await tick();
    expect(await storage.load()).toEqual([expect.objectContaining({ sentSignedOut: true })]);
    a.close();
    const results: unknown[] = [];
    const b = makeClient(s, { auth: () => jwt("bob"), storage, onRestoredMutationResult: (_, r) => void results.push(r.ok ? "ran" : [r.error.code, r.error.outcome]) });
    await until(() => results.length);
    expect(results).toEqual([["identity_changed", "unknown"]]);
    expect(rows(s)).toHaveLength(2);
    b.close();
  });

  for (const kind of ["jwt", "opaque"] as const)
    it(`called signed out, it went out as ana (${kind}) and its answer was lost: it is hers from then on`, async () => {
      let lose = true;
      const s: Server = server({
        mutations: {
          "messages:send": (db, { as }, ctx) => {
            // The answer to the first one stays on its way.
            if (lose) s.open(SHARD)[0]!.hold();
            lose = false;
            return db.insert("messages", { as, by: ctx.identity?.subject ?? "nobody" });
          },
        },
      });
      const open = holdOpening(s);
      const c = makeClient(s, { auth: () => null });
      const call = ended(c.mutation(send, { as: "nobody" }));
      await tick();
      c.setAuth(() => kinds[kind]("ana"));
      await until(() => watchAuth(c).getSnapshot().status === "authenticated");
      open();
      await until(() => rows(s).length === 1);
      c.clearAuth();
      s.dropAll(SHARD);
      expect(await ended(c.mutation(send, { as: "nobody" }))).toBe("ran");
      expect(rows(s)).toEqual(["nobody as ana", "nobody as nobody"]);
      c.setAuth(() => jwt("bob"));
      expect(await call).toEqual(["identity_changed", "unknown"]);
      expect(rows(s)).toHaveLength(2);
      c.close();
    });

  it("the same when the source it was called under then answers for ana, and after her for bob", async () => {
    let lose = false;
    const s: Server = server({
      mutations: {
        "messages:send": (db, { as }, ctx) => {
          if (lose) s.open(SHARD)[0]!.hold();
          lose = false;
          return db.insert("messages", { as, by: ctx.identity?.subject ?? "nobody" });
        },
      },
    });
    let token: string | null = null;
    const storage = disk();
    const open = holdOpening(s);
    const c = makeClient(s, { auth: () => token, storage });
    const again = () => (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    lose = true;
    const call = ended(c.mutation(send, { as: "nobody" }));
    await tick();
    token = jwt("ana");
    await again();
    open();
    await until(() => rows(s).length === 1);
    expect(rows(s)).toEqual(["nobody as ana"]);
    expect(await storage.load()).toEqual([expect.objectContaining({ identity: expect.objectContaining({ subject: "ana" }) })]);
    token = jwt("bob");
    await again();
    s.dropAll(SHARD);
    expect(await call).toEqual(["identity_changed", "unknown"]);
    expect(await ended(c.mutation(send, { as: "bob" }))).toBe("ran");
    expect(rows(s)).toEqual(["nobody as ana", "bob as bob"]);
    c.close();
  });

  it("called while the source is asked, and a plugin still seals it: stored only sealed", async () => {
    const s = server();
    const storage = disk();
    const stored: PendingMutationRecord[] = [];
    const put = storage.put.bind(storage);
    storage.put = (r) => (stored.push(structuredClone(r)), put(r));
    const sealed = gate();
    const plugin: ClientPlugin = { name: "seal", mutationArgs: (args) => sealed.opened.then(() => ({ wireArgs: { as: args.as, sealed: true } })) };
    const c = makeClient(s, { auth: () => tick(5).then(() => jwt("ana")), storage, plugins: [plugin] });
    const call = ended(c.mutation(send, { as: "ana", secret: "plain" }));
    // The source answers first, and what that brings has its time.
    await until(() => watchAuth(c).getSnapshot().status === "authenticated");
    await tick(5);
    sealed.open();
    expect(await call).toBe("ran");
    expect(stored.length).toBeGreaterThan(0);
    for (const x of stored) expect(x).toMatchObject({ args: { as: "ana", sealed: true }, identity: { subject: "ana" } });
    expect(JSON.stringify(stored)).not.toContain("plain");
    c.close();
  });

  it("called right after a sign-out, on a socket that is still the user's: nobody's", async () => {
    const s = server();
    const x = await ana(s);
    const session = s.open(SHARD)[0]!;
    // The shard has not answered this `auth` yet: the socket is nobody's for certain, and whose it is not known.
    x.c.setAuth(() => opaque("ana"));
    session.hold();
    await until(() => session.identity?.subject === "ana" && frames(session, "auth").length > 1);
    x.c.clearAuth();
    const call = x.write("nobody");
    session.release();
    expect(await call).toBe("ran");
    expect(rows(s)).toEqual(["nobody as nobody"]);
    x.c.close();
  });
});

describe("what is asked while the new source is", () => {
  for (const kind of ["jwt", "opaque"] as const)
    for (const to of ["bob", null] as const)
      it(`a subscription (${kind}, to ${to ?? "nobody"}): nothing of ana's, before or after the source answers`, async () => {
        const s = server();
        const x = await ana(s, { auth: () => kinds[kind]("ana") });
        const { socket } = x;
        const w = socket();
        const answer = gate();
        x.c.setAuth(async () => (await answer.opened, to && kinds[kind](to)));
        const shown: unknown[] = [];
        x.c.subscribe(mine, { k: 1 }, {}, (v) => void shown.push(whose(v.value)));
        await tick(5);
        expect(x.value(1)).toBe(undefined);
        // The answers to who is there now take their time.
        w.hold();
        answer.open();
        await tick(15);
        expect(x.value(1)).toBe(undefined);
        w.release();
        await until(() => whose(x.value(1)) === (to ?? "nobody"));
        expect(shown.filter((v) => v !== undefined)).toEqual([to ?? "nobody"]);
        // Asked for once, as them.
        expect(frames(w, "sub").filter((m) => m.args.k === 1)).toHaveLength(1);
        x.c.close();
      });

  it("an answer for ana that comes then is not shown; the new source gives her token again: asked again, and shown", async () => {
    const s = server();
    const x = await ana(s);
    const w = x.socket();
    w.hold();
    const shown: unknown[] = [];
    x.c.subscribe(mine, { k: 1 }, {}, (v) => void shown.push(whose(v.value)));
    await tick(2);
    const answer = gate();
    x.c.setAuth(async () => (await answer.opened, jwt("ana")));
    w.release();
    await tick(5);
    expect(shown).toEqual([]);
    answer.open();
    await until(() => whose(x.value(1)) === "ana");
    // The value already there stayed.
    expect(whose(x.value())).toBe("ana");
    expect(x.shown).toEqual(["ana"]);
    x.c.close();
  });

  it("a subscription made before the new source fails: asked again by itself", async () => {
    const s = server();
    const x = await ana(s);
    let n = 0;
    x.c.setAuth(() => (n++ ? Promise.resolve(jwt("bob")) : Promise.reject(new Error("offline"))));
    x.c.subscribe(mine, { k: 1 }, {}, () => {});
    // (The first try again comes after two seconds.)
    await until(() => whose(x.value(1)) === "bob", 5_000);
    x.c.close();
  }, 10_000);

  it("an opaque token refused only then: the socket is signed out, and nobody's values are not the next user's", async () => {
    const s = server({ verify: (t) => (subject(t) === "bad" ? null : { subject: subject(t), exp: EXP }) });
    let token = opaque("ana");
    const x = await ana(s, { auth: () => token });
    const w = x.socket();
    w.hold();
    token = opaque("bad");
    await (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    await until(() => frames(w, "auth").length > 0);
    x.shown.length = 0;
    x.c.setAuth(async () => (await tick(20), opaque("carol")));
    x.c.subscribe(mine, { k: 1 }, {}, (v) => void x.shown.push(whose(v.value)));
    w.release();
    await until(() => whose(x.value()) === "carol" && whose(x.value(1)) === "carol");
    expect(x.shown).not.toContain("nobody");
    x.c.close();
  });

  it("an error on the screen is not replaced by ana's next value", async () => {
    const s: Server = server({
      queries: {
        "users:mine": (db, _a, ctx) => {
          const n = db.all("messages").length;
          if (n === 1) throw new Error("no");
          return `${ctx.identity?.subject ?? "nobody"} ${n}`;
        },
      },
    });
    const x = await ana(s);
    const status = () => x.c.localQueryResult(mine, {})?.status;
    s.mutateDirect(SHARD, "messages:send", { as: "nobody" });
    await until(() => status() === "error");
    x.shown.length = 0;
    x.c.setAuth(async () => (await tick(20), jwt("bob")));
    s.mutateDirect(SHARD, "messages:send", { as: "nobody" });
    await until(() => whose(x.value()) === "bob");
    expect(x.shown).not.toContain("ana");
    x.c.close();
  });

  it("a subscription made after the new source failed asks it again", async () => {
    const s = server();
    const x = await ana(s);
    let n = 0;
    x.c.setAuth(() => (n++ ? Promise.resolve(jwt("bob")) : Promise.reject(new Error("offline"))));
    await until(() => n === 1);
    await tick();
    x.c.subscribe(mine, { k: 1 }, {}, () => {});
    await until(() => whose(x.value(1)) === "bob");
    x.c.close();
  });

  it("a one-shot query while a refused bob's socket waits for its next token: never nobody's answer", async () => {
    let refuse = true;
    const s = server({ revoked: (t) => refuse && subject(t) === "bob" });
    const x = await ana(s);
    let n = 0;
    x.c.setAuth(() => jwt("bob", n++));
    await until(() => n >= 2 && x.w.getSnapshot().refreshing);
    await tick(10);
    const asked = x.c.query(mine, {}).then(whose, (e: EmberError) => e.code);
    refuse = false;
    expect(await asked).toBe("bob");
    x.c.close();
  });
});

describe("a subscription asked for again gets a new qid", () => {
  it("so an answer to the old one says nothing of the `auth` between them", async () => {
    const s = server();
    const x = await ana(s);
    const w = x.socket();
    const conn = [...(x.c as unknown as { conns: Map<string, { qids: Map<string, unknown> }> }).conns.values()][0]!;
    const old = [...conn.qids.keys()][0]!;
    // The shard's diff does not fit, and an `unchanged` about a value nobody offered: both ask again.
    w.onmessage?.({ data: JSON.stringify({ t: "patch", version: 9, changes: [{ qid: old, diff: { nonsense: true } }] }) });
    const second = [...conn.qids.keys()][0]!;
    expect(second).not.toBe(old);
    w.onmessage?.({ data: JSON.stringify({ t: "snap", qid: second, version: 9, unchanged: true }) });
    const third = [...conn.qids.keys()][0]!;
    expect([old, second]).not.toContain(third);
    await tick();
    const wire = w.sent.flatMap((m) => (m !== "ping" && (m.t === "sub" || m.t === "unsub") ? [`${m.t} ${String(m.qid)}`] : []));
    expect(wire).toEqual([`sub ${old}`, `unsub ${old}`, `sub ${second}`, `unsub ${second}`, `sub ${third}`]);
    x.c.close();
  });
});

describe("optimistic values are their caller's", () => {
  const optimistic = { optimisticUpdate: (store: any) => store.updateQuery(mine, {}, () => "ana optimistic") };
  for (const [what, to] of [["bob signs in", () => jwt("bob")], ["bob signs in, with an opaque token", () => opaque("bob")], ["ana signs out", undefined], ["the source says that nobody is signed in", () => null]] as const)
    it(`${what}: ana's leave the screen`, async () => {
      const s = server();
      const x = await ana(s);
      s.holdMutations(SHARD);
      const hers = x.c.mutation(send, { as: "ana" }, optimistic).catch(() => {});
      expect(x.value()).toBe("ana optimistic");
      await tick();
      x.shown.length = 0;
      x.c.setAuth(to as never);
      await until(() => whose(x.value()) === (to?.() ? "bob" : "nobody"));
      expect(x.shown).not.toContain("ana");
      // They do not come back while the next source is asked.
      x.c.setAuth(never);
      expect(whose(x.value())).toBe(to?.() ? "bob" : "nobody");
      await tick(5);
      expect(x.shown).not.toContain("ana");
      s.releaseMutations(SHARD);
      await hers;
      x.c.close();
    });

  it("the same user from a new source: they stay, also while it is asked", async () => {
    const s = server();
    const x = await ana(s);
    s.holdMutations(SHARD);
    const hers = x.c.mutation(send, { as: "ana" }, optimistic);
    await tick();
    x.shown.length = 0;
    x.c.setAuth(async () => (await tick(5), jwt("ana", 1)));
    await until(() => x.w.getSnapshot().status === "authenticated");
    expect(x.value()).toBe("ana optimistic");
    expect(x.shown).toEqual([]);
    s.releaseMutations(SHARD);
    await hers;
    x.c.close();
  });

  it("a listener called in the middle of the change sees nothing of ana's in any other query", async () => {
    const s = server();
    const x = await ana(s);
    s.holdMutations(SHARD);
    x.c.subscribe(mine, { k: 1 }, {}, () => {});
    await until(() => x.value(1));
    // Not sent, so that the change drops it (and calls the listeners).
    s.dropAll(SHARD);
    void x.c.mutation(send, { as: "ana" }, optimistic).catch(() => {});
    const token = () => (x.c as unknown as { token: string | null }).token;
    const wrong: unknown[] = [];
    const look = vi.fn(() => {
      const now = token();
      if (now && subject(now) === "bob") for (const v of [x.value(), x.value(1)]) if (whose(v) === "ana") wrong.push(v);
    });
    x.c.subscribe(mine, {}, {}, look);
    x.c.subscribe(mine, { k: 1 }, {}, look);
    x.c.setAuth(() => jwt("bob"));
    await until(() => whose(x.value()) === "bob" && whose(x.value(1)) === "bob");
    expect(look).toHaveBeenCalled();
    expect(wrong).toEqual([]);
    x.c.close();
  });
});

describe("a mutation called as the client starts, and dropped by a sign-in while the stored ones are read (#824)", () => {
  /** Reads what is there when asked, and answers `ms` later. */
  const slow = (ms: number) => {
    const storage = disk();
    const load = storage.load.bind(storage);
    const slowly = async () => {
      await tick(ms);
      const records = await load();
      await tick(ms);
      return records;
    };
    return Object.assign(storage, { load: slowly });
  };

  it.each([
    ["a microtask later, in memory", undefined, 0],
    ["while a slow storage answers", 20, 30],
  ] as const)("%s: it was not sent, as its caller hears, and nobody else writes it", async (_, ms, after) => {
    const s = server();
    const restored: unknown[] = [];
    const c = makeClient(s, { auth: never, ...(ms ? { storage: slow(ms) } : {}), onError: () => {}, onRestoredMutationResult: (_r, x) => void restored.push(x.ok) });
    const call = ended(c.mutation(send, { as: "ana" }));
    if (after) await tick(after);
    else await Promise.resolve();
    c.setAuth(() => jwt("bob"));
    expect(await call).toEqual(["identity_changed", "rejected"]);
    expect(await ended(c.mutation(send, { as: "bob" }))).toBe("ran");
    await tick(50);
    expect(rows(s)).toEqual(["bob as bob"]);
    expect(restored).toEqual([]);
    c.close();
  });

  it("one that was not dropped goes out once, and one of an earlier session is still restored, before it", async () => {
    const s = server();
    const storage = slow(20);
    await storage.put({ mid: "earlier-1", shard: SHARD, fn: "messages:send", args: { as: "ana" }, createdAt: 1 });
    const c = makeClient(s, { auth: () => jwt("ana"), storage });
    expect(await ended(c.mutation(send, { as: "ana too" }))).toBe("ran");
    await tick(50);
    expect(rows(s)).toEqual(["ana as ana", "ana too as ana"]);
    c.close();
  });
});
