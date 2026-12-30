// A seeded random walk over everything that changes who is signed in (sources that answer, take long, fail, never
// answer or are replaced before they answered, sign-outs, revocations, expired sessions, lost sockets and answers), with
// subscriptions, one-shot queries and mutations started at any moment of it. After every step: nothing is shown,
// answered, cached or written as anyone but who is signed in, and nothing is written twice. Channels likewise (#690): what
// is published goes out as who is signed in, and a member list is of who asked for it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memorySnapshotCache, unsafeRef, watchAuth, type Channel, type EmberError } from "../src/index.ts";
import { makeClient, messagesServer, SHARD, tick } from "./helpers.ts";

const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");
const STEPS = 60;
const USERS = ["ana", "bob", "eve"];

type Claims = { sub: string; n: number };
const body = (c: Claims) => Buffer.from(JSON.stringify(c)).toString("base64url");
const kinds = { jwt: (c: Claims) => `x.${body(c)}.y`, opaque: (c: Claims) => `sess-${body(c)}` };
const read = (t: string) => JSON.parse(Buffer.from(t.startsWith("sess-") ? t.slice(5) : t.split(".")[1]!, "base64url").toString()) as Claims;
const NOBODY = "nobody";
const whose = (value: unknown) => (value === undefined ? undefined : String(value).split(" ")[0]!);

/** mulberry32 */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

interface Call {
  id: number;
  /** Who was signed in when it was called; undefined: the source had not answered yet. */
  as: string | undefined;
  era: Era;
  result?: { ok: boolean; outcome?: string | undefined };
}

/** From one `setAuth` to the next. */
interface Era {
  /** Who its source first said it is: whose the calls before that are. */
  first?: string;
  /** Everyone it said, in order: its last answer may still be on its way when an earlier one gets to the client. */
  said: string[];
  /** Which of them the client knows of. It goes forward only. */
  heard: number;
}

async function walk(seed: number): Promise<string[]> {
  const rnd = random(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(xs: readonly T[]) => xs[int(xs.length)]!;
  const log: string[] = [];
  const wrong: string[] = [];
  const bad = (what: string) => wrong.push(`seed ${seed}, step ${log.length}: ${what}\n    ${log.slice(-12).join("\n    ")}`);

  const revoked = new Set<string>();
  const s = messagesServer({
    ident: true,
    query: true,
    ephemeral: true,
    batch: rnd() < 0.5,
    openDelayMs: 1,
    verify: (t) => (revoked.has(t) ? null : { subject: read(t).sub, exp: 4_000_000_000 }),
    revoked: (t) => revoked.has(t),
    queries: { "users:mine": (db, { k }, ctx) => `${ctx.identity?.subject ?? NOBODY} ${k} ${db.all("messages").length}` },
    mutations: { "messages:send": (db, { id }, ctx) => db.insert("messages", { id, by: ctx.identity?.subject ?? NOBODY }) },
  });

  let n = 0;
  let era: Era = { first: NOBODY, said: [NOBODY], heard: 0 };
  /** Undefined until the client knows it. */
  let user: string | undefined = NOBODY;
  /** Who was signed in last, as far as the client knows, and what the keys showed (whose) when that ended. */
  let before = NOBODY;
  let shownBefore = new Map<number, string>();
  /** Keys asked for signed out: nobody's value is what anyone may see, until the shard sends the user's. */
  const fromNobody = new Set<number>();

  const cache = memorySnapshotCache();
  const set = cache.set.bind(cache);
  cache.set = (id, key, e) => {
    const w = whose(e.value)!;
    if (w === NOBODY ? id !== "anon" : !id.endsWith(`\u0000${w}`)) bad(`${w}'s value cached for ${id}`);
    return set(id, key, e);
  };
  const c = makeClient(s, { snapshotCache: cache, onError: () => {}, random: rnd });
  const w = watchAuth(c);
  const subs = new Map<number, () => void>();
  const value = (k: number) => c.localQueryResult(mine, { k })?.value;

  const check = () => {
    heard();
    for (const k of subs.keys()) {
      const v = whose(value(k));
      if (v === undefined) continue;
      if (user === undefined) {
        if (v !== shownBefore.get(k) && !(v === NOBODY && fromNobody.has(k))) bad(`${v}'s value shown while the new source is asked (until then ${shownBefore.get(k) ?? "nothing"}, signed in: ${before})`);
      } else if (v !== user && !(v === NOBODY && (fromNobody.has(k) || w.getSnapshot().status === "refused"))) bad(`${v}'s value shown to ${user} (${w.getSnapshot().status})`);
      if (v === user && user !== NOBODY && !String(value(k)).endsWith("optimistic")) fromNobody.delete(k);
    }
  };
  const snapshot = () => {
    before = user!;
    shownBefore = new Map([...subs.keys()].flatMap((k) => (value(k) === undefined ? [] : [[k, whose(value(k))!]])));
  };
  /** From when on the client knows the source's answer (only the moment is the client's word, not who it is). */
  const heard = () => {
    const { token, tokenKnown } = c as unknown as { token: string | null; tokenKnown: boolean };
    if (!tokenKnown) return;
    const at = era.said.indexOf(token ? read(token).sub : NOBODY, Math.max(era.heard, 0));
    if (at < 0 || at === era.heard) return;
    era.heard = at;
    if (user !== undefined) snapshot();
    user = era.said[at];
    if (before === NOBODY) for (const k of subs.keys()) fromNobody.add(k);
  };
  /** The source that is asked now was said to be another person's. */
  let dropped = false;
  const leave = () => {
    heard();
    dropped = false;
    if (user !== undefined) snapshot();
    user = undefined;
    era = { said: [], heard: -1 };
  };

  /** What the sources answer now, by generation. */
  let speak = (): void => {};
  const signIn = (u: string, kind: keyof typeof kinds, how: "at once" | "slow" | "fails first" | "never", said?: "samePerson" | "otherPerson") => {
    // With `samePerson`, and somebody signed in whom a token names, it is the same source to the client: the era goes on.
    const { renewing, tokenKnown, token: now, tokenBefore, refused } = c as unknown as Record<"renewing" | "tokenKnown", boolean> & Record<"token" | "tokenBefore" | "refused", string | null>;
    const used = tokenKnown ? now : renewing ? tokenBefore : null;
    if (said !== "samePerson" || !used || used.startsWith("sess-") || used === refused) leave();
    else heard();
    const own = era;
    let token: string | null = u === NOBODY ? null : kinds[kind]({ sub: u, n: ++n });
    let failures = how === "fails first" ? 1 + int(2) : 0;
    let who = u;
    const source = async (o?: { fresh?: boolean }) => {
      if (how === "never") return new Promise<string>(() => {});
      if (how === "slow") await tick(1 + int(6));
      if (failures-- > 0) throw new Error("no network");
      if (token && (o?.fresh || revoked.has(token))) token = kinds[kind]({ sub: who, n: ++n });
      own.first ??= who;
      if (own.said.at(-1) !== who) own.said.push(who);
      return token;
    };
    speak = () => {
      // Another user from the same source. (Opaque tokens cannot be told apart: README.)
      if (kind === "opaque" || how === "never" || user === undefined) return;
      who = pick([...USERS, NOBODY].filter((x) => x !== who));
      token = who === NOBODY ? null : kinds[kind]({ sub: who, n: ++n });
      log.push(`the same source answers for ${who}`);
      void (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    };
    // With `otherPerson` what was shown until then is not shown any more, but for what was nobody's.
    dropped = said === "otherPerson";
    if (dropped) for (const [k, v] of shownBefore) if (v !== NOBODY) shownBefore.delete(k);
    c.setAuth(source, said && { [said]: true });
  };

  const calls: Call[] = [];
  let k = 0;

  const rooms = new Map<number, Channel<string, number>>();
  const listed = new Map<Channel<string, number>, string>();
  /** Whom the list of `ch` was given to. */
  const listOf = (ch: Channel<string, number>) => {
    const me = ch.members().find((m) => m.self);
    return me && (me.user ?? NOBODY);
  };
  const checkRooms = () => {
    heard();
    const refused = w.getSnapshot().status === "refused";
    for (const [i, ch] of rooms) {
      const of = listOf(ch);
      if (of === undefined) listed.delete(ch);
      else if (user === undefined) {
        if ((dropped && of !== NOBODY) || of !== (listed.get(ch) ?? of) || ch.status() === "joined") bad(`room ${i} is ${ch.status()} with ${of}'s list while the new source is asked`);
      } else if (of !== user && !(refused && of === NOBODY)) bad(`room ${i} (${ch.status()}) shows ${user} the list of ${of}`);
      else listed.set(ch, of);
    }
  };
  // Someone else in every room, who hears what is published and as whom.
  const other = makeClient(s, { auth: () => kinds.jwt({ sub: "watcher", n: 0 }) });
  for (let i = 0; i < 3; i++)
    other.channel<string>(`room:${i}`).subscribe((m) => {
      if ((m.user ?? NOBODY) !== m.data) bad(`published as ${m.user ?? NOBODY} what ${m.data} said`);
    });
  const steps: Record<string, [weight: number, run: () => void]> = {
    signIn: [
      5,
      () => {
        const [u, kind, how] = [pick([...USERS, NOBODY]), pick(["jwt", "jwt", "opaque"] as const), pick(["at once", "at once", "slow", "slow", "fails first", "never"] as const)];
        log.push(`setAuth: ${u}, ${kind}, ${how}`);
        signIn(u, kind, how);
      },
    ],
    samePerson: [
      4,
      () => {
        // (Now and then it is not.)
        const [u, how] = [rnd() < 0.7 ? (user ?? before) : pick([...USERS, NOBODY]), pick(["at once", "at once", "slow", "slow", "fails first", "never"] as const)];
        log.push(`setAuth, said to be the same person: ${u}, ${how}`);
        signIn(u, "jwt", how, "samePerson");
      },
    ],
    otherPerson: [
      3,
      () => {
        // (Now and then it is the same one after all.)
        const [u, kind, how] = [rnd() < 0.3 ? (user ?? before) : pick([...USERS, NOBODY]), pick(["jwt", "jwt", "opaque"] as const), pick(["at once", "slow", "slow", "fails first", "never"] as const)];
        log.push(`setAuth, said to be another person: ${u}, ${kind}, ${how}`);
        signIn(u, kind, how, "otherPerson");
      },
    ],
    signOut: [
      1,
      () => {
        log.push("clearAuth");
        leave();
        era = { first: NOBODY, said: [NOBODY], heard: 0 };
        speak = () => {};
        c.clearAuth();
        user = NOBODY;
      },
    ],
    otherUser: [2, () => speak()],
    revoke: [
      3,
      () => {
        const open = s.open(SHARD).find((x) => x.identity);
        if (!open) return;
        log.push(`${open.identity!.subject} revoked`);
        for (const m of open.sent) if (m !== "ping" && (m.t === "auth" || m.t === "hello") && m.token) revoked.add(m.token);
        s.revokeSockets(SHARD);
      },
    ],
    expire: [2, () => (log.push("the session expires"), s.expireAuth(SHARD))],
    drop: [2, () => (log.push("the socket drops"), s.dropAll(SHARD))],
    loseAnswers: [
      2,
      () => {
        const open = s.open(SHARD)[0];
        if (!open) return;
        log.push("nothing of the shard arrives, then the socket drops");
        open.hold();
        setTimeout(() => open.drop(), 2 + int(4));
      },
    ],
    subscribe: [
      5,
      () => {
        const key = k++;
        log.push(`subscribe ${key}`);
        subs.set(key, c.subscribe(mine, { k: key }, {}, () => check()));
      },
    ],
    unsubscribe: [
      2,
      () => {
        const key = [...subs.keys()][int(subs.size)];
        if (key === undefined) return;
        log.push(`unsubscribe ${key}`);
        subs.get(key)!();
        subs.delete(key);
      },
    ],
    query: [
      4,
      () => {
        const [as, asked] = [user, era];
        log.push(`query as ${as ?? "?"}`);
        c.query(mine, { k: -1 }).then(
          (v) => {
            const got = whose(v)!;
            // (Signed out, the source is asked once more: a user it has by then may be the answer's.)
            if (as === NOBODY && got === asked.said.at(-1)) return;
            // (A source that fails: the query goes out signed out. One that says someone else before it went: as them.)
            if (as !== undefined ? got !== as : !asked.said.includes(got) && got !== NOBODY) bad(`a query asked as ${as ?? `who the source says (${asked.said.join()})`} answered as ${got}`);
          },
          () => {},
        );
      },
    ],
    write: [
      8,
      () => {
        const call: Call = { id: calls.length, as: user, era };
        log.push(`write ${call.id} as ${user ?? "?"}`);
        calls.push(call);
        const by = user;
        c.mutation(
          send,
          { id: call.id },
          // An optimistic value is its caller's. (One called signed out may go as who signs in: it says nothing here.)
          { optimisticUpdate: (store) => store.getAllQueries(mine).forEach((q) => q.value !== undefined && by !== undefined && by !== NOBODY && store.setQuery(mine, q.args, `${by} ${String(q.args.k)} optimistic`)) },
        ).then(
          () => (call.result = { ok: true }),
          (e: EmberError) => (call.result = { ok: false, outcome: e.outcome }),
        );
      },
    ],
    room: [
      5,
      () => {
        const i = int(3);
        const ch = rooms.get(i);
        const what = ch ? pick(["publish", "publish", "publish", "setState", "leave"] as const) : "open";
        log.push(`room ${i}: ${what} as ${user ?? "?"}`);
        if (!ch) {
          const opened = c.channel<string, number>(`room:${i}`);
          rooms.set(i, opened);
          opened.onChange(() => {
            checkRooms();
            // Now and then who is told of one leaves another, or opens it again.
            if (rnd() < 0.9) return;
            const j = int(3);
            rooms.get(j)?.leave();
            if (rnd() < 0.5) rooms.delete(j);
            else if (rooms.has(j)) rooms.set(j, c.channel<string, number>(`room:${j}`));
            log.push(`(a listener of room ${i}: ${rooms.has(j) ? "again" : "left"} ${j})`);
          });
          if (listOf(opened) !== undefined && user === undefined) bad(`room ${i}, opened while the new source is asked, has a list`);
        } else if (what === "leave") {
          rooms.delete(i);
          ch.leave();
        } else if (what === "setState") ch.setState(int(9));
        // (Refused: as nobody, or as before under the older token. The list says which.)
        else if (ch.publish(w.getSnapshot().status === "refused" ? (listOf(ch) ?? NOBODY) : (user ?? "?")) && user === undefined) bad(`room ${i} took a message while the new source is asked`);
      },
    ],
    commit: [2, () => void s.mutateDirect(SHARD, "messages:send", { id: -1 })],
  };
  const bag = Object.values(steps).flatMap(([weight, run]) => Array.from({ length: weight }, () => run));

  signIn("ana", "jwt", "at once");
  for (let i = 0; i < STEPS && !wrong.length; i++) {
    pick(bag)();
    check();
    checkRooms();
    // (Now and then long enough for the backoffs.)
    if (rnd() < 0.7) await pass(rnd() < 0.05 ? 1_500 : int(5));
    check();
    checkRooms();
  }
  // Whatever happened: the next sign-in works, and everything settles.
  const last = "zoe";
  log.push("zoe signs in");
  signIn(last, "jwt", "at once");
  subs.set(k, c.subscribe(mine, { k }, {}, () => check()));
  const late: Call = { id: calls.length, as: undefined, era };
  calls.push(late);
  if (!wrong.length) {
    void c.mutation(send, { id: late.id }).then(() => (late.result = { ok: true }));
    await pass(100);
    if (![...subs.keys()].every((x) => whose(value(x)) === last)) bad(`not zoe's: ${[...subs.keys()].map((x) => value(x) ?? "loading").join(", ")}`);
    if (!calls.every((x) => x.result)) bad(`never settled: ${calls.filter((x) => !x.result).map((x) => x.id).join()}`);
    if (w.getSnapshot().status !== "authenticated" || w.getSnapshot().refreshing) bad(JSON.stringify(w.getSnapshot()));
    if (c.connectionState().pendingMutations) bad("mutations left");
    const inside = s.open(SHARD).flatMap((x) => (x.identity?.subject === last ? [...x.chans.keys()] : [])).sort();
    if (inside.join() !== [...rooms.keys()].map((i) => `room:${i}`).sort().join()) bad(`the shard has it in ${inside.join() || "none"}, not in ${[...rooms.keys()].sort().join()}`);
    for (const [i, ch] of rooms) if (ch.status() !== "joined" || listOf(ch) !== last) bad(`room ${i} is ${ch.status()} with the list of ${listOf(ch)}`);
  }
  const rows = s.rows(SHARD, "messages") as Array<{ id: number; by: string }>;
  for (const { id, as, era: called, result } of calls) {
    const ran = rows.filter((r) => r.id === id).map((r) => r.by);
    const caller = as ?? called.first;
    if (ran.length > 1) bad(`write ${id} ran ${ran.length} times: ${ran.join()}`);
    // (Called signed out and not sent yet, it runs as who signed in.)
    if (ran.length && caller !== NOBODY && ran[0] !== caller) bad(`write ${id} of ${caller ?? "a source that never answered"} ran as ${ran[0]}`);
    if (result?.ok && !ran.length) bad(`write ${id} did not run, and its caller was told it did`);
    if (result?.outcome === "rejected" && ran.length) bad(`write ${id} ran, and its caller was told it did not`);
  }
  for (const off of subs.values()) off();
  c.close();
  other.close();
  return wrong;
}

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

// (`EMBER_WALK=1001-2000`: other seeds.)
const [FIRST = 1, LAST = 150] = (process.env.EMBER_WALK ?? "").split("-").filter(Boolean).map(Number);
const GROUP = 25;
for (let from = FIRST; from <= LAST; from += GROUP)
  it(`seeds ${from} to ${from + GROUP - 1}`, async () => {
    // One after the other, on a clock of their own: a seed always walks the same way.
    for (let seed = from; seed < from + GROUP && seed <= LAST; seed++) expect(await walk(seed)).toEqual([]);
  });
