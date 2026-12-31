// What the client runs as once the last `EmberAuthProvider` has left the page (#931): over the real `EmberClient` with an open
// socket and Better Auth's own React client, whose server is faked.
import { act, cleanup, render } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { EmberAuthProvider } from "@freecorps/ember-auth/react";
import { EmberClient, unsafeRef } from "@freecorps/ember-client";
import { HOME, makeServer, subjectOf, tick, until } from "./helpers.tsx";

let made = 0;
type Who = { user: string; session: string; name?: string; sub?: string } | null;
const jwt = (who: NonNullable<Who>) => `h.${Buffer.from(JSON.stringify({ sub: who.sub ?? who.user, sid: who.session, n: ++made, exp: 4e9 })).toString("base64url")}.s`;
const down = () => new Response(null, { status: 503 });
const ANA = { user: "ana", session: "s-ana", name: "Ana" };
const BOB = { user: "bob", session: "s-bob" };

const open: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const f of open.splice(0)) f();
  localStorage.clear();
});

/** A page of the app: `on` providers on it. The auth server answers for `who`, unless `answers` has something else for a path. */
async function page({ who = ANA as Who, on = 1, strict = false, leaveOnError = false, answers = {} as Record<string, () => Response | Promise<Response>> } = {}) {
  const at = { who };
  const asked: string[] = [];
  const customFetchImpl = async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/auth", "");
    asked.push(path);
    if (answers[path]) return answers[path]();
    if (path === "/get-session") return Response.json(at.who && { session: { id: at.who.session, userId: at.who.user }, user: { id: at.who.user, name: at.who.name } });
    if (path === "/token") return at.who ? Response.json({ token: jwt(at.who) }) : new Response(null, { status: 401 });
    return Response.json({ status: true, success: true });
  };
  const authClient = createAuthClient({ baseURL: "https://app.test", fetchOptions: { customFetchImpl, retry: 0 } });
  const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }), mutations: { "notes:add": (db, _args, ctx) => db.insert("notes", { by: ctx.identity?.subject ?? null }) } });
  const newClient = () => {
    const client = new EmberClient({ url: "https://ember.test", WebSocket: s.WebSocket, fetch: s.fetch, connectivity: null, defaultShard: HOME, heartbeat: false, httpFirst: false, backoff: { initialMs: 5, maxMs: 20 }, onError: () => {} });
    open.push(() => client.close());
    // (Seconds, else, before a source that failed is asked again.)
    return Object.assign(client, { refreshBackoff: () => 5 }) as EmberClient;
  };
  const client = newClient();
  /** Another client on the same auth client, with its own providers (`show`'s second number). */
  const other = newClient();
  /** An app that shows another page when it hears of an error. */
  const App = ({ children }: { children: ReactNode }) => {
    const { error } = authClient.useSession();
    const [left, leave] = useState(false);
    useEffect(() => (error && leaveOnError ? leave(true) : undefined), [error]);
    return left ? null : children;
  };
  const tree = (n: number, others = 0): ReactNode => {
    const all = [client, other].flatMap((c, k) => Array.from({ length: k ? others : n }, (_, i) => <EmberAuthProvider key={`${k} ${i}`} client={c} authClient={authClient} />));
    return strict ? <StrictMode>{all}</StrictMode> : leaveOnError ? <App>{all}</App> : <>{all}</>;
  };
  const { rerender } = render(tree(on));
  /** Every value that a new subscriber is given. */
  const reads = (of = client) => {
    const seen: unknown[] = [];
    open.push(of.subscribe(unsafeRef<"query">("items:me"), {}, {}, (x) => void seen.push(x.status === "success" ? x.value : x.status)));
    return seen;
  };
  const show = (n: number, others?: number) => act(async () => (rerender(tree(n, others)), tick(10)));
  const seen = reads();
  return {
    session: authClient.$store.atoms.session as unknown as { get(): { data: unknown; isRefetching: boolean; error?: { status?: number } | null; refetch(): Promise<void> }; listen(cb: () => void): () => void },
    at, asked, answers, authClient, client, other, s, seen, reads, show,
    writes: () => s.rows(HOME, "notes").map((r) => r.by),
    write: () => client.mutation(unsafeRef<"mutation">("notes:add"), {}).then(() => "ran", (e: { code?: string }) => e.code),
    signOut: () => act(async () => ((at.who = null), void (await authClient.signOut()))),
    signIn: (who: Who) => act(async () => ((at.who = who), void (await authClient.signIn.email({ email: "a@b.test", password: "password" })))),
    rename: () => act(async () => ((at.who = { ...at.who!, name: `N${++made}` }), void (await authClient.updateUser({ name: "N" })))),
    /** As Better Auth's client in another tab says it. */
    otherTab: (who: Who) => act(async () => ((at.who = who), void window.dispatchEvent(new StorageEvent("storage", { key: "better-auth.message", newValue: JSON.stringify({ event: "session", data: { trigger: "signout" }, clientId: "x", timestamp: 1 }) })))),
  };
}
/** The options of each `setAuth` from here on, and how often the client was signed out. */
const watching = (client: EmberClient) => {
  const said: unknown[] = [];
  const set = client.setAuth.bind(client);
  const clear = client.clearAuth.bind(client);
  Object.assign(client, { setAuth: ((source, options) => (source && said.push(options), set(source, options))) as typeof set, clearAuth: () => (said.push("out"), clear()) });
  return said;
};
/** How many follow the client's token source: with no provider on the page one, and with one none. */
const watchers = (client: EmberClient) => (client as unknown as { authWatchers?: Set<unknown> }).authWatchers?.size ?? 0;
const isAna = (p: { seen: unknown[] }) => until(() => p.seen.at(-1) === "ana");

test.each([1, 2])("a new name keeps what the client holds, twice; then a sign-out is nobody, and a sign-in after it is a provider's to give (providers: %s)", async (on) => {
  const p = await page({ on });
  await isAna(p);
  await p.show(0);
  const said = watching(p.client);
  p.seen.length = 0;
  for (const n of [1, 2]) {
    await p.rename();
    await until(() => said.length === n);
    await act(() => tick(30));
  }
  expect(said).toEqual([{ samePerson: true }, { samePerson: true }]);
  // Nothing was emptied: not one value or `loading` was given again.
  expect(p.seen.filter((x) => x !== "ana")).toEqual([]);
  expect([await p.write(), p.writes()]).toEqual(["ran", ["ana"]]);
  await p.signOut();
  await until(() => p.seen.at(-1) === null);
  expect(said.slice(2)).toEqual(["out"]);
  await p.signIn(BOB);
  await act(() => tick(30));
  expect(said.length).toBe(3);
  await p.show(1);
  await until(() => p.seen.at(-1) === "bob");
  expect(p.seen.slice(p.seen.indexOf(null))).not.toContain("ana");
});

test("a provider that comes back for the same session goes on, whatever happened while there was none", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  await p.rename();
  await act(() => tick(30));
  const said = watching(p.client);
  p.seen.length = 0;
  await p.show(1);
  await act(() => tick(30));
  expect(said).toEqual([{ samePerson: true }]);
  expect(p.seen.filter((x) => x !== "ana")).toEqual([]);
  // And is the only one that hears Better Auth.
  await p.signOut();
  await until(() => p.seen.at(-1) === null);
  expect(said.slice(1).filter((x) => x === "out")).toEqual(["out"]);
});

test("a sign-out whose answer comes after the provider has left (the app goes to its public page at once): nobody", async () => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = () => tick(40).then(() => Response.json(null));
  await p.signOut();
  expect(p.seen.at(-1)).toBe("ana");
  await p.show(0);
  await until(() => p.seen.at(-1) === null);
});

test("a sign-out whose answer comes after the provider has left, and is none: nothing is read as the one before", async () => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = () => tick(40).then(down);
  await p.signOut();
  await p.show(0);
  const said = watching(p.client);
  await until(() => p.seen.at(-1) === null);
  expect(said).toEqual([{ otherPerson: true }]);
});

/** Better Auth's question after a signal is under way, and the provider has rendered it. */
const underWay = async (p: { asked: string[] }) => {
  await until(() => p.asked.includes("/get-session"));
  await act(() => tick(10));
};

test.each(["no answer", "nobody"])("the provider renders while the question after a sign-out is under way, then leaves; the answer: %s", async (answer) => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = () => tick(80).then(answer === "nobody" ? () => Response.json(null) : down);
  p.asked.length = 0;
  await p.signOut();
  await underWay(p);
  await p.show(0);
  await until(() => p.seen.at(-1) === null);
  expect([await p.write(), p.writes()]).toEqual(["ran", [null]]);
});

test("a provider that comes back while that question is under way, and leaves again before it fails: not the one before", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  p.answers["/get-session"] = () => tick(80).then(down);
  p.answers["/token"] = down;
  p.asked.length = 0;
  await p.signOut();
  await underWay(p);
  await p.show(1);
  await p.show(0);
  // (With `/token` down too, nothing but the failed question says that it may be somebody else.)
  await until(() => p.seen.at(-1) === "loading");
  delete p.answers["/token"];
  await until(() => p.seen.at(-1) === null);
});

test("the first provider comes while that question is under way, and leaves before it fails: not the one before", async () => {
  const p = await page({ on: 0 });
  // (The app itself uses the session, with no provider yet.)
  open.push(p.session.listen(() => undefined));
  await until(() => p.session.get().data);
  p.answers["/get-session"] = () => tick(80).then(down);
  p.asked.length = 0;
  await p.signOut();
  await underWay(p);
  await p.show(1);
  await p.show(0);
  await until(() => p.asked.includes("/token"));
  await until(() => p.seen.at(-1) === null);
});

test("the app takes the provider out because the question after a sign-out failed: not the one before", async () => {
  const p = await page({ leaveOnError: true });
  await isAna(p);
  p.answers["/get-session"] = down;
  await p.signOut();
  await until(() => p.seen.at(-1) === null);
});

test("a question after a sign-out that never ends: as with a provider on the page, until the next token is due", async () => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = () => new Promise(() => undefined);
  p.asked.length = 0;
  await p.signOut();
  await underWay(p);
  await p.show(0);
  expect([p.session.get().isRefetching, p.seen.at(-1)]).toEqual([true, "ana"]);
  // (What the client does before its token ends.)
  await (p.client as unknown as { fetchToken(fresh: boolean): Promise<unknown> }).fetchToken(true);
  await until(() => p.seen.at(-1) === null);
});

test("the provider heard of the failure itself and gave a source for whomever `/token` names: its leaving empties nothing more", async () => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = down;
  const said = watching(p.client);
  await p.rename();
  await until(() => said.length === 1 && p.seen.at(-1) === "ana");
  p.seen.length = 0;
  await p.show(0);
  await act(() => tick(30));
  expect([said.length, p.seen]).toEqual([1, []]);
});

test.each(["while it is under way", "before it is asked"])("an ordinary question that fails (the window has the focus again) empties nothing: the provider leaves %s", async (when) => {
  const p = await page();
  await isAna(p);
  p.answers["/get-session"] = () => tick(30).then(down);
  const said = watching(p.client);
  p.seen.length = 0;
  if (when === "before it is asked") await p.show(0);
  const asked = p.session.get().refetch();
  await act(() => tick(10));
  await p.show(0);
  await act(() => asked);
  await act(() => tick(30));
  expect([p.session.get().error?.status, said, p.seen]).toEqual([503, [], []]);
});

test.each(["with the provider on the page", "with no provider", "answered, and then an ordinary question fails"])("a new name whose question fails empties the client once, however often a provider comes and goes: %s", async (when) => {
  const p = await page();
  await isAna(p);
  const said = watching(p.client);
  if (when !== "with the provider on the page") await p.show(0);
  if (when.startsWith("answered")) {
    await p.rename();
    await until(() => said.length === 1);
    p.answers["/get-session"] = down;
    await act(() => p.session.get().refetch());
  } else {
    p.answers["/get-session"] = down;
    await p.rename();
  }
  // (The one time, or the answered name's source.)
  await until(() => p.session.get().error && said.length === 1 && p.seen.at(-1) === "ana");
  const n = said.length;
  p.seen.length = 0;
  await p.show(0);
  for (let i = 0; i < 4; i++) {
    await p.show(1);
    // (Each provider gives a source of its own.)
    await until(() => said.length > n + i);
    await p.show(0);
    await until(() => watchers(p.client) === 1);
  }
  expect([said.slice(n), p.seen]).toEqual([Array.from({ length: 4 }, () => ({ samePerson: true })), []]);
});

test.each(["leaves", "stays"])("a sign-out in the same moment as the answer to the question before it, and its own has none; the provider %s: nobody", async (then) => {
  const p = await page();
  await isAna(p);
  const off = p.session.listen(() => {
    if (p.session.get().isRefetching) return;
    off();
    // Before anybody renders the answer. (What Better Auth's client does after a sign-out.)
    p.at.who = null;
    p.answers["/get-session"] = () => tick(20).then(down);
    p.authClient.$store.notify("$sessionSignal");
  });
  await act(() => p.session.get().refetch());
  if (then === "leaves") await p.show(0);
  await until(() => p.seen.at(-1) === null);
});

/**
 * Two clients on one auth client, whose providers come and go while Better Auth asks, and has an answer or none. Each walk
 * is the same at each run: a question ends when the walk says so. What has to hold is what `Heard` (react.ts) says.
 */
test.each(Array.from({ length: 30 }, (_, i) => i + 1))("a walk, %i: emptied at most once for each signal, and nobody after a sign-out", async (seed) => {
  let x = seed;
  const draw = (n: number) => (((x = (x * 48271) % 2147483647) >> 8) % n);
  const p = await page({ on: 0 });
  await p.show(1, 1);
  const clients = [p.client, p.other].map((client, i) => ({ client, seen: i ? p.reads(client) : p.seen, on: 1, emptied: [] as number[] }));
  for (const c of clients) await until(() => c.seen.at(-1) === "ana");
  let signals = 0;
  const failed = new Set<number>();
  for (const c of clients) {
    const set = c.client.setAuth.bind(c.client);
    Object.assign(c.client, { setAuth: ((source, options) => (options?.samePerson || c.emptied.push(signals), set(source, options))) as typeof set });
  }
  /** What ends the question that is under way. */
  let end: ((r: Response) => void) | undefined;
  p.answers["/get-session"] = () => new Promise((resolve) => (end = resolve));
  const log: string[] = [];
  const does = {
    route: (i: 0 | 1) => ((clients[i]!.on = clients[i]!.on ? 0 : 1 + draw(2)), p.show(clients[0]!.on, clients[1]!.on)),
    signal: () => (signals++, p.authClient.$store.notify("$sessionSignal")),
    name: () => ((p.at.who = { ...ANA, name: `N${signals}` }), does.signal()),
    out: () => ((p.at.who = null), does.signal()),
    focus: () => void p.session.get().refetch(),
    answer: () => end?.(Response.json(p.at.who && { session: { id: p.at.who.session, userId: p.at.who.user }, user: { id: p.at.who.user, name: p.at.who.name } })),
    fail: () => (end && failed.add(signals), end?.(down())),
  };
  const step = async (what: keyof typeof does, i: 0 | 1 = 0) => {
    log.push(what === "route" ? `route ${i}` : what);
    await act(async () => void (await does[what](i)));
    await act(() => tick(1));
    if (what === "answer" || what === "fail") end = undefined;
  };
  const walk = async (steps: number, ops: Array<keyof typeof does>) => {
    for (let i = 0; i < steps; i++) await step(ops[draw(ops.length)]!, draw(2) as 0 | 1);
  };
  await walk(12, ["route", "route", "route", "route", "name", "focus", "answer", "fail", "fail"]);
  for (const c of clients) {
    // One that nothing emptied has all it had; a doubt of its own is one signal's, whose question failed.
    expect([log.join(), new Set(c.emptied).size, c.emptied.filter((n) => !failed.has(n))]).toEqual([log.join(), c.emptied.length, []]);
    await until(() => c.seen.at(-1) === "ana");
  }
  await step("out");
  await walk(3, ["route", "focus"]);
  await step(draw(4) ? "fail" : "answer");
  for (const c of clients) await vi.waitFor(() => expect([log.join(), c.seen.at(-1)]).toEqual([log.join(), null]));
});

test("a token whose subject is not the user's id (`jwt.getSubject`): a new name keeps what the client holds", async () => {
  const p = await page({ who: { ...ANA, sub: "employee-7" } });
  await until(() => p.seen.at(-1) === "employee-7");
  await p.show(0);
  const said = watching(p.client);
  p.seen.length = 0;
  await p.rename();
  await until(() => said.length > 0);
  await act(() => tick(30));
  expect([said, p.seen.filter((x) => x !== "employee-7")]).toEqual([[{ samePerson: true }], []]);
});

test("Better Auth cannot say who it is after a sign-out: nothing is read as the one before, and `/token` says it", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  p.answers["/get-session"] = down;
  const said = watching(p.client);
  await p.signOut();
  await until(() => p.seen.at(-1) === null);
  expect(said).toEqual([{ otherPerson: true }]);
  // A sign-in is seen again.
  delete p.answers["/get-session"];
  await p.signIn(BOB);
  await until(() => p.seen.at(-1) === "bob");
  expect(p.seen.slice(p.seen.indexOf("loading"))).not.toContain("ana");
});

test("Better Auth cannot say who it is after a new name: the same person goes on, as whom `/token` names, and no other session", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  p.answers["/get-session"] = down;
  const said = watching(p.client);
  p.seen.length = 0;
  await p.rename();
  await until(() => said.length === 1 && p.seen.at(-1) === "ana");
  delete p.answers["/get-session"];
  await p.rename();
  await until(() => said.length === 2);
  await act(() => tick(30));
  expect([said, p.seen.at(-1)]).toEqual([[{ otherPerson: true }, { samePerson: true }], "ana"]);
});

test("a session that does not say which it is: another person's when something in it is new, and not at each question", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  let name = "Ana";
  p.answers["/get-session"] = () => Response.json({ session: { userId: "ana" }, user: { id: "ana", name } });
  const said = watching(p.client);
  for (const [next, n] of [["Ana", 1], ["Ana", 1], ["Anna", 2]] as const) {
    name = next;
    await p.otherTab(ANA);
    await act(() => tick(30));
    expect(said).toEqual(Array.from({ length: n }, () => ({ otherPerson: true })));
  }
});

test("1. somebody else signs in, and `/token` fails: nothing is read or written as the one before", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  p.answers["/token"] = down;
  await p.signIn(BOB);
  await until(() => p.asked.filter((x) => x === "/token").length > 3);
  p.seen.length = 0;
  const later = p.reads();
  const wrote = p.write();
  await act(() => tick(100));
  expect([later.includes("ana"), p.seen.includes("ana"), p.writes()]).toEqual([false, false, []]);
  delete p.answers["/token"];
  await until(() => later.at(-1) === "bob" && p.seen.at(-1) === "bob");
  await wrote;
  expect([later.includes("ana"), p.writes().includes("ana")]).toEqual([false, false]);
});

test("2. the provider leaves before the first session is known, then somebody else signs in: said to be another person's", async () => {
  const p = await page({ answers: { "/get-session": () => tick(60).then(() => Response.json({ session: { id: "s-ana", userId: "ana" }, user: { id: "ana" } })) } });
  await p.show(0);
  await isAna(p);
  delete p.answers["/get-session"];
  const setAuth = vi.spyOn(p.client, "setAuth");
  p.answers["/token"] = () => tick(50).then(() => Response.json({ token: jwt(BOB) }));
  await p.signIn(BOB);
  await until(() => setAuth.mock.calls.length > 0);
  const later = p.reads();
  await until(() => later.at(-1) === "bob");
  expect(later).not.toContain("ana");
  expect(setAuth.mock.calls.at(-1)![1]).toEqual({ otherPerson: true });
});

test("the provider leaves before it is known that nobody is signed in: what was called meanwhile runs, as nobody", async () => {
  const p = await page({ who: null, answers: { "/get-session": () => tick(40).then(() => Response.json(null)) } });
  await p.show(0);
  expect([await p.write(), p.writes(), p.asked]).toEqual(["ran", [null], ["/get-session"]]);
});

test("3. a provider that comes back and does not know yet who is signed in is the only one that follows", async () => {
  const p = await page({ answers: { "/get-session": () => tick(20).then(down) } });
  await p.show(0);
  await isAna(p);
  expect(watchers(p.client)).toBe(1);
  await p.show(1);
  expect(watchers(p.client)).toBe(0);
  delete p.answers["/get-session"];
  const said = watching(p.client);
  await until(() => said.length > 0);
  await act(() => tick(30));
  expect([said.length, p.seen.at(-1)]).toEqual([1, "ana"]);
});

test.each([false, true])("3. two providers leave together, and one comes back: nothing is left behind it (StrictMode: %s)", async (strict) => {
  const p = await page({ on: 2, strict });
  await isAna(p);
  expect(watchers(p.client)).toBe(0);
  await p.show(0);
  expect(watchers(p.client)).toBe(1);
  await p.show(1);
  expect(watchers(p.client)).toBe(0);
  const calls = [vi.spyOn(p.client, "clearAuth"), vi.spyOn(p.client, "setAuth")];
  p.asked.length = 0;
  p.answers["/token"] = () => new Response(null, { status: 401 });
  await p.rename();
  await act(() => tick(60));
  // (The mounted provider's own: the new name's source.)
  expect(calls.map((c) => c.mock.calls.length)).toEqual([0, 1]);
});

test("4. a sign-out in another tab: nobody", async () => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  await p.otherTab(null);
  await until(() => p.seen.at(-1) === null);
});

test.each(["closed", "a source of the app's own", "a source of the app's own, said to be the same person's", "signed out by the app"])("5. %s: the client is left alone, and Better Auth is not listened to any more", async (what) => {
  const p = await page();
  await isAna(p);
  await p.show(0);
  const own = async () => jwt(ANA);
  if (what === "closed") p.client.close();
  else if (what === "signed out by the app") p.client.clearAuth();
  else p.client.setAuth(own, what.includes("same") ? { samePerson: true } : {});
  const calls = [vi.spyOn(p.client, "clearAuth"), vi.spyOn(p.client, "setAuth")];
  await act(() => tick(20));
  p.asked.length = 0;
  await p.signOut();
  await act(() => tick(60));
  expect(calls.map((c) => c.mock.calls.length)).toEqual([0, 0]);
  if (what.includes("own")) expect(p.seen.at(-1)).toBe("ana");
});
