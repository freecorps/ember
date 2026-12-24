// `/better-auth/react` beside `@convex-dev/better-auth/react` 0.13.1: the same tests over both. Convex's component runs
// on this package's hooks here, so what differs is the component. README, "Better Auth".
import { act, cleanup, render, screen } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { Component, useSyncExternalStore, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as theirs from "@convex-dev/better-auth/react";
import { convexClient as theirPlugin } from "@convex-dev/better-auth/client/plugins";
import { FakeFunctionError } from "@freecorps/ember-client/testing";
import * as ours from "../src/better-auth/react.ts";
import { convexClient } from "../src/better-auth/client/plugins.ts";
import { useConvexAuth, useQuery } from "../src/react.ts";
import type { FunctionReference } from "../src/server.ts";
import { api, makeClient, makeServer, ref, subjectOf, tick, until } from "./helpers.tsx";

vi.mock("convex/react", () => import("../src/react.ts"));

type State = { data: { session: { id: string }; user: { id: string } } | null; isPending: boolean };
const session = (id: string): State => ({ data: { session: { id }, user: { id } }, isPending: false });
const PENDING: State = { data: null, isPending: true };
const NONE: State = { data: null, isPending: false };
let made = 0;
/** As each server writes the session into its tokens: `sessionId` is Convex's, `sid` Ember's. */
const jwt = (id: string) => `h.${Buffer.from(JSON.stringify({ sub: id, sid: id, sessionId: id, n: ++made, exp: 4e9 })).toString("base64url")}.s`;

/** Better Auth's React client with `convexClient()`, and its server. */
function fakeAuth(first: State) {
  let now = first;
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
      () => PENDING,
    );
  const signals = new Set<() => void>();
  const $store = { notify: () => signals.forEach((l) => l()), atoms: { $sessionSignal: { listen: (l: () => void) => (signals.add(l), () => void signals.delete(l)) } } };
  return { client: { useSession, getSession, $fetch: token, convex: { token }, $store }, signOut: () => act($store.notify), getSession, asked, answers, set: (s: State) => act(() => ((now = s), listeners.forEach((l) => l()))) };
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
  const customFetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url, headers } = new Request(input, init);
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
});
