// `/better-auth/react` beside `@convex-dev/better-auth/react` 0.13.1: the same tests over both. Convex's component runs
// on this package's hooks here, so what differs is the component. README, "Better Auth".
import { act, cleanup, render, screen } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { Component, Fragment, StrictMode, useEffect, useLayoutEffect, useSyncExternalStore, type FunctionComponent, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as theirs from "@convex-dev/better-auth/react";
import { convexClient as theirPlugin } from "@convex-dev/better-auth/client/plugins";
import { EmberAuthProvider } from "@freecorps/ember-auth/react";
import { EmberClient, unsafeRef } from "@freecorps/ember-client";
import { FakeFunctionError } from "@freecorps/ember-client/testing";
import * as ours from "../src/better-auth/react.ts";
import { convexClient } from "../src/better-auth/client/plugins.ts";
import { Authenticated, useConvexAuth, useMutation, useQuery } from "../src/react.ts";
import type { FunctionReference } from "../src/server.ts";
import { api, authClientOf, authClientsLeft, HOME, makeClient, makeServer, ref, subjectOf, tick, until } from "./helpers.tsx";

vi.mock("convex/react", () => import("../src/react.ts"));

type State = { data: { session: { id: string }; user: { id: string } } | null; isPending: boolean; error?: { status: number } };
const session = (id: string): State => ({ data: { session: { id }, user: { id } }, isPending: false });
const PENDING: State = { data: null, isPending: true };
const NONE: State = { data: null, isPending: false };
const FAILED: State = { data: null, isPending: false, error: { status: 503 } };
let made = 0;
/** As each server writes the session into its tokens: `sessionId` is Convex's, `sid` Ember's. */
const jwt = (id: string) => `h.${Buffer.from(JSON.stringify({ sub: id, sid: id, sessionId: id, n: ++made, exp: 4e9 })).toString("base64url")}.s`;

/** Better Auth's React client with `convexClient()`, and its server. */
function fakeAuth(first: State) {
  const refetch = () => {};
  let now = { ...first, refetch };
  const pending = { ...PENDING, refetch };
  const listeners = new Set<() => void>();
  const asked: string[] = [];
  const answers: (() => unknown)[] = [];
  const token = async (_path?: unknown, options?: { query?: object }) => {
    const id = now.data!.session.id;
    asked.push(options?.query ? `${id} ${Object.keys(options.query).join()}` : id);
    return (await (answers.shift() ?? (() => ({ data: { token: jwt(id) } })))()) as { data?: unknown };
  };
  const getSession = vi.fn(async () => ({ data: now.data }));
  const useSession = () =>
    useSyncExternalStore(
      (l) => (listeners.add(l), () => void listeners.delete(l)),
      () => now,
      () => pending,
    );
  const signals = new Set<() => void>();
  const $store = { notify: () => signals.forEach((l) => l()), atoms: { $sessionSignal: { listen: (l: () => void) => (signals.add(l), () => void signals.delete(l)) } } };
  return { client: { useSession, getSession, $fetch: token, convex: { token }, $store }, signOut: () => act($store.notify), getSession, asked, answers, set: (s: State) => act(() => ((now = { ...s, refetch }), listeners.forEach((l) => l()))) };
}
type Auth = ReturnType<typeof fakeAuth>;

const user = ref<FunctionReference<"query", "public", Record<string, never>, string>>("auth:user");
const unauthenticated = (e: unknown) => (e as { code?: string }).code === "Unauthenticated";
const server = () =>
  makeServer({
    query: true,
    verify: (t) => ({ subject: subjectOf(t).sub }),
    queries: {
      "auth:user": (db, _args, ctx) => {
        if (!ctx.identity || db.all("ended").length) throw new FakeFunctionError("Unauthenticated", "no session", {}, "app");
        return ctx.identity.subject;
      },
    },
    mutations: { "auth:end": (db) => db.insert("ended", {}) },
  });

function Me(): ReactNode {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const me = useQuery(api.me);
  return <p data-testid="me">{`${isLoading ? "loading" : isAuthenticated ? "in" : "out"} ${me}`}</p>;
}
const shown = () => screen.getByTestId("me").textContent;

afterEach(cleanup);
afterAll(authClientsLeft);
const leave = async (client: { close(): Promise<void> }) => (cleanup(), await client.close());

describe.each([
  ["Convex's", theirs as unknown as typeof ours],
  ["Ember's", ours],
])("%s", (_, { ConvexBetterAuthProvider, AuthBoundary }) => {
  const app = (auth: Auth, client: ReturnType<typeof makeClient>["client"], initialToken?: string) => (
    <ConvexBetterAuthProvider client={client} authClient={auth.client} initialToken={initialToken}>
      <Me />
    </ConvexBetterAuthProvider>
  );

  // (First: Convex's takes one `initialToken` in the life of the module.)
  test("the page's token: signed in from the first render, no other asked for, and over with the session", async () => {
    const s = server();
    const { client } = makeClient(s, { expectAuth: true });
    const auth = fakeAuth(PENDING);
    const token = jwt("ana");
    expect(renderToString(app(auth, client, token))).toContain("loading undefined");
    render(app(auth, client, token));
    await until(() => shown() === "in ana");
    auth.set(session("ana"));
    await tick(20);
    expect([shown(), auth.asked]).toEqual(["in ana", []]);
    auth.set(NONE);
    await until(() => shown() === "out null");
    // Better Auth asks for the session again.
    auth.set(PENDING);
    await tick(20);
    expect(shown()).toBe("loading null");
    await leave(client);
  });

  test("without one: a token for the session, and another one for the next session", async () => {
    const { client } = makeClient(server());
    const auth = fakeAuth(PENDING);
    render(app(auth, client));
    await tick(20);
    expect([shown()!.split(" ")[0], auth.asked]).toEqual(["loading", []]);
    auth.set(session("ana"));
    await until(() => shown() === "in ana");
    auth.set(session("bo"));
    await until(() => shown() === "in bo");
    expect(auth.asked).toEqual(["ana", "bo"]);
    await leave(client);
  });

  /** An app below `AuthBoundary`, with a boundary of its own around it. */
  function boundary(auth: Auth, client: ReturnType<typeof makeClient>["client"], child: ReactNode = <i>child</i>) {
    const onUnauth = vi.fn();
    class Outer extends Component<{ children: ReactNode }> {
      override state = { error: "" };
      static getDerivedStateFromError = (e: Error) => ({ error: e.message });
      override render = () => (this.state.error ? <b>{`outer: ${this.state.error}`}</b> : this.props.children);
    }
    render(
      <Outer>
        <ConvexBetterAuthProvider client={client} authClient={auth.client}>
          <AuthBoundary authClient={auth.client} onUnauth={onUnauth} getAuthUserFn={user} isAuthError={unauthenticated} renderFallback={() => <u>fallback</u>}>
            {child}
          </AuthBoundary>
        </ConvexBetterAuthProvider>
      </Outer>,
    );
    return { onUnauth, order: () => [auth.getSession.mock.invocationCallOrder[0]! < onUnauth.mock.invocationCallOrder[0]!, onUnauth.mock.calls.length] };
  }

  test("AuthBoundary: once nobody is signed in, the session is asked for, then `onUnauth`", async () => {
    const { client } = makeClient(server());
    const auth = fakeAuth(PENDING);
    const { onUnauth, order } = boundary(auth, client);
    await tick(20);
    expect([onUnauth.mock.calls.length, screen.queryByText("child") !== null]).toEqual([0, true]);
    auth.set(NONE);
    await until(() => onUnauth.mock.calls.length);
    expect([order(), screen.queryByText("child") !== null]).toEqual([[true, 1], true]);
    await leave(client);
  });

  test("AuthBoundary: a session that ends on the server is noticed by its query", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = server();
    const { client } = makeClient(s);
    const auth = fakeAuth(session("ana"));
    const { onUnauth, order } = boundary(auth, client);
    await until(() => s.subscriptionCount("global:main") === 1);
    await tick(20);
    expect(onUnauth).not.toHaveBeenCalled();
    act(() => void s.mutateDirect("global:main", "auth:end", {}));
    await until(() => screen.queryByText("fallback"));
    await until(() => onUnauth.mock.calls.length);
    expect([order(), screen.queryByText("child")]).toEqual([[true, 1], null]);
    await leave(client);
  });

  test("AuthBoundary: nor one that is gone when the children are tried again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = makeClient(server());
    const auth = fakeAuth(session("ana"));
    let thrown = 0;
    // (React renders all anew after an error, and only then tells the boundary: it has to throw until there.)
    const Once = () => {
      if (thrown < 4) throw new Error(`once ${++thrown}`);
      return <i>child</i>;
    };
    const { onUnauth } = boundary(auth, client, <Once />);
    await tick(20);
    expect([thrown, screen.queryByText("child") !== null, onUnauth.mock.calls.length, auth.getSession.mock.calls.length]).toEqual([4, true, 0, 0]);
    await leave(client);
  });

  test("AuthBoundary: another error is not its own", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = makeClient(server());
    const auth = fakeAuth(session("ana"));
    const Broken = () => <>{useQuery(api.broken)}</>;
    const { onUnauth } = boundary(auth, client, <Broken />);
    await until(() => screen.queryByText(/^outer: /));
    expect(onUnauth).not.toHaveBeenCalled();
    await leave(client);
  });
});

/** Better Auth's own client over `on`, its server: one session, and tokens that say its user and its organization. */
function realAuth(plugin: typeof convexClient) {
  const on = { session: { id: "s1", userId: "ana", activeOrganizationId: "o1" }, user: { id: "ana", name: "A" }, tokenStatus: 200, asked: 0 };
  const customFetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.endsWith("/token")) {
      on.asked++;
      const { session, user } = on;
      await tick(10);
      return on.tokenStatus === 200 ? Response.json({ token: `h.${Buffer.from(JSON.stringify({ sub: user.id, sid: session.id, sessionId: session.id, org: session.activeOrganizationId, n: ++made, exp: 4e9 })).toString("base64url")}.s` }) : new Response(null, { status: on.tokenStatus });
    }
    if (path.endsWith("/update-user")) on.user = { ...on.user, ...(JSON.parse(String(init!.body)) as object) };
    return Response.json(path.endsWith("/get-session") ? { session: on.session, user: on.user } : { status: true });
  };
  const client = authClientOf(createAuthClient({ baseURL: "https://app.test", fetchOptions: { customFetchImpl, retry: 0 }, plugins: [plugin()] }));
  const changed = () => client.$store.notify("$sessionSignal");
  return { on, client, changed };
}

describe.each([
  ["Convex's", theirs as unknown as typeof ours, theirPlugin as unknown as typeof convexClient],
  ["Ember's", ours, convexClient],
])("%s, when what Better Auth knows of the user changes", (name, { ConvexBetterAuthProvider }, plugin) => {
  const whoIn = ref<FunctionReference<"query", "public", Record<string, never>, string>>("auth:in");
  const run = ref<FunctionReference<"mutation", "public", Record<string, never>, string>>("auth:run");
  const mounts = vi.fn();
  // (Inside `act` nothing is rendered until all is done, and a loading state in between is not seen.)
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  beforeEach(() => void (env.IS_REACT_ACT_ENVIRONMENT = false));
  afterEach(() => void (env.IS_REACT_ACT_ENVIRONMENT = true));
  function Form(): ReactNode {
    // (Counted in the commit that shows the form: a passive effect runs in a later task, after a test may have looked.)
    useLayoutEffect(() => mounts(), []);
    return (
      <>
        <input data-testid="input" />
        <p data-testid="who">{useQuery(whoIn)}</p>
      </>
    );
  }
  async function form() {
    mounts.mockClear();
    const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; org: string };
    const is = ({ identity }: { identity?: { subject: string; claims?: Record<string, unknown> } | null }) => `${identity?.subject} ${identity?.claims?.org as string}`;
    const s = makeServer({ verify: (t) => ({ subject: claims(t).sub, claims: claims(t) }), queries: { "auth:in": (_db, _args, ctx) => is(ctx) }, mutations: { "auth:run": (_db, _args, ctx) => is(ctx) } });
    const { client } = makeClient(s);
    const auth = realAuth(plugin);
    const states: string[] = [];
    const Watch = () => {
      const { isLoading, isAuthenticated } = useConvexAuth();
      states.push(isLoading ? "loading" : isAuthenticated ? "in" : "out");
      return null;
    };
    render(
      <ConvexBetterAuthProvider client={client} authClient={auth.client}>
        <Watch />
        <Authenticated>
          <Form />
        </Authenticated>
      </ConvexBetterAuthProvider>,
    );
    const who = () => screen.queryByTestId("who")?.textContent;
    await until(() => who() === "ana o1");
    const input = () => screen.queryByTestId<HTMLInputElement>("input");
    input()!.value = "half";
    states.length = 0;
    return { ...auth, convex: client, who, states, kept: () => [input()?.value, mounts.mock.calls.length, states.filter((x) => x !== "in")] };
  }

  test.each([200, 503])("another name: what is half typed stays (`/token` answers %s)", async (status) => {
    const { on, client, kept, who, convex } = await form();
    on.tokenStatus = status;
    await client.updateUser({ name: "B" });
    await tick(80);
    expect(client.$store.atoms.session!.get()).toMatchObject({ data: { user: { name: "B" } } });
    expect([kept(), who()]).toEqual([["half", 1, []], "ana o1"]);
    await leave(convex);
  });

  test("another session: loading, with nothing of the user before", async () => {
    const { on, changed, kept, who, states, convex } = await form();
    on.session = { id: "s2", userId: "bo", activeOrganizationId: "o1" };
    on.user = { id: "bo", name: "B" };
    const shown = new Set<unknown>();
    const before = screen.getByTestId("who");
    const watch = new MutationObserver(() => shown.add(who()));
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    changed();
    await until(() => who() === "bo o1");
    watch.disconnect();
    expect([states.includes("loading"), states.includes("out"), kept().slice(0, 2)]).toEqual([true, false, ["", 2]]);
    expect([...shown].filter((x) => x)).toEqual(["bo o1"]);
    // The form that stood went as it was: never with the next user's data.
    expect([before.isConnected, before.textContent]).toEqual([false, "ana o1"]);
    await leave(convex);
  });

  // (Convex's package goes on with the token it has, until that ends.)
  if (name === "Ember's") {
    test("another user: a query outside `Authenticated` shows nothing of the one before while the token is on its way (#1122)", async () => {
      const s = server();
      const { client } = makeClient(s);
      const auth = fakeAuth(session("ana"));
      const app = (more?: ReactNode) => (
        <ConvexBetterAuthProvider client={client} authClient={auth.client}>
          <Me />
          {more}
        </ConvexBetterAuthProvider>
      );
      const { rerender } = render(app());
      await until(() => shown() === "in ana");
      let answer!: () => void;
      const held = new Promise<void>((r) => (answer = r));
      auth.answers.push(async () => (await held, { data: { token: jwt("bo") } }));
      auth.set(session("bo"));
      await until(() => shown() === "loading undefined");
      // Nor does what is mounted meanwhile.
      const late: unknown[] = [];
      const Late = () => (late.push(useQuery(api.me)), null);
      rerender(app(<Late />));
      await tick(20);
      expect([shown(), late.filter(Boolean)]).toEqual(["loading undefined", []]);
      answer();
      await until(() => shown() === "in bo");
      expect(late.filter(Boolean)).not.toContain("ana");
      await leave(client);
    });

    test("another user: told once, and what is asked as it is told is answered as that one", async () => {
      const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }), mutations: { "auth:run": (_db, _args, ctx) => ctx.identity?.subject } });
      const { client } = makeClient(s);
      const auth = fakeAuth(session("ana"));
      render(
        <ConvexBetterAuthProvider client={client} authClient={auth.client}>
          <Me />
        </ConvexBetterAuthProvider>,
      );
      await until(() => shown() === "in ana");
      const asked: Promise<unknown>[] = [];
      let told = 0;
      client.ember.onIdentityChange(() => {
        told++;
        asked.push(client.query(api.me), client.mutation(run));
      });
      auth.set(session("bo"));
      await until(() => shown() === "in bo");
      expect(await Promise.all(asked)).toEqual(["bo", "bo"]);
      expect(told).toBe(1);
      await leave(client);
    });

    test("another session of the same user: what a query outside `Authenticated` shows stays", async () => {
      const { client } = makeClient(server());
      const auth = fakeAuth(session("bo"));
      const seen: unknown[] = [];
      const Seen = () => (seen.push(useQuery(api.me)), null);
      render(
        <ConvexBetterAuthProvider client={client} authClient={auth.client}>
          <Me />
          <Seen />
        </ConvexBetterAuthProvider>,
      );
      await until(() => shown() === "in bo");
      // (Somebody else, before it: that was said for this one time.)
      auth.set(session("ana"));
      await until(() => shown() === "in ana");
      const from = seen.length;
      auth.answers.push(() => ({ data: { token: `h.${Buffer.from(JSON.stringify({ sub: "ana", sid: "s2", sessionId: "s2", exp: 4e9 })).toString("base64url")}.s` } }));
      auth.set({ data: { session: { id: "s2" }, user: { id: "ana" } }, isPending: false });
      await until(() => auth.asked.length === 3 && shown() === "in ana");
      expect(seen.slice(from)).not.toContain(undefined);
      await leave(client);
    });

    test("another active organization: the server has the new token at once, and nothing is mounted anew", async () => {
      const { on, changed, kept, who, convex } = await form();
      const before = on.asked;
      on.session = { ...on.session, activeOrganizationId: "o2" };
      changed();
      await until(() => who() === "ana o2");
      expect([on.asked - before, kept()]).toEqual([1, ["half", 1, []]]);
      await leave(convex);
    });

    test("and when `/token` fails at that moment: no call goes out with the token before, and it is asked for again", async () => {
      const { on, changed, kept, who, convex } = await form();
      on.tokenStatus = 503;
      on.session = { ...on.session, activeOrganizationId: "o2" };
      const before = on.asked;
      changed();
      await until(() => on.asked > before);
      let answered: unknown;
      const asked = convex.mutation(run).then((x) => (answered = x));
      await tick(80);
      expect([kept(), who(), answered]).toEqual([["half", 1, []], "ana o1", undefined]);
      on.tokenStatus = 200;
      expect(await asked).toBe("ana o2");
      await until(() => who() === "ana o2");
      expect(kept()).toEqual(["half", 1, []]);
      await leave(convex);
    });

    /** Below `Authenticated`, a component that writes in its effect, at first and for each active organization. */
    async function writer(Around: FunctionComponent<{ children: ReactNode }>) {
      const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; org: string };
      const s = makeServer({ verify: (t) => ({ subject: claims(t).sub, claims: claims(t) }), mutations: { "auth:write": (db, { meant }) => db.insert("writes", { meant }) } });
      const { client: convex } = makeClient(s);
      const auth = realAuth(plugin);
      const write = ref<FunctionReference<"mutation", "public", { meant: string }, string>>("auth:write", { kind: "org", fromClaim: "org" });
      const calls: Promise<unknown>[] = [];
      const Writer = () => {
        const org = (auth.client.useSession().data?.session as { activeOrganizationId?: string } | undefined)?.activeOrganizationId;
        const run = useMutation(write);
        useEffect(() => void (org && calls.push(run({ meant: org }))), [org, run]);
        return null;
      };
      render(
        <Around>
          <ConvexBetterAuthProvider client={convex} authClient={auth.client}>
            <Authenticated>
              <Writer />
            </Authenticated>
          </ConvexBetterAuthProvider>
        </Around>,
      );
      await until(() => calls.length);
      const stored = async () => (await Promise.all(calls), ["o1", "o2"].map((o) => s.rows(`org:${o}`, "writes").map((r) => r.meant)));
      return { ...auth, convex, calls, stored };
    }

    // (Strict mode runs the effects of what is new twice.)
    test.each([
      ["", Fragment, ["o1"]],
      [", in strict mode", StrictMode, ["o1", "o1"]],
    ])("a mutation in a child's effect goes to the organization that the child sees%s", async (_, Around, first) => {
      const { on, changed, stored, calls, convex } = await writer(Around);
      // The first render after the sign-in.
      expect(await stored()).toEqual([first, []]);
      on.session = { ...on.session, activeOrganizationId: "o2" };
      changed();
      await until(() => calls.length > first.length);
      expect(await stored()).toEqual([first, ["o2"]]);
      await leave(convex);
    });
  }
});

test("a first question for the session that fails signs nobody out either: loading, until there is an answer", async () => {
  const { client } = makeClient(server(), { expectAuth: true });
  const auth = fakeAuth(PENDING);
  const states = new Set<string>();
  const Watch = () => (states.add(((a) => (a.isLoading ? "loading" : a.isAuthenticated ? "in" : "out"))(useConvexAuth())), null);
  const onUnauth = vi.fn();
  render(
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client}>
      <Watch />
      <ours.AuthBoundary authClient={auth.client} onUnauth={onUnauth} getAuthUserFn={user} isAuthError={unauthenticated}>
        <Me />
      </ours.AuthBoundary>
    </ours.ConvexBetterAuthProvider>,
  );
  auth.set(FAILED);
  await act(() => tick(20));
  expect([[...states], auth.asked, onUnauth.mock.calls.length]).toEqual([["loading"], [], 0]);
  auth.set(session("ana"));
  await until(() => shown() === "in ana");
  expect([states.has("out"), onUnauth.mock.calls.length]).toEqual([false, 0]);
  await leave(client);
});

test("a server that cannot be reached signs nobody out (Convex's does)", async () => {
  const { client } = makeClient(server());
  const auth = fakeAuth(session("ana"));
  auth.answers.push(() => ({ data: null, error: { status: 503 } }));
  const states: string[] = [];
  const Watch = () => (states.push(shownOf(useConvexAuth())), null);
  const shownOf = (a: { isLoading: boolean; isAuthenticated: boolean }) => (a.isLoading ? "loading" : a.isAuthenticated ? "in" : "out");
  render(
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client}>
      <Watch />
      <Me />
    </ours.ConvexBetterAuthProvider>,
  );
  await until(() => shown() === "in ana");
  expect([states.includes("out"), auth.asked.length]).toEqual([false, 2]);
  await leave(client);
});

test("a token that the server refuses is made anew, not taken from Better Auth's cookie cache", async () => {
  const refused = jwt("ana");
  const { client } = makeClient(makeServer({ verify: (t) => (t === refused ? null : { subject: subjectOf(t).sub }) }));
  const auth = fakeAuth(session("ana"));
  auth.answers.push(() => ({ data: { token: refused } }));
  render(
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client}>
      <Me />
    </ours.ConvexBetterAuthProvider>,
  );
  await until(() => shown() === "in ana");
  expect(auth.asked).toEqual(["ana", "ana disableCookieCache"]);
  await leave(client);
});

test("a source for each session, and none for a client of Better Auth's that nobody is signed in to", async () => {
  const { client } = makeClient(server());
  const setAuth = vi.spyOn(client, "setAuth");
  const tree = (auth: Auth) => (
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client}>
      <Me />
    </ours.ConvexBetterAuthProvider>
  );
  const auth = fakeAuth(session("ana"));
  const { rerender } = render(tree(auth));
  await until(() => shown() === "in ana");
  auth.set(session("bo"));
  await until(() => shown() === "in bo");
  expect(setAuth).toHaveBeenCalledTimes(2);
  auth.set(NONE);
  await until(() => shown() === "out null");
  rerender(tree(fakeAuth(NONE)));
  await tick(20);
  expect([shown(), setAuth.mock.calls.length]).toEqual(["out null", 2]);
  await leave(client);
});

test("signed out by a refused token and a `/token` that fails: in again when something of the session changes", async () => {
  const refused = jwt("ana");
  const { client } = makeClient(makeServer({ verify: (t) => (t === refused ? null : { subject: subjectOf(t).sub }) }));
  const auth = fakeAuth(session("ana"));
  auth.answers.push(() => ({ data: { token: refused } }), () => ({ data: null, error: { status: 503 } }));
  render(
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client}>
      <Me />
    </ours.ConvexBetterAuthProvider>,
  );
  await until(() => shown() === "out null");
  await tick(40);
  expect(auth.asked).toEqual(["ana", "ana disableCookieCache"]);
  auth.set({ data: { session: { id: "ana" }, user: { id: "ana", name: "B" } as { id: string } }, isPending: false });
  await until(() => shown() === "in ana");
  await leave(client);
});

test("a sign-out before the first answer about the session, which never comes: nobody", async () => {
  const s = server();
  const { client } = makeClient(s, { expectAuth: true });
  const auth = fakeAuth(PENDING);
  render(
    <ours.ConvexBetterAuthProvider client={client} authClient={auth.client} initialToken={jwt("ana")}>
      <Me />
    </ours.ConvexBetterAuthProvider>,
  );
  await until(() => shown() === "in ana");
  auth.signOut();
  await until(() => shown() === "loading null");
  await leave(client);
});

test("`convexClient()`: the token's call is Better Auth's own, to Ember's `/token`", async () => {
  const seen: string[] = [];
  const redirects: unknown[] = [];
  const customFetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url, headers } = new Request(input, init);
    if (url.includes("/auth/token")) redirects.push(init?.redirect);
    seen.push(`${method} ${url} ${headers.get("x-a")}`);
    return url.includes("refused") ? Response.json({ code: "UNAUTHORIZED" }, { status: 401 }) : Response.json({ token: "a.b.c" });
  };
  const options = { baseURL: "https://app.test", fetchOptions: { customFetchImpl } };
  const mine = createAuthClient({ ...options, plugins: [convexClient()] });
  const its = createAuthClient({ ...options, plugins: [theirPlugin()] });
  for (const auth of [mine, its]) {
    expect(await auth.convex.token()).toEqual({ data: { token: "a.b.c" }, error: null });
    await auth.convex.token({ fetchOptions: { throw: false, headers: { "x-a": "1" } } });
    expect(await auth.convex.token({ query: { refused: "1" } as never })).toMatchObject({ data: null, error: { status: 401 } });
  }
  const calls = (path: string) => [`GET https://app.test/api/auth/${path} null`, `GET https://app.test/api/auth/${path} 1`, `GET https://app.test/api/auth/${path}?refused=1 null`];
  expect(seen).toEqual([...calls("token"), ...calls("convex/token")]);
  // Ours follows no redirect with the session (#731), unless the call says so.
  expect(redirects).toEqual(["manual", "manual", "manual"]);
  await mine.convex.token({ fetchOptions: { redirect: "error" } });
  expect(redirects.at(-1)).toBe("error");
});

test.each([["two of them", true], ["one in the place of another", false]])("`EmberAuthProvider`, %s for one client: what was called while Better Auth loads runs, once", async (_, both) => {
  const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }), mutations: { "notes:add": (db, _args, ctx) => db.insert("notes", { by: ctx.identity?.subject ?? null }) } });
  const client = new EmberClient({ url: "https://ember.test", WebSocket: s.WebSocket, fetch: s.fetch, connectivity: null, defaultShard: HOME, heartbeat: false, httpFirst: false });
  const auth = fakeAuth(PENDING);
  // (`/token` answers after `/get-session`.)
  auth.answers.push(() => tick(30).then(() => ({ data: { token: jwt("ana") } })));
  const tree = (...keys: string[]) => keys.map((key) => <EmberAuthProvider key={key} client={client} authClient={auth.client} />);
  const { rerender } = render(<>{both ? tree("a", "b") : tree("a")}</>);
  const add = client.mutation(unsafeRef<"mutation">("notes:add"), {});
  rerender(<>{tree("b")}</>);
  await act(() => tick(10));
  auth.set(session("ana"));
  await add;
  expect(s.rows(HOME, "notes").map((r) => r.by)).toEqual(["ana"]);
  cleanup();
  client.close();
});

/** Ember's own provider, over a real client: what the children call before it is known who is signed in. */
test.each([
  ["a session", session("ana"), "ana"],
  ["nobody", NONE, null],
])("`EmberAuthProvider` while Better Auth loads: a write and a query wait, then run as whoever it is (%s)", async (_, answer, who) => {
  const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }), mutations: { "notes:add": (db, _args, ctx) => db.insert("notes", { by: ctx.identity?.subject ?? null }) } });
  const client = new EmberClient({ url: "https://ember.test", WebSocket: s.WebSocket, fetch: s.fetch, connectivity: null, defaultShard: HOME, heartbeat: false, httpFirst: false });
  const auth = fakeAuth(PENDING);
  const seen: unknown[] = [];
  const Child = () => {
    useEffect(() => {
      void client.mutation(unsafeRef<"mutation">("notes:add"), {});
      return client.subscribe(unsafeRef<"query">("items:me"), {}, {}, (x) => seen.push(x.status === "success" ? x.value : x.status));
    }, []);
    return null;
  };
  render(
    <EmberAuthProvider client={client} authClient={auth.client}>
      <Child />
    </EmberAuthProvider>,
  );
  await act(() => tick(40));
  // A question that failed says nothing of who is signed in.
  auth.set(FAILED);
  await act(() => tick(40));
  expect([s.rows(HOME, "notes"), seen.filter((x) => x !== "loading")]).toEqual([[], []]);
  auth.set(answer);
  await until(() => s.rows(HOME, "notes").length === 1 && seen.at(-1) === who);
  expect(s.rows(HOME, "notes").map((r) => r.by)).toEqual([who]);
  expect(seen.filter((x) => x !== "loading").every((x) => x === who)).toBe(true);
  cleanup();
  client.close();
});
