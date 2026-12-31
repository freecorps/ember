import type { ReactNode } from "react";
import { vi } from "vitest";
import { FakeEmberServer, FakeFunctionError, type FakeServerOptions } from "@freecorps/ember-client/testing";
import { FUNCTION_NAME, FUNCTION_SHARD } from "@freecorps/ember-client";
import { ConvexProvider, ConvexReactClient, type ConvexReactClientOptions } from "../src/react.ts";
import type { FunctionReference, PaginationOptions, PaginationResult } from "../src/server.ts";

export const HOME = "global:main";
export type Row = { _id: string; n: number; list: string };

/** A reference as `_generated/api.js` makes it: with the shard the function runs in. */
export const ref = <F,>(name: string, shard: object | null = null) => ({ [FUNCTION_NAME]: name, [FUNCTION_SHARD]: shard }) as unknown as F;
export const api = {
  count: ref<FunctionReference<"query", "public", Record<string, never>, number>>("items:count"),
  list: ref<FunctionReference<"query", "public", { list: string }, Row[]>>("items:list"),
  page: ref<FunctionReference<"query", "public", { list: string; paginationOpts: PaginationOptions }, PaginationResult<Row>>>("items:page"),
  me: ref<FunctionReference<"query", "public", Record<string, never>, string | null>>("items:me"),
  broken: ref<FunctionReference<"query", "public", Record<string, never>, null>>("items:broken"),
  add: ref<FunctionReference<"mutation", "public", { list: string; n: number }, string>>("items:add"),
  /** Runs in the shard of its `orgId`. */
  addIn: ref<FunctionReference<"mutation", "public", { orgId: string }, null>>("items:addIn", { kind: "org", fromArg: "orgId" }),
  /** Its caller names the shard. */
  named: ref<FunctionReference<"query", "public", Record<string, never>, null>>("items:named", { kind: "org" }),
};

export function makeServer(opts: FakeServerOptions = {}) {
  return new FakeEmberServer({
    ident: true,
    batch: true,
    ...opts,
    queries: {
      "items:count": (db) => db.all("items").length,
      "items:list": (db, { list }) => db.where<Row>("items", "list", list),
      "items:page": (db, { list, paginationOpts: o }) => {
        const all = db.where<Row>("items", "list", list).sort((a, b) => b.n - a.n);
        const at = (c: string | null | undefined) => (c === "e" ? all.length : c ? all.filter((x) => x.n >= Number(c)).length : 0);
        const from = at(o.cursor);
        const to = o.endCursor ? at(o.endCursor) : Math.min(all.length, from + o.numItems);
        const isDone = o.endCursor ? o.endCursor === "e" : to >= all.length;
        return { page: all.slice(from, to), isDone, continueCursor: o.endCursor ?? (isDone ? "e" : String(all[to - 1]!.n)) };
      },
      "items:me": (_db, _args, ctx) => ctx.identity?.subject ?? null,
      "items:broken": () => {
        throw new FakeFunctionError("broken", "it broke");
      },
      ...opts.queries,
    },
    mutations: {
      "items:add": (db, { list, n }) => {
        if (n < 0) throw new FakeFunctionError("Negative", "below zero", { n }, "app");
        return db.insert("items", { list, n });
      },
      "items:addIn": () => null,
      ...opts.mutations,
    },
  });
}

export function makeClient(server: FakeEmberServer, options: ConvexReactClientOptions = {}) {
  const client = new ConvexReactClient("https://ember.test", {
    logger: false,
    unsavedChangesWarning: false,
    ...options,
    webSocketConstructor: server.WebSocket as unknown as typeof WebSocket,
    ember: { fetch: server.fetch, connectivity: null, heartbeat: false, httpFirst: false, backoff: { initialMs: 5, maxMs: 20 }, ...options.ember },
  });
  const wrapper = ({ children }: { children?: ReactNode }) => <ConvexProvider client={client}>{children}</ConvexProvider>;
  return { client, wrapper };
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export const until = (is: () => unknown, timeout = 3000) =>
  vi.waitFor(
    () => {
      if (!is()) throw new Error("not yet");
    },
    { timeout, interval: 5 },
  );
const authClients = new Set<object>();
/**
 * A Better Auth client of a test. Its session is left a second after the last component that shows it (a timer of nanostores),
 * and then takes its listeners off `window`: `authClientsLeft`, in an `afterAll`, waits for that. Without it the timer may
 * find the test file's `window` gone already, and the run fails with "removeEventListener is not a function".
 */
export const authClientOf = <C extends object>(client: C): C => (authClients.add(client), client);
export const authClientsLeft = () =>
  vi.waitFor(
    () => {
      const shown = [...authClients].some((c) => (c as { $store: { atoms: { session: { active?: boolean } } } }).$store.atoms.session.active);
      if (shown) throw new Error("a Better Auth session is still shown: a component, a listener or an `EmberClient` was left open");
    },
    { timeout: 3000, interval: 5 },
  );
export const jwt = (sub: string, exp = 4_000_000_000, n = 0) => `x.${Buffer.from(JSON.stringify({ sub, exp, n })).toString("base64url")}.y`;
export const subjectOf = (token: string) => (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string; exp: number });
