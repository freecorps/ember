// What a page does from its own origin; `../origins.test.ts` builds it and calls it in Chromium.
import { EmberClient } from "@freecorps/ember-client";
import { ConvexHttpClient } from "@freecorps/ember-convex-compat/browser";
import { api } from "./ember/_generated/api";

const failure = (e: unknown) => (e instanceof Error ? { code: (e as { code?: unknown }).code, data: (e as { data?: unknown }).data } : e);

Object.assign(globalThis, {
  /** The three calls of an HTTP client, an action of the client with a socket, and an error of the app. */
  async calls(url: string, token: string) {
    const http = new ConvexHttpClient(url, { auth: token });
    const live = new EmberClient({ url, auth: () => token });
    const done = {
      mutation: await http.mutation(api.notes.add, { text: "one" }),
      query: await http.query(api.notes.mine, {}),
      action: await http.action(api.notes.shout, { text: "one" }),
      live: await live.action(api.notes.shout, { text: "two" }),
      subscribed: await new Promise((r) => live.subscribe(api.notes.mine, {}, undefined, (s) => s.status === "success" && r(s.value))),
      // Last: Chromium itself writes a line in the console for an answer that is no 2xx.
      error: await http.mutation(api.notes.add, { text: "far too long" }).catch(failure),
    };
    live.close();
    return done;
  },
  /** Through an address that answers every call with a redirect, and passes sockets on. */
  async redirected(url: string, token: string) {
    const live = new EmberClient({ url, auth: () => token, httpFirst: true });
    const failed = (e: unknown) => ({ ...(e as object), message: (e as Error).message });
    const done = {
      action: await live.action(api.notes.shout, { text: "one" }).catch(failed),
      subscribed: await new Promise((r) => live.subscribe(api.notes.mine, {}, undefined, (s) => s.status === "success" && r(s.value))),
    };
    live.close();
    return done;
  },
  /** Of each request: the status that the page can read, or that it was refused. */
  read: (requests: [string, RequestInit][]) =>
    Promise.all(requests.map(([url, init]) => fetch(url, init).then((r) => r.status, () => "refused"))),
});
