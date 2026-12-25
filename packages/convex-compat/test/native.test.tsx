// Ember's own hooks below `ConvexProvider`, next to this package's: the same component over both, and what it saw has to
// be the same.
import { act, cleanup, renderHook } from "@testing-library/react";
import { Component, StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as client from "@freecorps/ember-client";
import * as native from "@freecorps/ember-react";
import * as values from "@freecorps/ember-values";
import * as compat from "../src/react.ts";
import * as compatServer from "../src/server.ts";
import * as compatValues from "../src/values.ts";
import { api, HOME, jwt, makeClient, makeServer, ref, subjectOf, until, type Row } from "./helpers.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Hooks = Pick<typeof compat, "useQuery" | "useQueries" | "useMutation" | "useAction">;
type Setup = ReturnType<typeof makeClient> & { hooks: Hooks; server: ReturnType<typeof makeServer> };

/** What `story` tells, over the compat package's hooks and over Ember's. */
async function both<T>(story: (s: Setup) => Promise<T>, options: Parameters<typeof makeClient>[1] = {}): Promise<T> {
  const told: T[] = [];
  for (const hooks of [compat, native as unknown as Hooks]) {
    const server = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub, exp: subjectOf(t).exp }), queries: { "items:echo": (_db, args) => args }, mutations: { "items:keep": (_db, args) => args } });
    told.push(await story({ hooks, server, ...makeClient(server, options) }));
    cleanup();
  }
  expect(told[1]).toEqual(told[0]);
  return told[0]!;
}
const add = (s: Setup, n: number, shard = HOME) => act(async () => void s.server.mutateDirect(shard, "items:add", { list: "a", n }));
const ns = (rows: Row[] | undefined) => rows?.map((r) => r.n);
/** A name for each object, in the order they were seen: which renders gave the same one. */
const identities = () => {
  const seen: unknown[] = [];
  return (x: unknown) => (x === undefined ? undefined : seen.includes(x) ? seen.indexOf(x) : seen.push(x) - 1);
};

describe("useQuery", () => {
  test("every render: loading, values, `skip`, other arguments, and which results are the same object", async () => {
    const told = await both(async (s) => {
      const id = identities();
      const log: unknown[] = [];
      const { result, rerender } = renderHook(
        ({ list }) => {
          const rows = s.hooks.useQuery(api.list, list === null ? "skip" : { list });
          log.push([list, ns(rows), id(rows)]);
          return rows;
        },
        { wrapper: s.wrapper, initialProps: { list: null as string | null } },
      );
      rerender({ list: "a" });
      await until(() => result.current);
      await add(s, 1);
      await until(() => result.current?.length === 1);
      rerender({ list: "a" });
      await add(s, 2);
      await until(() => result.current?.length === 2);
      rerender({ list: "b" });
      await until(() => result.current);
      rerender({ list: null });
      rerender({ list: "a" });
      await until(() => result.current);
      return log;
    });
    expect(told).toContainEqual(["a", [1], 1]);
  });

  test("two components have one object, one subscription, and a change in place reaches both and not the next result", async () => {
    await both(async (s) => {
      await add(s, 1);
      await add(s, 2);
      const { result } = renderHook(() => [s.hooks.useQuery(api.list, { list: "a" }), s.hooks.useQuery(api.list, { list: "a" })] as const, { wrapper: s.wrapper });
      await until(() => result.current[0]);
      const same = result.current[0] === result.current[1];
      result.current[0]!.reverse();
      const turned = ns(result.current[1]);
      await add(s, 3);
      await until(() => result.current[0]?.length === 3);
      return [same, turned, ns(result.current[0]), s.server.subscriptionCount(HOME)];
    });
  });

  test("an error is thrown, to the boundary, as the same error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const told = await both(async (s) => {
      const caught: unknown[] = [];
      class Boundary extends Component<{ children: ReactNode }> {
        override state = { failed: false };
        static getDerivedStateFromError = () => ({ failed: true });
        override componentDidCatch = (e: Error & { code?: string }) => void caught.push([e.name, e.message, e.code]);
        override render = () => (this.state.failed ? null : this.props.children);
      }
      const Wrapper = s.wrapper;
      renderHook(() => s.hooks.useQuery(api.broken), { wrapper: ({ children }) => <Wrapper><Boundary>{children}</Boundary></Wrapper> });
      await until(() => caught.length);
      return caught;
    });
    expect(told).toHaveLength(1);
  });

  test("the shard: the client's default one, another default, and one that the function takes from an argument", async () => {
    const routed = ref<compatServer.FunctionReference<"query", "public", { orgId: string }, unknown>>("items:echo", { kind: "org", fromArg: "orgId" });
    const story = async (s: Setup) => {
      const { result } = renderHook(() => [s.hooks.useQuery(api.count), s.hooks.useQuery(routed, { orgId: "7" })], { wrapper: s.wrapper });
      await until(() => result.current[0] !== undefined && result.current[1]);
      return [result.current, ...[HOME, "org:1", "org:7"].map((shard) => s.server.subscriptionCount(shard))];
    };
    expect((await both(story)).slice(1)).toEqual([1, 0, 1]);
    expect((await both(story, { ember: { defaultShard: "org:1" } })).slice(1)).toEqual([0, 1, 1]);
  });

  test("somebody signs in, and out", async () => {
    await both(async (s) => {
      const log: unknown[] = [];
      const { result } = renderHook(() => (log.push(s.hooks.useQuery(api.me)), log.at(-1)), { wrapper: s.wrapper });
      await until(() => result.current === null);
      act(() => s.client.setAuth(async () => jwt("ana")));
      await until(() => result.current === "ana");
      act(() => s.client.clearAuth());
      await until(() => result.current === null);
      return log;
    });
  });

  test("in `StrictMode`, and with arguments of every kind", async () => {
    const echo = ref<compatServer.FunctionReference<"query", "public", Record<string, unknown>, unknown>>("items:echo");
    await both(async (s) => {
      const Wrapper = s.wrapper;
      const args = { a: 1n, b: new Uint8Array([1, 2]), c: [null, -0, 1.5], d: { e: "é" }, f: undefined };
      const { result } = renderHook(() => s.hooks.useQuery(echo, args), { wrapper: ({ children }) => <StrictMode><Wrapper>{children}</Wrapper></StrictMode> });
      await until(() => result.current);
      return result.current;
    });
  });
});

describe("useQueries", () => {
  test("every render: values, an error in its place, other requests, and which answers are the same object", async () => {
    const told = await both(async (s) => {
      const id = identities();
      const log: unknown[] = [];
      const { result, rerender } = renderHook(
        ({ queries }) => {
          const all = s.hooks.useQueries(queries);
          log.push([id(all), Object.entries(all).map(([k, v]) => [k, v instanceof Error ? v.message : (v as unknown), id(v)])]);
          return all;
        },
        { wrapper: s.wrapper, initialProps: { queries: { list: { query: api.list, args: { list: "a" } }, broken: { query: api.broken, args: {} } } as compat.RequestForQueries } },
      );
      await until(() => result.current.list && result.current.broken);
      rerender({ queries: { list: { query: api.list, args: { list: "a" } }, broken: { query: api.broken, args: {} } } });
      await add(s, 1);
      await until(() => (result.current.list as Row[]).length === 1);
      rerender({ queries: { n: { query: api.count, args: {} } } });
      await until(() => result.current.n === 1);
      rerender({ queries: {} });
      return log;
    });
    expect(JSON.stringify(told)).toContain("it broke");
  });
});

describe("arguments that the types let through as `any`", () => {
  const REFUSED: Record<string, unknown> = { date: { x: new Date(0) }, map: [new Map()], instance: { a: [new (class Point {})()] }, hole: { l: [undefined] }, reserved: { $x: 1 }, big: { n: 1n << 64n } };
  /** What Ember's `useQuery` says of it, and what Convex's does. */
  const OWN: Record<string, [string, string]> = {
    date: ["Cannot convert Date to JSON (at x.x): give its getTime() or toISOString()", "Date is not a supported Convex type (present at path .x.x)."],
    map: ["Cannot convert Map to JSON (at x[0]): give Object.fromEntries(map) or [...map]", "Map is not a supported Convex type (present at path .x[0])."],
  };
  const echo = ref<compatServer.FunctionReference<"query", "public", Record<string, unknown>, unknown>>("items:echo");
  const keep = ref<compatServer.FunctionReference<"mutation", "public", Record<string, unknown>, unknown>>("items:keep");

  test("what Convex refuses is refused, with the same words, and nothing is sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const told = await both(async (s) => {
      const { result } = renderHook(() => s.hooks.useMutation(keep), { wrapper: s.wrapper });
      const said: unknown[] = [];
      for (const [kind, x] of Object.entries(REFUSED)) {
        said.push(kind, await result.current({ x }).catch((e: Error) => e.message));
        try {
          renderHook(() => s.hooks.useQuery(echo, { x }), { wrapper: s.wrapper });
        } catch (e) {
          // Ember's `useQuery` encodes its arguments first, so what has no JSON is refused in Ember's words there.
          const own = s.hooks === native ? OWN[kind] : undefined;
          said.push(own?.[0] === (e as Error).message ? own[1] : (e as Error).message);
        }
      }
      return said;
    });
    expect(told).toHaveLength(Object.keys(REFUSED).length * 3);
    expect(told.slice(0, 3)).toEqual(["date", "Date is not a supported Convex type (present at path .x.x).", "Date is not a supported Convex type (present at path .x.x)."]);
  });

  test("an `ArrayBuffer`: its bytes for a mutation, and refused by Ember's `useQuery`", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const x = new Uint8Array([1, 2]).buffer;
    expect(await both(async (s) => renderHook(() => s.hooks.useMutation(keep), { wrapper: s.wrapper }).result.current({ x }))).toEqual({ x: new Uint8Array([1, 2]) });
    const s = makeClient(makeServer());
    expect(() => renderHook(() => native.useQuery(echo, { x }), { wrapper: s.wrapper })).toThrow("Cannot convert ArrayBuffer to JSON (at x): give new Uint8Array(buffer)");
  });
});

describe("useMutation, with no optimistic update", () => {
  test("its result, an error, the same function between renders, the order, and the shard", async () => {
    await both(async (s) => {
      const { result, rerender } = renderHook(() => ({ add: s.hooks.useMutation(api.add), addIn: s.hooks.useMutation(api.addIn), rows: s.hooks.useQuery(api.list, { list: "a" }) }), { wrapper: s.wrapper });
      const first = result.current.add;
      rerender();
      const same = result.current.add === first;
      let ids: unknown;
      await act(async () => (ids = (await Promise.all([1, 2, 3].map((n) => first({ list: "a", n })))).map((id) => typeof id)));
      await until(() => result.current.rows?.length === 3);
      const failed = await first({ list: "a", n: -1 }).catch((e: Error & { data?: unknown; outcome?: string }) => [e.name, e.message, e.data, e.outcome, e instanceof compatValues.ConvexError]);
      return [same, ids, ns(result.current.rows), failed, await result.current.addIn({ orgId: "7" })];
    });
  });

  test("a call under way: the connection state counts it, and leaving the page asks first", async () => {
    const told = await both(async (s) => {
      const { result } = renderHook(() => ({ add: s.hooks.useMutation(api.add), state: compat.useConvexConnectionState() }), { wrapper: s.wrapper });
      const leave = () => {
        const e = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      };
      const before = leave();
      let call: Promise<unknown>;
      act(() => void (call = result.current.add({ list: "a", n: 1 })));
      const during = [result.current.state.inflightMutations, result.current.state.hasInflightRequests, leave()];
      await act(async () => void (await call));
      return [before, during, result.current.state.inflightMutations, leave()];
    }, { unsavedChangesWarning: true });
    expect(told).toEqual([false, [1, true, true], 0, false]);
  });
});

test("an action of `useAction` under way is counted, and its arguments are looked at", async () => {
  const run = { ...api.add } as unknown as compatServer.FunctionReference<"action", "public", { x: unknown }, number>;
  const fetch = (async () => new Response('{"ok":true,"value":7}')) as never;
  const told = await both(async (s) => {
    const { result } = renderHook(() => ({ run: s.hooks.useAction(run), n: s.hooks.useQuery(api.count, {}), state: compat.useConvexConnectionState() }), { wrapper: s.wrapper });
    await until(() => result.current.n === 0);
    let call: Promise<unknown>;
    act(() => void (call = result.current.run({ x: 1 })));
    const during = result.current.state.inflightActions;
    let answer: unknown;
    await act(async () => void (answer = await call));
    return [during, answer, result.current.state.inflightActions, await result.current.run({ x: new Date(0) }).catch((e: Error) => e.message)];
  }, { ember: { fetch } });
  expect(told).toEqual([1, 7, 0, "Date is not a supported Convex type (present at path .x)."]);
});

test("what has no hook is the very same thing", () => {
  expect(compatServer.getFunctionName).toBe(client.getFunctionName);
  expect([compatValues.v, compatValues.compareValues]).toEqual([values.v, values.compareValues]);
  expect(compatValues.v).toBe(values.v);
});
