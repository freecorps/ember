// Random walks of an app over one storage: people sign in and out, late or never, the page was rendered on the server for
// one of them, queries are refused and allowed, sockets drop, tabs close. Each value says whom the server sent it to: it is
// stored as that one's, or not at all, and nobody else is shown it, also not at the next start without a network.
import { describe, expect, it } from "vitest";
import { EmberClient, unsafeRef, type QuerySnapshot, type QueryUpdate } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { offlineQueries, schema } from "./app.ts";
import { backend } from "./backends.ts";

const SEEDS = 150;
const SHARD = "s";
const jwt = (sub: string) => `x.${Buffer.from(JSON.stringify({ sub, exp: 4_000_000_000 })).toString("base64url")}.y`;
/** (`opaque-…`: a token that does not say who it is.) */
const subjectOf = (t: string) => (t.startsWith("x.") ? (JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string }).sub : t);
const tokenOf = (who: string | null) => (who === null || who.startsWith("opaque") ? who : jwt(who));
const id = (i: number) => `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`;
const QUERIES: Array<[string, Record<string, unknown>]> = [["list", { channel: "a" }], ["latest", { channel: "a", n: 3 }], ["count", {}]];
const texts = (v: unknown): string[] => (typeof v === "string" ? (v.startsWith("to ") ? [v] : []) : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);
const whose = (t: string): string | null => JSON.parse(t.slice(3, t.lastIndexOf(" "))) as string | null;
const turn = () => new Promise<void>((r) => setImmediate(r));
const dice = (seed: number) => {
  let s = seed * 2_654_435_761;
  return (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 1_103_515_245) + 12_345) >>> 0;
    return (s >>> 8) % n;
  };
};

async function walk(seed: number, people: Array<string | null>) {
  const d = dice(seed);
  const pick = <T>(a: readonly T[]): T => a[d(a.length)]!;
  const wrong: string[] = [];
  const seen = { stored: 0, late: 0, rendered: 0, refused: 0 };
  let n = 0;
  const refused = new Set<string>();
  const srv = new FakeEmberServer({
    ident: true,
    verify: (t) => ({ subject: subjectOf(t) }),
    mutations: { "t:bump": (db) => void db.insert("t", {}) },
    queries: Object.fromEntries(
      QUERIES.map(([fn]) => [
        `messages:${fn}`,
        (db: { all(t: string): unknown[] }, _args: unknown, ctx: { identity: { subject: string } | null }) => {
          db.all("t");
          const who = ctx.identity?.subject ?? null;
          if (refused.has(`${fn} ${who}`)) {
            seen.refused++;
            throw new FakeFunctionError("forbidden", "not now");
          }
          const text = () => `to ${JSON.stringify(who)} ${n++}`;
          return fn === "count" ? text() : [1, 2].map((i) => ({ _id: id(i), _creationTime: i, channel: "a", body: text() }));
        },
      ]),
    ),
  });
  const { make, cleanup } = backend("memory");
  const open = (online: boolean, storage: boolean, auth?: () => Promise<string | null>) => {
    const s = storage ? make({ schema, queries: offlineQueries }) : undefined;
    if (s) {
      const applyPatch = s.applyPatch.bind(s);
      s.applyPatch = (u: QueryUpdate) => {
        for (const t of texts(u.value)) {
          seen.stored++;
          const who = whose(t);
          if (u.ownerUnknown ? !who?.startsWith("opaque") : (u.identity?.subject ?? null) !== who) wrong.push(`${u.fn} stored for ${u.ownerUnknown ? "?" : JSON.stringify(u.identity)}: ${t}`);
        }
        return applyPatch(u);
      };
    }
    return new EmberClient({ url: "https://ember.test", WebSocket: srv.WebSocket, fetch: srv.fetch, connectivity: { isOnline: () => online, subscribe: () => () => {} }, defaultShard: SHARD, heartbeat: false, httpFirst: online && d(3) === 0, backoff: { baseMs: 1, maxMs: 2 }, onError: () => {}, ...(s ? { storage: s } : {}), ...(auth ? { auth } : {}) } as ConstructorParameters<typeof EmberClient>[0]);
  };
  /** Who the source answers for, once it does. */
  let source: { who: string | null; held: Array<() => void> | null } = { who: null, held: null };
  const fetcher = (s: typeof source) => async () => {
    if (s.held) await new Promise<void>((r) => s.held!.push(r));
    return tokenOf(s.who);
  };
  const answer = () => {
    const { held } = source;
    source.held = null;
    for (const r of held ?? []) r();
  };
  const as = (who: string | null) => {
    source = { who, held: d(2) ? [] : null };
    if (source.held) seen.late++;
    return fetcher(source);
  };
  let c!: EmberClient;
  let offs: Array<() => void> = [];
  const start = async () => {
    const who = pick(people);
    c = open(true, true, d(4) ? as(who) : undefined);
    if (d(2) && (c as unknown as { authFetcher?: unknown }).authFetcher) {
      // The page was rendered for who is signed in.
      const server = open(true, false, async () => tokenOf(who));
      for (const [fn, args] of QUERIES) {
        const h = await server.fetchForHydration(unsafeRef<"query">(`messages:${fn}`), args).catch(() => null);
        if (h && d(3)) c.hydrate(JSON.parse(JSON.stringify(h)) as typeof h), seen.rendered++;
      }
      server.close();
    }
  };
  const watch = () => {
    const [fn, args] = pick(QUERIES);
    offs.push(c.subscribe(unsafeRef<"query">(`messages:${fn}`), args, {}, () => {}));
  };
  const settle = async () => {
    for (let i = 0; i < 4; i++) await turn();
  };

  await start();
  watch();
  for (let i = 0; i < 30; i++) {
    const what = d(100);
    if (what < 22) watch();
    else if (what < 28 && offs.length) offs.splice(d(offs.length), 1)[0]!();
    else if (what < 45) srv.mutateDirect(SHARD, "t:bump");
    else if (what < 58) {
      const k = `${pick(QUERIES)[0]} ${pick(people)}`;
      if (!refused.delete(k)) refused.add(k);
      srv.mutateDirect(SHARD, "t:bump");
    } else if (what < 68) c.setAuth(as(pick(people)));
    else if (what < 74) c.setAuth(undefined);
    else if (what < 80) {
      // The same source answers for somebody else.
      source.who = pick(people);
      void (c as unknown as { reauthAll(): Promise<void> }).reauthAll().catch(() => {});
    } else if (what < 86) answer();
    else if (what < 90) for (const s of srv.open(SHARD)) d(2) ? s.holdIncoming() : s.releaseIncoming();
    else if (what < 94) for (const s of srv.open(SHARD)) s.drop();
    else if (what < 97) {
      if (d(2)) await c.flushStorage();
      c.close();
      offs = [];
      await settle();
      await start();
    }
    if (d(5) < 3) await turn();
    if (d(5) === 0) await settle();
  }
  if (d(2)) answer();
  for (const s of srv.open(SHARD)) s.releaseIncoming();
  await settle();
  await c.flushStorage();
  c.close();
  await settle();
  // The next start, without a network, as each of them.
  const readers: Array<string | null> = ["ana", "bob", null];
  for (const me of readers.slice(d(3))) {
    const r = open(false, true, me === null ? undefined : async () => tokenOf(me));
    if (me === null) r.setAuth(undefined);
    else await (r as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
    for (const [fn, args] of QUERIES) r.subscribe(unsafeRef<"query">(`messages:${fn}`), args, {}, (s: QuerySnapshot) => void texts(s.value).forEach((t) => whose(t) !== null && whose(t) !== me && wrong.push(`${fn} shown to ${me} at the next start: ${t}`)));
    await r.ready();
    await settle();
    await r.flushStorage();
    r.close();
    await settle();
  }
  cleanup();
  return { wrong, seen };
}

describe("whatever the order: a value is stored as whose it is, or not at all", () => {
  it.each<[string, Array<string | null>]>([
    ["people whose tokens say who they are", ["ana", "bob", null]],
    ["and some whose tokens do not", ["ana", "opaque-carl", null]],
  ])("%s", { timeout: 60_000 }, async (_, people) => {
    const wrong: string[] = [];
    const all = { stored: 0, late: 0, rendered: 0, refused: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const w = await walk(seed, people);
      if (w.wrong.length) wrong.push(`seed ${seed}: ${w.wrong[0]}`);
      for (const k of Object.keys(all) as Array<keyof typeof all>) all[k] += w.seen[k];
    }
    expect(wrong).toEqual([]);
    // A lot was stored, late tokens, rendered pages and refusals came, or this shows nothing.
    expect(Object.entries(all).filter(([, times]) => times < SEEDS / 2)).toEqual([]);
  });
});
