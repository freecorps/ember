// @vitest-environment node
// `/better-auth/react-start`: the visitor's token on the server's calls, inside Start's own store of the request. (The
// token itself and the proxy are @freecorps/ember-auth's, tested there. examples/tanstack-start runs a whole app.)
import "@tanstack/start-server-core/request-response";
import { keepTokenPrivate } from "@freecorps/ember-auth/react-start";
import { expect, test, vi } from "vitest";
import { convexBetterAuthReactStart } from "../src/better-auth/react-start.ts";
import type { FunctionReference } from "../src/server.ts";
import { api, HOME, jwt, makeServer, ref, subjectOf } from "./helpers.tsx";

const URL_ = "https://ember.test";
type Events = { run<R>(event: { request: Request; requestUrl: URL }, f: () => R): R };
/** `f` as Start runs the code of a page that `cookie` asks for. */
const inPage = <T>(cookie: string | undefined, f: () => Promise<T>): Promise<T> => {
  const request = new Request("https://app.test/", { headers: cookie ? { cookie } : {} });
  const events = (globalThis as Record<symbol, unknown>)[Symbol.for("tanstack-start:event-storage")] as Events;
  return events.run({ request, requestUrl: new URL(request.url) }, () => keepTokenPrivate({ request, next: f }));
};
const act = ref<FunctionReference<"action", "public", { n: number }, number>>("items:act");

/** Ember's Worker: `/token` for the cookie `s=<user>`, and the functions. */
function setup(options: Partial<Parameters<typeof convexBetterAuthReactStart>[0]> = {}) {
  const s = makeServer({ verify: (t) => ({ subject: subjectOf(t).sub }), mutations: { "items:who": (_db, _args, ctx) => ctx.identity?.subject ?? null } });
  const asked: string[] = [];
  const ember = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/token")) {
      asked.push(url.pathname);
      const user = /s=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      return user === "gone" ? Response.json({}, { status: 401 }) : Response.json({ token: jwt(user!) });
    }
    return s.fetch(request.url, { method: request.method, headers: request.headers, body: request.body && (await request.text()) } as RequestInit);
  };
  return { s, asked, app: convexBetterAuthReactStart({ convexUrl: URL_, convexSiteUrl: URL_, fetch: ember, ...options }) };
}

test("calls go out as the page's visitor, by the app's own `fetch`; the token is asked for once a page", async () => {
  const { s, asked, app } = setup();
  const all = await inPage("s=ana", () => Promise.all([app.fetchAuthQuery(api.me), app.fetchAuthMutation(ref<FunctionReference<"mutation", "public", Record<string, never>, string | null>>("items:who")), app.fetchAuthMutation(api.add, { list: "a", n: 1 }), app.getToken()]));
  expect([all[0], all[1], all[3], asked]).toEqual(["ana", "ana", jwt("ana"), ["/api/auth/token"]]);
  expect(await inPage("s=bo", () => app.fetchAuthQuery(api.list, { list: "a" }))).toMatchObject([{ n: 1 }]);
  expect(new Set(s.httpRequests.map((r) => r.authorization))).toEqual(new Set([`Bearer ${jwt("ana")}`, `Bearer ${jwt("bo")}`]));
});

test("`basePath` as auth.config.ts has it", async () => {
  const { asked, app } = setup({ basePath: "/auth" });
  await inPage("s=ana", app.getToken);
  expect(asked).toEqual(["/auth/token"]);
});

test("nobody signed in: the calls go out without a token, and give the functions' errors", async () => {
  const { s, asked, app } = setup();
  expect(await inPage(undefined, () => app.fetchAuthQuery(api.me))).toBe(null);
  expect(await inPage("s=gone", () => app.fetchAuthQuery(api.me))).toBe(null);
  expect([asked.length, s.httpRequests.map((r) => r.authorization ?? null)]).toEqual([1, [null, null]]);
  await expect(inPage(undefined, () => app.fetchAuthMutation(api.add, { list: "a", n: -1 }))).rejects.toMatchObject({ data: { n: -1 } });
  await expect(inPage(undefined, () => app.fetchAuthAction(act, { n: 1 }))).rejects.toThrow();
});

test("a function whose caller names the shard is refused, and `defaultShard` is the others'", async () => {
  const { s, app } = setup({ defaultShard: "org:1" });
  await inPage(undefined, () => app.fetchAuthMutation(api.add, { list: "a", n: 1 }));
  expect([s.httpRequests[0]!.path, JSON.stringify(s.httpRequests[0]).includes("org:1")]).toEqual(["/api/mutation", true]);
  await expect(inPage(undefined, () => setup().app.fetchAuthQuery(api.named))).rejects.toThrow(/"org" shards/);
  expect(HOME).toBe("global:main");
});

test("an address that is missing or still Convex's is refused", () => {
  const fetch = vi.fn();
  for (const [name, other] of [["convexUrl", "convexSiteUrl"], ["convexSiteUrl", "convexUrl"]] as const) {
    for (const url of ["", undefined as never]) expect(() => convexBetterAuthReactStart({ [other]: URL_, [name]: url, fetch } as never)).toThrow(`\`${name}\` is not set`);
    for (const url of [
      "https://happy-otter-1.convex.cloud",
      "https://happy-otter-1.convex.site/",
      "https://happy-otter-1.convex.site/api",
      "https://happy-otter-1.convex.cloud:443",
      "https://happy-otter-1.convex.cloud:8443",
      "HTTPS://HAPPY-OTTER-1.CONVEX.SITE",
      "https://happy-otter-1.convex.site.",
      "https://happy-otter-1.convex.site?a=1#b",
      "https://user@happy-otter-1.convex.site",
      " https://happy-otter-1.convex.site ",
      "https://happy-otter-1.eu-west-1.convex.cloud",
    ]) expect(() => convexBetterAuthReactStart({ [other]: URL_, [name]: url, fetch } as never)).toThrow("an address of Convex");
    for (const url of ["happy-otter-1.convex.site", "happy-otter-1.convex.site:443", "localhost:8787", "/api", "wss://app.test"]) expect(() => convexBetterAuthReactStart({ [other]: URL_, [name]: url, fetch } as never), url).toThrow(`\`${name}\` is ${url}, which is not an`);
    // Only the host counts.
    for (const url of ["https://x.convex.site.app.test", "https://myconvex.site", "http://localhost:8787"]) expect(() => convexBetterAuthReactStart({ [other]: URL_, [name]: url, fetch } as never), url).not.toThrow();
  }
});
