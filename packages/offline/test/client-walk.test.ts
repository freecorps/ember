// Random walks of an app: people sign in and out, late or never, the source changes its mind, one person has two orgs, the
// page was rendered on the server or came over HTTP first, queries are refused and allowed, fail in the shard and recover,
// tokens expire, sockets drop, tabs close. Each value says whom the server computed it for, and that is held against
// everything that comes of it, at every step: what is on the screen, and as whose it is stored, with which tag.
import { describe, expect, it } from "vitest";
import { EmberClient, memorySnapshotCache, unsafeRef, type LocalQueryResult, type QuerySnapshot, type QueryUpdate } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { offlineQueries, schema } from "./app.ts";
import { backend } from "./backends.ts";

// (More of them, or others: WALKS=4000 FROM=1 bunx vitest run test/client-walk.test.ts)
const WALKS = Number(process.env.WALKS ?? 40);
const FROM = Number(process.env.FROM ?? 1);
const SHARD = "s";
/** `ana one` and `ana two` are ana in two orgs; `opaque-…` has a token that does not say who it is; null is signed out. */
type Who = string | null;
type Kind = "no option" | "snapshotCache" | "offline store";
const isOpaque = (who: Who): boolean => !!who?.startsWith("opaque");
const personOf = (who: Who): Who => (who === null || isOpaque(who) ? who : who.split(" ")[0]!);
const jwt = (who: string) => `x.${Buffer.from(JSON.stringify({ sub: personOf(who), org: who.split(" ")[1], exp: 4_000_000_000 })).toString("base64url")}.y`;
const tokenOf = (who: Who) => (who === null || isOpaque(who) ? who : jwt(who));
const whoOf = (token: string): string => {
  if (!token.startsWith("x.")) return token;
  const { sub, org } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string; org?: string };
  return org ? `${sub} ${org}` : sub;
};
const id = (i: number) => `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`;
const QUERIES: Array<[string, Record<string, unknown>]> = [["list", { channel: "a" }], ["latest", { channel: "a", n: 3 }], ["count", {}]];
const texts = (v: unknown): string[] => (typeof v === "string" ? (v.startsWith("to ") ? [v] : []) : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);
const whose = (t: string): Who => JSON.parse(t.slice(3, t.lastIndexOf(" "))) as Who;
const turn = () => new Promise<void>((r) => setImmediate(r));
const dice = (seed: number) => {
  let s = seed * 2_654_435_761;
  return (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 1_103_515_245) + 12_345) >>> 0;
    return (s >>> 8) % n;
  };
};
/** What the walk needs of the insides: when it all came to rest, and whom the client takes the present one for. */
type Inside = { token: string | null; tokenKnown: boolean; authFetcher?: unknown; reauthAll(): Promise<void>; fetchToken(): Promise<string | null>; localQueryIdentity(): { subject: string } | null | undefined };
const inside = (c: EmberClient) => c as unknown as Inside;
type Sub = { qid: unknown; error: { code: string; message: string } | null; json: string };
type Socket = { subs: Map<string, Sub> };
type Shard = { publish(shard: unknown, ...a: unknown[]): void; evaluate(shard: unknown, ws: Socket, sub: Sub): boolean; sendSnap(shard: unknown, ws: Socket, sub: Sub): void; send(ws: Socket, m: object): void };

function server(refused: Set<string>, openDelayMs: number) {
  const srv = new FakeEmberServer({
    ident: true,
    openDelayMs,
    verify: (t) => ({ subject: whoOf(t) }),
    mutations: { "t:bump": (db, { table }: { table: string }) => void db.insert(table, {}) },
    queries: Object.fromEntries(
      QUERIES.map(([fn]) => [
        `messages:${fn}`,
        (db: { all(t: string): unknown[] }, _args: unknown, ctx: { identity: { subject: string } | null }) => {
          const text = `to ${JSON.stringify(ctx.identity?.subject ?? null)} ${db.all("t").length}.${db.all(fn).length}`;
          if (refused.has(`${fn} ${ctx.identity?.subject ?? null}`)) throw new FakeFunctionError("forbidden", "not now");
          // (Most rows are the same for everybody: the store keeps what changed, not the whole value.)
          return fn === "count" ? text : [1, 2, 3, 4, 5, 6].map((i) => ({ _id: id(i), _creationTime: i, channel: "a", body: i < 3 ? text : "the same" }));
        },
      ]),
    ),
  });
  // A subscription that fails in the shard itself, as there (`shelve`, `warmDormant`): it is told so, and at the next write
  // runs as whom the socket runs as, and is sent whole, by a `snap` that answers nothing.
  const shard = srv as unknown as Shard;
  const broke = { code: "Error", message: "broke" };
  const publish = shard.publish.bind(srv);
  shard.publish = (state, ...a) => {
    for (const ws of srv.open(SHARD) as unknown as Socket[]) {
      for (const sub of ws.subs.values()) if (sub.error === broke) shard.evaluate(state, ws, sub), shard.sendSnap(state, ws, sub);
    }
    publish(state, ...a);
  };
  const breaks = (n: number) => {
    for (const ws of srv.open(SHARD) as unknown as Socket[]) {
      const sub = [...ws.subs.values()][n];
      if (!sub) continue;
      Object.assign(sub, { error: broke, json: "\u0000broke" });
      shard.send(ws, { t: "err", ...broke, qid: sub.qid });
    }
  };
  return { srv, breaks };
}

/** The tag of each one's values. */
async function tagsOf(people: readonly Who[]): Promise<Map<Who, string>> {
  const { srv } = server(new Set(), 0);
  const tags = new Map<Who, string>();
  for (const who of people) {
    const c = new EmberClient({ url: "https://ember.test", fetch: srv.fetch, defaultShard: SHARD, auth: async () => tokenOf(who) });
    tags.set(who, (await c.fetchForHydration(unsafeRef<"query">("messages:count"), {})).ik);
    c.close();
  }
  return tags;
}

async function walk(seed: number, people: readonly Who[], tags: Map<Who, string>, kind: Kind, http: boolean) {
  const d = dice(seed);
  const pick = <T>(a: readonly T[]): T => a[d(a.length)]!;
  const wrong: string[] = [];
  const trail: string[] = [];
  const say = (what: string) => void wrong.push(`${what} (after ${trail.join(", ")})`);
  const seen = { shown: 0, stored: 0, late: 0, rendered: 0, refused: 0, broken: 0, http: 0, rests: 0 };
  const refused = new Set<string>();
  const { srv, breaks } = server(refused, http ? d(3) : 0);
  const bump = () => void srv.mutateDirect(SHARD, "t:bump", { table: pick(["t", "list", "latest", "count"]) });
  const { make, cleanup } = backend("memory");
  const queries = d(4) ? offlineQueries : {};
  /** A value is stored: as whose, and with which tag. */
  const stored = (where: string, value: unknown, right: (who: Who) => boolean, as: string, ik: string | undefined) => {
    for (const t of texts(value)) {
      seen.stored++;
      const who = whose(t);
      if (!right(who)) say(`${where}, stored for ${as}: ${t}`);
      // ("-": nobody's, so nothing is resumed from it.)
      if (ik !== undefined && ik !== "-" && ik !== tags.get(who)) say(`${where}, with the tag of ${[...tags].find(([, tag]) => tag === ik)?.[0]}: ${t}`);
    }
  };
  const cache = memorySnapshotCache();
  const set = cache.set.bind(cache);
  cache.set = (key, query, e) => {
    stored(query, e.value, (who) => !isOpaque(who) && key === (who === null ? "anon" : `u\u0000\u0000${personOf(who)}`), JSON.stringify(key), e.ik);
    return set(key, query, e);
  };
  let answers: Array<() => void> = [];
  const letGo = () => void answers.splice(0).forEach((f) => f());
  const slow = (async (url: string, init: RequestInit) => {
    const res = await srv.fetch(url, init);
    seen.http++;
    if (d(3)) await new Promise<void>((r) => answers.push(r));
    return res;
  }) as typeof fetch;
  let store: ReturnType<typeof make> | undefined;
  /** What somebody whose token does not say who it is stored on the device. */
  let left: "gone" | "theirs" | "going" = "gone";
  const open = (online: boolean, app: boolean, auth?: () => Promise<string | null>) => {
    store = app && kind === "offline store" ? make({ schema, queries }) : undefined;
    if (store) {
      const applyPatch = store.applyPatch.bind(store);
      // And the tag that is read with it later: a value that came without one could have that of the one before it.
      const own = store as unknown as { evaluate(req: { fn: string }, fn: unknown): Promise<{ result?: LocalQueryResult }> };
      const evaluate = own.evaluate.bind(store);
      own.evaluate = async (req, fn) => {
        const r = await evaluate(req, fn);
        if (r.result?.ik !== undefined) stored(`${req.fn} read from the store`, r.result.value, () => true, "", r.result.ik);
        return r;
      };
      store.applyPatch = (u: QueryUpdate) => {
        if (u.ownerUnknown) left = "theirs";
        stored(u.fn, u.value, (who) => (u.ownerUnknown ? isOpaque(who) : !isOpaque(who) && (u.identity?.subject ?? null) === personOf(who)), u.ownerUnknown ? "?" : JSON.stringify(u.identity), u.ik);
        return applyPatch(u);
      };
    }
    return new EmberClient({
      url: "https://ember.test",
      WebSocket: srv.WebSocket,
      fetch: app ? slow : srv.fetch,
      connectivity: { isOnline: () => online, subscribe: () => () => {} },
      defaultShard: SHARD,
      heartbeat: false,
      httpFirst: http && online,
      backoff: { initialMs: 1, maxMs: 2 },
      onError: () => {},
      ...(store ? { storage: store } : app && kind === "snapshotCache" ? { snapshotCache: cache } : {}),
      ...(auth ? { auth } : {}),
    });
  };
  /** Who the source answers for, once it does. */
  let source: { who: Who; held: Array<() => void> | null } = { who: null, held: null };
  const fetcher = (s: typeof source) => async () => {
    if (s.held) await new Promise<void>((r) => s.held!.push(r));
    return tokenOf(s.who);
  };
  const answer = () => {
    const { held } = source;
    source.held = null;
    for (const r of held ?? []) r();
  };
  const as = (who: Who) => {
    source = { who, held: d(2) ? [] : null };
    if (source.held) seen.late++;
    return fetcher(source);
  };
  let c!: EmberClient;
  let me: Who | undefined;
  /** Whom this page was rendered for, and whom the client first heard of: it takes that one for whom the page is of. */
  let page: { of?: Who; first?: Who } = {};
  let subs: Array<{ fn: string; off: () => void; last?: QuerySnapshot }> = [];
  /** Who is signed in, as far as the client can know (undefined: no source of this page has said so far). */
  const present = (): Who | undefined => {
    const x = inside(c);
    const was = me;
    if (!x.authFetcher) me = null;
    else if (x.tokenKnown) me = x.token === null ? null : whoOf(x.token);
    if (me !== undefined && page.first === undefined) page.first = me;
    if (isOpaque(me ?? null)) left = "theirs";
    // The source took it back: from then on nothing of theirs comes from the device any more, nor at the next start.
    else if (me === null && isOpaque(was ?? null)) left = "gone";
    return me;
  };
  const look = (sub: (typeof subs)[number], rest = false) => {
    const s = sub.last;
    if (s?.status !== "success") return;
    const now = present();
    for (const t of texts(s.value)) {
      seen.shown++;
      const who = whose(t);
      const right =
        s.source !== undefined
          ? // From the device: also before the source has answered, as the last one who was signed in.
            isOpaque(who) ? who === now || left !== "gone" : who === null || personOf(who) === personOf(now ?? null) || personOf(who) === inside(c).localQueryIdentity()?.subject
          : // The server's: until the shard has answered for who signs in, what a visitor sees stays, and what the same person
            // got in another org.
            rest ? who === now : who === null || now === undefined || personOf(who) === personOf(now) || (who === page.of && page.first !== page.of);
      if (!right) say(`${sub.fn} on the screen of ${now}${rest ? ", at rest" : ""}, from ${s.source ?? "the server"}: ${t}`);
    }
  };
  const watch = () => {
    const [fn, args] = pick(QUERIES);
    const sub: (typeof subs)[number] = { fn, off: () => {} };
    subs.push(sub);
    sub.off = c.subscribe(unsafeRef<"query">(`messages:${fn}`), args, {}, (s: QuerySnapshot) => {
      sub.last = s;
      look(sub);
    });
  };
  const start = async () => {
    const who = pick(people);
    [me, page] = [undefined, {}];
    c = open(true, true, d(4) ? as(who) : undefined);
    if (d(2) && inside(c).authFetcher) {
      // The page was rendered for who is signed in.
      page.of = who;
      const renderer = open(true, false, async () => tokenOf(who));
      for (const [fn, args] of QUERIES) {
        const h = await renderer.fetchForHydration(unsafeRef<"query">(`messages:${fn}`), args).catch(() => null);
        if (h && d(3)) c.hydrate(JSON.parse(JSON.stringify(h)) as typeof h), seen.rendered++;
      }
      renderer.close();
    }
  };
  const settle = async () => {
    for (let i = 0; i < 4; i++) await turn();
  };
  /** Everything has arrived: what is on the screen is what the server has for who is signed in, and nothing else. */
  const rest = async () => {
    const came = ({ last }: (typeof subs)[number]) => last?.status === "error" || (last?.status === "success" && last.source === undefined);
    for (const s of srv.open(SHARD)) s.releaseIncoming();
    if (inside(c).authFetcher) {
      answer();
      await inside(c).reauthAll();
    }
    // (A subscription waits for its cache for up to 250 ms.)
    for (let i = 0; i < 400; i++) {
      letGo();
      for (const s of srv.open(SHARD)) s.releaseIncoming();
      await settle();
      if (i > 2 && subs.every(came) && srv.open(SHARD).length) break;
      if (i > 2) await new Promise((r) => setTimeout(r, 1));
    }
    bump();
    await settle();
    seen.rests++;
    for (const sub of subs) {
      if (!came(sub)) say(`${sub.fn} never came: ${sub.last?.status} ${sub.last?.source}`);
      look(sub, true);
    }
  };
  const close = async () => {
    if (d(2)) await c.flushStorage();
    c.close();
    subs = [];
    // What this page still waited for never comes: it is gone.
    source = { who: null, held: null };
    answers = [];
    await settle();
  };
  /** What an app with such tokens must do once such a session has ended, but for `setAuth(undefined)` (contracts.md). */
  const tidy = (did = false) => {
    const now = present();
    if (now !== undefined && !isOpaque(now) && left === "theirs") {
      left = "going";
      void (did ? store?.flush() : store?.clear())?.then(settle).then(() => left === "going" && (left = "gone"));
    }
  };

  await start();
  watch();
  for (let i = 0; i < 40; i++) {
    const what = d(108);
    if (what < 18) trail.push("watch"), watch();
    else if (what < 23 && subs.length) trail.push("stop"), subs.splice(d(subs.length), 1)[0]!.off();
    else if (what < 38) trail.push("write"), bump();
    else if (what < 50) {
      const k = `${pick(QUERIES)[0]} ${pick(people)}`;
      if (!refused.delete(k)) refused.add(k), seen.refused++;
      trail.push(`${refused.has(k) ? "refuse" : "allow"} ${k}`);
      if (d(4)) bump();
    } else if (what < 56) trail.push("break"), seen.broken++, breaks(d(3));
    else if (what < 62) {
      const who = pick(people);
      trail.push(`setAuth(${who})`);
      c.setAuth(as(who));
    } else if (what < 65) trail.push("setAuth(undefined)"), c.setAuth(undefined), tidy(true);
    else if (what < 76 && inside(c).authFetcher) {
      // The same source answers for somebody else.
      source.who = pick(people);
      trail.push(`source says ${source.who}`);
      void inside(c).reauthAll();
    } else if (what < 82) trail.push("source answers"), answer();
    else if (what < 85) trail.push("http answers"), letGo();
    else if (what < 89) trail.push("network"), srv.open(SHARD).forEach((s) => (d(2) ? s.holdIncoming() : s.releaseIncoming()));
    else if (what < 92) trail.push("drop"), srv.open(SHARD).forEach((s) => s.drop());
    else if (what < 95) trail.push("expire"), srv.expireAuth(SHARD, d(2) === 0);
    else if (what < 97) trail.push("rest"), await rest();
    else if (what < 100) trail.push("reload"), await close(), await start();
    else if (inside(c).authFetcher) {
      // Two orders that a walk seldom takes by itself: a query that fails in the shard and recovers while the `auth` of who
      // signs in is on its way, and one that refuses somebody and then lets them in.
      const who = pick(people);
      const says = async (w: Who) => {
        source.who = w;
        answer();
        await inside(c).reauthAll();
        await settle();
        letGo();
        await settle();
        present();
      };
      for (const s of srv.open(SHARD)) s.releaseIncoming();
      if (what < 104) {
        trail.push(`fails as null, recovers while ${who} signs in`);
        await says(null);
        breaks(d(3));
        for (const s of srv.open(SHARD)) s.holdIncoming();
        await says(who);
        bump();
      } else {
        const fn = pick(QUERIES)[0];
        trail.push(`${fn} refuses ${who}, and lets them in`);
        refused.add(`${fn} ${who}`);
        await says(who);
        refused.delete(`${fn} ${who}`);
        srv.mutateDirect(SHARD, "t:bump", { table: fn });
        await settle();
        // (What came by a `patch` alone is what the next page finds.)
        if (d(2)) trail.push("reload"), await close(), await start(), watch();
      }
    }
    if (d(5) < 3) await turn();
    if (d(5) === 0) await settle();
    if (http && d(6) === 0) await new Promise((r) => setTimeout(r, 1));
    tidy();
    for (const sub of subs) look(sub);
    if (wrong.length) break;
  }
  if (!wrong.length) trail.push("rest at the end"), await rest();
  await close();
  // The next start as each of them: without a network, and with one.
  const next = async (who: Who, online: boolean, auth = true) => {
    trail.push(`next start as ${who}${online ? "" : ", no network"}`);
    [me, page] = [undefined, {}];
    source = { who, held: null };
    c = open(online, true, auth ? fetcher(source) : undefined);
    if (!inside(c).authFetcher) c.setAuth(undefined), tidy(true);
    else await inside(c).fetchToken(), tidy();
    for (const [fn] of QUERIES) {
      const sub: (typeof subs)[number] = { fn, off: () => {} };
      subs.push(sub);
      sub.off = c.subscribe(unsafeRef<"query">(`messages:${fn}`), QUERIES.find(([q]) => q === fn)![1], {}, (s: QuerySnapshot) => {
        sub.last = s;
        look(sub);
      });
    }
    await c.ready();
    if (online) await rest();
    else await settle();
  };
  for (const who of [...people].slice(d(people.length))) {
    for (const online of [false, true]) {
      if (wrong.length) break;
      await next(who, online, !(who === null && d(2)));
      await close();
    }
  }
  // One whose token does not say who it is leaves with no more than the source's word (null), and the shard does not answer:
  // the screen, and the next start.
  const nameless = people.find(isOpaque);
  if (nameless && !wrong.length) {
    refused.clear();
    await next(nameless, true);
    for (const s of srv.open(SHARD)) s.holdIncoming();
    trail.push("the source takes it back, no answer");
    source.who = null;
    void inside(c).reauthAll();
    for (let i = 0; i < 3; i++) await settle(), subs.forEach((sub) => look(sub));
    await close();
    await next(null, false);
    await close();
  }
  cleanup();
  return { wrong, seen };
}

// (Side by side: a walk mostly waits, and shares nothing with another.)
describe.concurrent("whatever the order: a value is shown and stored as whose it is, or not at all", () => {
  const PEOPLE: Array<[string, Who[]]> = [
    ["people whose tokens say who they are", ["ana one", "ana two", "bob", null]],
    ["and some whose tokens do not", ["ana one", "opaque-carl", null]],
  ];
  const KINDS: Kind[] = ["no option", "snapshotCache", "offline store"];
  it.each(PEOPLE.flatMap(([name, people]) => KINDS.flatMap((kind) => [false, true].map((http) => [name, kind, http ? "HTTP first" : "socket only", people, http] as const))))(
    "%s: %s, %s",
    { timeout: 60_000 + WALKS * 200 },
    async (_name, kind, _http, people, http) => {
      const tags = await tagsOf(people);
      const wrong: string[] = [];
      const all: Record<string, number> = {};
      for (let seed = FROM; seed < FROM + WALKS; seed++) {
        const w = await walk(seed, people, tags, kind, http);
        if (w.wrong.length) wrong.push(`seed ${seed}: ${w.wrong[0]}`);
        for (const [k, n] of Object.entries(w.seen)) all[k] = (all[k] ?? 0) + n;
      }
      if (process.env.WALKS) console.log(`${wrong.length} of ${WALKS} wrong | ${_name} | ${kind} | ${_http} | ${JSON.stringify(all)}${wrong.slice(0, 4).map((w) => `\n   ${w}`).join("")}`);
      expect(wrong).toEqual([]);
      // All of it came often, or this shows nothing.
      const none = [...(kind === "no option" ? ["stored"] : []), ...(http ? [] : ["http"])];
      expect(Object.entries(all).filter(([k, times]) => !none.includes(k) && times < WALKS / 2)).toEqual([]);
    },
  );
});
