// A seeded random walk over tabs that share a socket, with short tokens, a clock that may be wrong, a network that takes
// its time and several frames on their way as a token is renewed (#699). Tabs come and go, sockets drop, sources cache,
// answer late, fail for a while (some say for how long: a 429, #289) or go on to another user, sessions are revoked. Always: a tab gets and writes nothing as
// anyone but its own user, no write runs twice, and none is said to have run that did not. And whenever nothing has gone
// wrong for a while: every tab is signed in, its writes run, its values come, and its source is asked now and then only.
// A source that said when to ask again is not asked before, and a tab that needs another token has a timer for then, or
// owes the question. In half of the walks the timers fire a ms early, as real ones may.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rateLimited, unsafeRef, watchAuth, type EmberError } from "../src/index.ts";
import { multiTab } from "../src/multitab.ts";
import { FakeBrowser } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, slowSockets } from "./helpers.ts";
import { useRealTime, useSimulatedTime } from "./sim-time.ts";

const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");
const S = 1_000;
const LIFE = 120 * S;
const STEPS = 25;

type Claims = { sub: string; jti: number; exp: number; iat?: number };
const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!)) as Claims;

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

async function walk(seed: number): Promise<string[]> {
  const rnd = random(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(xs: readonly T[]) => xs[int(xs.length)]!;
  const began = Date.now();
  const log: string[] = [];
  const say = (what: string) => log.push(`${((Date.now() - began) / S).toFixed(2)} s: ${what}`);
  const wrong: string[] = [];

  const network = pick([1, 20, 60, 200]);
  /** When the server says a token was made: then, or as the session began. */
  const sessions = rnd() < 0.2;
  /** `none`: a new token each time. Else one is kept until so much of it is left (by the server's clock). */
  const keeps = pick(["none", 2 * S, 5 * S, 30 * S] as const);
  /**
   * How far the device's clock is ahead of the server's. (Not by less than a token's life when nothing but that clock says
   * how long that is, nor by up to half of it when the source gives the same token until it ends by the server's:
   * contracts.md, the limits.)
   */
  const ahead = pick([0, 0, 1, -1, -60, -3600, 3600, ...(sessions ? [] : [keeps === "none" ? 60 : 70, 100])]) * S;
  const serverNow = () => Date.now() - ahead;
  const sessionStart = Math.floor(serverNow() / S) - 3600;
  const settings = () => `the clock ${ahead / S} s ahead, ${network} ms each way, ${keeps === "none" ? "new tokens" : `kept until ${keeps / S} s are left`}${jar ? ", one for all tabs" : ""}${sessions ? ", `iat` of the session" : ""}${knows ? "" : ", a revoked one too"}`;
  const bad = (what: string) => wrong.push(`seed ${seed} (${settings()}), ${((Date.now() - began) / S).toFixed(2)} s: ${what}\n    ${log.slice(process.env.EMBER_WALK_TRACE ? -400 : -16).join("\n    ")}`);

  let minted = 0;
  /** Tokens up to this one were revoked. */
  let revoked = 0;
  /** Whether a source knows that what it keeps was revoked (else it gives another only when asked for a fresh one). */
  const knows = rnd() < 0.5;
  const mint = (sub: string, age = 0) => {
    const at = Math.floor((serverNow() - age) / S);
    return `h.${btoa(JSON.stringify({ sub, jti: ++minted, iat: sessions ? sessionStart : at, exp: at + LIFE / S })).replace(/=+$/, "")}.sig`;
  };
  const server = messagesServer({
    ident: true,
    query: true,
    batch: rnd() < 0.5,
    verify: (t) => (claims(t).jti <= revoked || claims(t).exp * S <= serverNow() ? null : { subject: claims(t).sub, exp: claims(t).exp + ahead / S }),
    revoked: (t) => claims(t).jti <= revoked,
    queries: { "users:mine": (db, _args, ctx) => `${ctx.identity?.subject} ${db.all("messages").length}` },
    mutations: { "messages:send": (db, { id }, ctx) => db.insert("messages", { id, by: ctx.identity?.subject }) },
  });
  const WebSocket = slowSockets(server, network);
  const trace = process.env.EMBER_WALK_TRACE;
  const short = (d: string) => d.replace(/h\.([A-Za-z0-9+/]+)\.sig/g, (_, b: string) => { const c = JSON.parse(atob(b)) as Claims; return `<${c.sub} ${c.jti} ends ${((c.exp * S + ahead - began) / S).toFixed(0)}>`; }).slice(0, 300);
  if (trace) {
    const { send: put, deliver } = WebSocket.prototype as { send(d: string): void; deliver(d: string): void };
    WebSocket.prototype.send = function (d: string) { say(`   #${this.id} > ${short(d)}`); put.call(this, d); };
    WebSocket.prototype.deliver = function (d: string) { say(`   #${this.id} < ${short(d)}`); deliver.call(this, d); };
  }
  const browser = new FakeBrowser();

  /** When something last went wrong that a tab may take a while to get over. */
  let trouble = Date.now();
  const upset = (until = Date.now()) => void (trouble = Math.max(trouble, until));
  interface Call {
    id: number;
    by: string;
    tab: string;
    at: number;
    result?: { ok: boolean; at: number; outcome?: string | undefined; code?: string };
  }
  const calls: Call[] = [];
  /** One per user, if the tabs share it (a cookie), as `keeps` says. */
  const jar = rnd() < 0.5 ? new Map<string, string>() : undefined;

  function open(name: string, user: string) {
    const t = browser.tab();
    if (trace)
      t.BroadcastChannel = class extends t.BroadcastChannel {
        override postMessage(m: unknown): void {
          const { k, data } = m as { k: string; data?: string };
          if (k === "msg" || k === "send") say(`      ${name} ${k === "msg" ? `tells ${(this as unknown as { name: string }).name.slice(-3)}` : "sends"}: ${short(data!)}`);
          super.postMessage(m);
        }
      };
    let token: string | undefined;
    let who = user;
    /** Whose values stay until the source has answered for somebody else. */
    let before: string | undefined;
    const takes = pick([1, 5, 15, 50, 300]);
    let down = 0;
    let refused = false;
    /** Until when the source said not to be asked. (Another one, or a new page, does not know.) */
    let notBefore = 0;
    let signIns = 0;
    const asked: number[] = [];
    const source = async (o?: { fresh?: boolean }) => {
      asked.push(Date.now());
      const of = signIns;
      if (Date.now() < notBefore) bad(`${name} asks its source ${notBefore - Date.now()} ms before it said`);
      if (trace) say(`      ${name} asks its source`);
      await new Promise((r) => setTimeout(r, takes));
      if (Date.now() < down) {
        if (!refused) throw new Error("no network");
        if (of === signIns) notBefore = down;
        throw rateLimited(new Response("{}", { status: 429, headers: { "x-retry-after": String((down - Date.now()) / S) } }));
      }
      const kept = jar ? jar.get(who) : token && claims(token).sub === who ? token : undefined;
      if (keeps !== "none" && kept && !o?.fresh && !(knows && claims(kept).jti <= revoked) && claims(kept).exp * S - serverNow() > keeps) return kept;
      // The first one of a page may be from a while ago.
      token = mint(who, asked.length === 1 ? int(LIFE - 5 * S) : 0);
      jar?.set(who, token);
      return token;
    };
    const c = makeClient(server, { WebSocket, auth: source, onError: () => {}, random: rnd, multiTab: multiTab({ locks: t.locks, BroadcastChannel: t.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, clientIdTimeoutMs: 100 }) });
    const known = () => (c as unknown as { tokenKnown: boolean }).tokenKnown;
    const auth = watchAuth(c);
    const off = auth.subscribe(() => {});
    const tab = {
      name,
      c,
      auth,
      asked,
      since: Date.now(),
      value: undefined as string | undefined,
      known,
      user: () => who,
      /** Until when its source fails, or has failed. */
      failed: () => down,
      write() {
        const call: Call = { id: calls.length, by: who, tab: name, at: Date.now() };
        calls.push(call);
        c.mutation(send, { id: call.id }).then(
          () => (call.result = { ok: true, at: Date.now() }),
          (e: EmberError) => (call.result = { ok: false, at: Date.now(), outcome: e.outcome, code: e.code }),
        );
      },
      /** Whether it will ask again by itself, if its source said when to. */
      asks() {
        const { limited, token, refreshTimer, refreshOwed, tokenInFlight } = c as unknown as Record<string, unknown>;
        return !limited || !token || !!refreshTimer || refreshOwed || !!tokenInFlight;
      },
      /** In how many ms it renews its token. */
      renews() {
        const { token } = c as unknown as { token: string | null };
        return ((c as unknown as { endOf(t: string | null): number | null }).endOf(token) ?? 0) - 30 * S - Date.now();
      },
      fails(ms: number, saying: boolean) {
        down = Date.now() + ms;
        refused = saying;
        upset(down);
      },
      /** Signs in as somebody else. */
      become(u: string) {
        // (Not of one in between, whose source never answered.)
        if (known()) before = who;
        who = u;
        notBefore = 0;
        signIns++;
        upset();
        c.setAuth((o) => source(o));
      },
      close() {
        off();
        c.close();
      },
    };
    c.subscribe(mine, {}, {}, (s) => {
      tab.value = s.value as string | undefined;
      const of = tab.value?.split(" ")[0];
      if (known()) before = undefined;
      // (Refused for good, its socket runs signed out.)
      if (of !== undefined && of !== who && of !== before && !(of === "undefined" && auth.getSnapshot().status === "refused")) bad(`${name} shows ${who} the value of ${of}`);
    });
    upset();
    say(`${name} opens, as ${user} (its source takes ${takes} ms)`);
    return tab;
  }

  const tabs = [open("tab 1", "ana"), open("tab 2", rnd() < 0.8 ? "ana" : "bob")];
  let names = 2;

  /** The end, by the server's clock, of the token that the shared sockets have. */
  const nextEnd = () => Math.min(...server.open(SHARD).flatMap((x) => (x.identity?.exp ? [x.identity.exp * S - Date.now()] : [])).filter((ms) => ms > -5 * S), LIFE);

  const steps: Record<string, [weight: number, run: () => void | Promise<void>]> = {
    // What this walk is about: frames on their way at the very end of a token.
    burstAtTheEnd: [
      6,
      async () => {
        const ms = nextEnd() - 2 * network + int(4 * network + 100);
        if (ms > 0) await pass(ms);
        say("frames on their way as the token ends");
        for (let i = 2 + int(6); i > 0; i--) {
          pick(tabs).write();
          await pass(int(100));
        }
      },
    ],
    write: [4, () => pick(tabs).write()],
    query: [
      2,
      () => {
        const t = pick(tabs);
        const who = t.user();
        const at = Date.now();
        t.c.query(mine, {}).then(
          (v) => {
            const as = String(v).split(" ")[0];
            // On purpose (`httpToken`): while the source fails, a one-shot query goes out signed out and is answered as
            // nobody's, since what anyone may read does not depend on the source. `onError` hears of it (`auth_failed`).
            if (as !== who && t.user() === who && !(as === "undefined" && t.failed() >= at)) bad(`a query of ${t.name}, ${who}'s, answered as ${String(v)}`);
          },
          () => {},
        );
      },
    ],
    commit: [2, () => void server.mutateDirect(SHARD, "messages:send", { id: -1 }, { subject: "server" })],
    tabOpens: [
      2,
      () => {
        if (tabs.length < 4) tabs.push(open(`tab ${++names}`, pick(["ana", "ana", "bob"])));
      },
    ],
    tabCloses: [
      1,
      () => {
        if (tabs.length < 2) return;
        const [t] = tabs.splice(int(tabs.length), 1);
        say(`${t!.name} closes`);
        upset();
        t!.close();
      },
    ],
    drop: [
      1,
      () => {
        say("the sockets drop");
        upset();
        server.dropAll(SHARD);
      },
    ],
    outage: [
      2,
      async () => {
        const [t, ms] = [pick(tabs), int(40) * S];
        // (Nor when nobody knows here when a token ends: the source is asked once, as the server refuses it.)
        if (!t.known() || (sessions && ahead)) return;
        const saying = rnd() < 0.5;
        // (One that says so matters to who asks: as the token is renewed.)
        const asks = saying ? t.renews() - int(ms) : 0;
        if (asks > 0) await pass(asks);
        say(`the source of ${t.name} fails for ${ms / S} s${saying ? ", and says so" : ""}`);
        t.fails(ms, saying);
        if (saying) await pass(ms);
      },
    ],
    revoke: [
      1,
      () => {
        say("the sessions are revoked");
        upset();
        revoked = minted;
        server.revokeSockets(SHARD);
      },
    ],
    otherUser: [
      1,
      () => {
        const t = pick(tabs);
        const u = pick(["ana", "bob", "eve"].filter((x) => x !== t.user()));
        say(`${t.name} signs in as ${u}`);
        t.become(u);
      },
    ],
  };
  const bag = Object.values(steps).flatMap(([weight, run]) => Array.from({ length: weight }, () => run));
  // A source with a cache gives the same token until it is about to end. When the clock says before that that it has ended,
  // the first one is not believed until the source has another (contracts.md).
  const patience = 70 * S + (keeps !== "none" && ahead > 0 && ahead < LIFE ? LIFE : 0) + (sessions ? LIFE : 0);

  const forgotten = () => {
    for (const t of tabs) if (!t.asks()) bad(`${t.name} waits for its source, and nothing will ask it again`);
  };

  for (let i = 0; i < STEPS && !wrong.length; i++) {
    await pick(bag)();
    if (rnd() < 0.6) await pass(int(rnd() < 0.3 ? 40 * S : 300));
    forgotten();
    // Now and then nothing goes wrong for a while.
    if (rnd() < 0.25 || i === STEPS - 1) {
      await pass(Math.max(0, trouble + patience - Date.now()));
      say("nothing has gone wrong for a while");
      const from = Date.now();
      const before = tabs.map((t) => t.asked.length);
      const until = from + pick([1, 2]) * LIFE;
      while (Date.now() < until && !wrong.length) {
        // Several at once as the token ends, and one now and then.
        const burst = nextEnd() < 2 * network + 100 ? 6 : 1;
        const sent = calls.length;
        for (let j = 0; j < burst; j++) {
          pick(tabs).write();
          await pass(int(50));
        }
        await pass(3 * S + 10 * network);
        forgotten();
        for (const x of calls.slice(sent)) if (!x.result?.ok) bad(`nothing has gone wrong, and write ${x.id} of ${x.tab} is ${x.result ? `refused (${x.result.code})` : "not answered"}`);
        for (const t of tabs) {
          const s = t.auth.getSnapshot();
          if (s.status !== "authenticated") bad(`nothing has gone wrong, and ${t.name} is ${JSON.stringify(s)}`);
          const want = `${t.user()} ${server.rows(SHARD, "messages").length}`;
          if (t.value !== want) bad(`nothing has gone wrong, and ${t.name} shows ${t.value}, not ${want}`);
        }
        const rest = nextEnd() - network;
        await pass(Math.min(rest > 0 && rest < 20 * S ? rest : int(15 * S), Math.max(0, until - Date.now())));
      }
      const lives = (Date.now() - from) / LIFE;
      for (const [j, t] of tabs.entries()) if (t.asked.length - before[j]! > 4 + 8 * lives) bad(`${t.name} asked its source ${t.asked.length - before[j]!} times in ${lives.toFixed(1)} lives of a token`);
      // What was called before all this has had its answer.
      for (const x of calls) if (!x.result && tabs.some((t) => t.name === x.tab)) bad(`write ${x.id} of ${x.tab} never settled`);
    }
  }
  const rows = server.rows(SHARD, "messages") as Array<{ id: number; by: string }>;
  for (const { id, by, tab, result } of calls) {
    const ran = rows.filter((r) => r.id === id).map((r) => r.by);
    if (ran.length > 1) bad(`write ${id} ran ${ran.length} times`);
    if (ran.length && ran[0] !== by) bad(`write ${id} of ${tab}, ${by}'s, ran as ${ran[0]}`);
    if (result?.ok && !ran.length) bad(`write ${id} did not run, and ${tab} was told that it did`);
    if (result?.outcome === "rejected" && ran.length) bad(`write ${id} ran, and ${tab} was told that it did not`);
  }
  for (const t of tabs) t.close();
  await pass(S);
  return wrong;
}

const pass = async (ms: number) => void (await vi.advanceTimersByTimeAsync(ms));

/** Timers of a second or more fire 1 ms early in every other walk. */
let early = 0;
beforeEach(() => {
  useSimulatedTime();
  const set = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => set(fn, ms >= S ? ms - early : ms, ...args), set) as typeof setTimeout;
});
afterEach(useRealTime);

// (`EMBER_WALK=1001-2000`: other seeds.)
const [FIRST = 1, LAST = 60] = (process.env.EMBER_WALK ?? "").split("-").filter(Boolean).map(Number);
const GROUP = 10;
for (let from = FIRST; from <= LAST; from += GROUP)
  it(`seeds ${from} to ${from + GROUP - 1}`, async () => {
    for (let seed = from; seed < from + GROUP && seed <= LAST; seed++) {
      vi.setSystemTime(1_800_000_000_000);
      early = seed % 2;
      expect(await walk(seed)).toEqual([]);
    }
  }, 60_000);
